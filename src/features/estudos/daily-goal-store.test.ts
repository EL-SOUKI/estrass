import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityLockCoordinator, ActivityStorage } from "./activity-store";

// Mantém a resolução da aplicação e permite rodar a suíte com TypeScript nativo.
const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const hooks = registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => unknown) {
    if (context.parentURL?.endsWith("/daily-goal-store.ts") && specifier.startsWith("./")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const path = "./daily-goal-store.ts";
const { DAILY_GOAL_STORAGE_KEY: KEY, readDailyGoal, selectDailyGoal, lockDailyGoal }:
  typeof import("./daily-goal-store") = await import(path);
hooks.deregister();

const TODAY = "2026-11-18";
const TOMORROW = "2026-11-19";
const YESTERDAY = "2026-11-17";
const NOW = Date.parse("2026-11-18T12:00:00Z");
const MIDNIGHT = Date.parse("2026-11-19T03:00:00Z");

class Storage implements ActivityStorage {
  data = new Map<string, string>();
  writes: string[] = [];
  failRead = false;
  failWrite = false;

  getItem(key: string) {
    if (this.failRead) throw new Error("leitura");
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    if (this.failWrite) throw new Error("quota");
    this.data.set(key, value);
    this.writes.push(key);
  }
}

class Locks implements ActivityLockCoordinator {
  tail: Promise<unknown> = Promise.resolve();
  held = false;

  request<T>(name: string, options: { mode: "exclusive" }, operation: () => T): Promise<T> {
    assert.equal(name, "estrass:atividades:persistencia:v1");
    assert.deepEqual(options, { mode: "exclusive" });
    const result = this.tail.then(() => {
      this.held = true;
      try { return operation(); }
      finally { this.held = false; }
    });
    this.tail = result.catch(() => {});
    return result;
  }
}

function setup() {
  let now = NOW;
  const storage = new Storage();
  const coordinator = new Locks();
  return {
    storage, options: { coordinator, clock: () => now },
    setNow(value: number) { now = value; },
  };
}

test("importa no Node e resolve ausência com o padrão sem gravar", () => {
  assert.equal(typeof window, "undefined");
  const { storage } = setup();
  assert.deepEqual(readDailyGoal(storage, TODAY), {
    ok: true, source: "default", goal: { date: TODAY, blockMinutes: 5, locked: false, lockedAt: null },
  });
  assert.deepEqual(storage.writes, []);
});

test("persiste a duração e permite alterá-la enquanto desbloqueada", async () => {
  const { storage, options } = setup();
  assert.equal((await selectDailyGoal(storage, TODAY, 10, options)).ok, true);
  const changed = await selectDailyGoal(storage, TODAY, 60, options);
  assert.deepEqual(changed, { ok: true, goal: { date: TODAY, blockMinutes: 60, locked: false, lockedAt: null } });
  assert.deepEqual(readDailyGoal(storage, TODAY), { ...changed, source: "stored" });
  assert.deepEqual(JSON.parse(storage.getItem(KEY)!), {
    version: 1, goals: { [TODAY]: { blockMinutes: 60, lockedAt: null } },
  });
});

test("recusa entradas inválidas na consulta e nas duas operações de escrita", async () => {
  const { storage, options } = setup();
  assert.deepEqual(readDailyGoal(storage, "2026-11-31"), { ok: false, error: "invalid-date" });
  for (const operation of [selectDailyGoal, lockDailyGoal]) {
    assert.deepEqual(await operation(storage, "2026-11-31", 5, options), { ok: false, error: "invalid-date" });
    for (const value of [35, 55, "5", null]) {
      // @ts-expect-error Simula entradas inválidas em tempo de execução.
      assert.deepEqual(await operation(storage, TODAY, value, options), { ok: false, error: "invalid-duration" });
    }
  }
  assert.deepEqual(storage.writes, []);
});

test("mantém a duração e o instante gravados ao repetir o bloqueio", async () => {
  const { storage, options, setNow } = setup();
  await selectDailyGoal(storage, TODAY, 25, options);
  const locked = await lockDailyGoal(storage, TODAY, 25, options);
  assert.deepEqual(locked, { ok: true, goal: { date: TODAY, blockMinutes: 25, locked: true, lockedAt: NOW } });
  setNow(NOW + 3000);
  for (const minutes of [5, 25, 60] as const) {
    assert.deepEqual(await selectDailyGoal(storage, TODAY, minutes, options), { ok: false, error: "locked" });
  }
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 30, options), { ok: false, error: "conflict" });
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 25, options), locked);
  assert.deepEqual(readDailyGoal(storage, TODAY), { ...locked, source: "stored" });
  assert.deepEqual(storage.writes, [KEY, KEY]);
});

test("sem seleção persistida, somente a duração padrão pode ser bloqueada", async () => {
  const { storage, options } = setup();
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 10, options), { ok: false, error: "conflict" });
  assert.equal(storage.getItem(KEY), null);
  assert.equal((await lockDailyGoal(storage, TODAY, 5, options)).ok, true);
});

test("preserva metas anteriores e campos desconhecidos do envelope e dos registros", async () => {
  const { storage, options } = setup();
  const previous = { blockMinutes: 5, lockedAt: null, metadata: { kept: true } };
  storage.data.set(KEY, JSON.stringify({
    version: 1, metadata: [1], goals: { [YESTERDAY]: previous, [TODAY]: { blockMinutes: 10, lockedAt: null, label: "manter" } },
  }));
  await selectDailyGoal(storage, TODAY, 20, options);
  await lockDailyGoal(storage, TODAY, 20, options);
  assert.deepEqual(JSON.parse(storage.getItem(KEY)!), {
    version: 1, metadata: [1], goals: { [YESTERDAY]: previous, [TODAY]: { blockMinutes: 20, lockedAt: NOW, label: "manter" } },
  });
  assert.deepEqual(readDailyGoal(storage, YESTERDAY), {
    ok: true, source: "stored", goal: { date: YESTERDAY, blockMinutes: 5, locked: false, lockedAt: null },
  });
});

test("recusa operações retroativas e antecipadas, inclusive com a data ausente", async () => {
  const { storage, options } = setup();
  for (const operation of [selectDailyGoal, lockDailyGoal]) {
    assert.deepEqual(await operation(storage, YESTERDAY, 5, options), { ok: false, error: "past-date" });
    assert.deepEqual(await operation(storage, TOMORROW, 5, options), { ok: false, error: "future-date" });
  }
  assert.deepEqual(storage.writes, []);
});

test("revalida a data depois que a fila de escrita atravessa a meia-noite", async () => {
  const { storage, options, setNow } = setup();
  setNow(MIDNIGHT - 1);
  const selection = selectDailyGoal(storage, TODAY, 10, options);
  const lock = lockDailyGoal(storage, TODAY, 5, options);
  setNow(MIDNIGHT);
  assert.deepEqual(await selection, { ok: false, error: "past-date" });
  assert.deepEqual(await lock, { ok: false, error: "past-date" });
  assert.deepEqual(storage.writes, []);
});

test("regressão do relógio preserva o bloqueio e uma data posterior impede reabrir o passado", async () => {
  const { storage, options, setNow } = setup();
  const locked = await lockDailyGoal(storage, TODAY, 5, options);
  setNow(NOW - 1);
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 5, options), locked);
  assert.deepEqual(await selectDailyGoal(storage, TODAY, 15, options), { ok: false, error: "locked" });
  setNow(MIDNIGHT);
  assert.equal((await selectDailyGoal(storage, TOMORROW, 30, options)).ok, true);
  setNow(NOW);
  assert.deepEqual(await selectDailyGoal(storage, TODAY, 15, options), { ok: false, error: "clock-reversed" });
  assert.deepEqual(readDailyGoal(storage, TODAY), { ...locked, source: "stored" });
});

test("seleções de duas abas leem e gravam sob o mesmo lock", async () => {
  const { storage, options } = setup();
  const tab = (): ActivityStorage => ({
    getItem(key) { assert.equal(options.coordinator.held, true); return storage.getItem(key); },
    setItem(key, value) { assert.equal(options.coordinator.held, true); storage.setItem(key, value); },
  });
  const results = await Promise.all([
    selectDailyGoal(tab(), TODAY, 10, options), selectDailyGoal(tab(), TODAY, 40, options),
  ]);
  assert.deepEqual(results.map(result => result.ok && result.goal.blockMinutes), [10, 40]);
  const read = readDailyGoal(storage, TODAY);
  assert.equal(read.ok && read.goal.blockMinutes, 40);
});

test("seleção e bloqueio concorrentes respeitam a ordem da fila", async () => {
  const { storage, options } = setup();
  const otherTab = { getItem: storage.getItem.bind(storage), setItem: storage.setItem.bind(storage) };
  const first = await Promise.all([
    selectDailyGoal(storage, TODAY, 15, options), lockDailyGoal(otherTab, TODAY, 5, options),
  ]);
  assert.equal(first[0].ok, true);
  assert.deepEqual(first[1], { ok: false, error: "conflict" });
  const second = await Promise.all([
    lockDailyGoal(otherTab, TODAY, 15, options), selectDailyGoal(storage, TODAY, 45, options),
  ]);
  assert.equal(second[0].ok && second[0].goal.locked, true);
  assert.deepEqual(second[1], { ok: false, error: "locked" });
});

test("falhas de leitura e de gravação são explícitas e permitem nova tentativa", async () => {
  const { storage, options } = setup();
  storage.failRead = true;
  assert.deepEqual(readDailyGoal(storage, TODAY), { ok: false, error: "read-failed" });
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 5, options), { ok: false, error: "read-failed" });
  storage.failRead = false;
  await selectDailyGoal(storage, TODAY, 20, options);
  const raw = storage.getItem(KEY);
  storage.failWrite = true;
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 20, options), { ok: false, error: "write-failed" });
  assert.equal(storage.getItem(KEY), raw);
  storage.failWrite = false;
  assert.equal((await lockDailyGoal(storage, TODAY, 20, options)).ok, true);
});

test("preserva JSON inválido e registros corrompidos, inclusive de outros dias", async () => {
  const { storage, options } = setup();
  for (const raw of [
    "{", "null", "{}", '{"version":1,"goals":[]}',
    JSON.stringify({ version: 1, goals: { [YESTERDAY]: { blockMinutes: 35, lockedAt: null } } }),
    JSON.stringify({ version: 1, goals: { [TODAY]: { blockMinutes: 5 } } }),
    JSON.stringify({ version: 1, goals: { [TODAY]: { blockMinutes: 5, lockedAt: MIDNIGHT } } }),
  ]) {
    storage.data.set(KEY, raw);
    assert.deepEqual(readDailyGoal(storage, TODAY), { ok: false, error: "invalid-data" });
    assert.deepEqual(await selectDailyGoal(storage, TODAY, 10, options), { ok: false, error: "invalid-data" });
    assert.deepEqual(await lockDailyGoal(storage, TODAY, 5, options), { ok: false, error: "invalid-data" });
    assert.equal(storage.getItem(KEY), raw);
  }
  assert.deepEqual(storage.writes, []);
});

test("versão desconhecida mantém o envelope intacto", async () => {
  const { storage, options } = setup();
  const raw = '{"version":2,"futureData":true}';
  storage.data.set(KEY, raw);
  assert.deepEqual(readDailyGoal(storage, TODAY), { ok: false, error: "unsupported-version" });
  assert.deepEqual(await selectDailyGoal(storage, TODAY, 10, options), { ok: false, error: "unsupported-version" });
  assert.equal(storage.getItem(KEY), raw);
});

test("distingue Web Locks indisponível, falha do coordenador e relógio inválido", async () => {
  const { storage, options, setNow } = setup();
  assert.deepEqual(await selectDailyGoal(storage, TODAY, 15, { coordinator: null }), { ok: false, error: "lock-unavailable" });
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 5, { coordinator: null }), { ok: false, error: "lock-unavailable" });
  assert.deepEqual(await lockDailyGoal(storage, TODAY, 5, {
    coordinator: { async request() { throw new Error("lock"); } },
  }), { ok: false, error: "lock-failed" });
  setNow(NaN);
  assert.deepEqual(await selectDailyGoal(storage, TODAY, 10, options), { ok: false, error: "invalid-clock" });
  assert.deepEqual(storage.writes, []);
});

test("metas consultam o histórico oficial e escrevem exclusivamente na chave de metas", async () => {
  const { storage, options } = setup();
  const historical = new Map([
    ["juh:atividades:v1", '{"version":1,"evidence":[]}'],
    ["juh:calendario:v1", '{"2026-11-17":"estudou"}'],
    ["juh:descansos-planejados:v1", '{"version":1,"events":[]}'],
  ]);
  storage.data = new Map(historical);
  const reads = new Set<string>();
  const guarded: ActivityStorage = {
    getItem(key) {
      assert.ok([KEY, "juh:atividades:v1", "juh:atividades:v2"].includes(key));
      reads.add(key);
      return storage.getItem(key);
    },
    setItem(key, value) { assert.equal(key, KEY); storage.setItem(key, value); },
  };
  assert.equal((await selectDailyGoal(guarded, TODAY, 10, options)).ok, true);
  assert.equal(readDailyGoal(guarded, TODAY).ok, true);
  assert.equal((await lockDailyGoal(guarded, TODAY, 10, options)).ok, true);
  assert.deepEqual(reads, new Set([KEY, "juh:atividades:v1", "juh:atividades:v2"]));
  for (const [key, raw] of historical) assert.equal(storage.getItem(key), raw);
  assert.deepEqual(storage.writes, [KEY, KEY]);
});
