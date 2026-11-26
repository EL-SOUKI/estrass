import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockMinutes } from "./daily-goal";
import type { FocusSession } from "./focus-session";
import type { ActivityStorage, ActivityLockCoordinator } from "./activity-store";

const storePath = "./activity-store.ts";
const motorPath = "./focus-session.ts";
const validatorPath = "./validate-study-day.ts";
const { ACTIVITY_STORAGE_KEY: key, ACTIVITY_STORAGE_V2_KEY: v2Key, ACTIVITY_LOCK_NAME, appendActivities: coordinatedAppend, readActivities, activitiesToFocusSessions, recoverPendingConfirmation }:
  typeof import("./activity-store") = await import(storePath);
const { createFocusSession, transitionFocusSession }:
  typeof import("./focus-session") = await import(motorPath);
const { validateStudyDay }: typeof import("./validate-study-day") = await import(validatorPath);

// Simulação determinística em um processo; não representa abas reais.
class QueuedLocks implements ActivityLockCoordinator {
  private tail: Promise<unknown> = Promise.resolve();
  requests: string[] = [];
  request<T>(name: string, options: { mode: "exclusive" }, operation: () => T): Promise<T> {
    assert.equal(options.mode, "exclusive");
    this.requests.push(name);
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
const testLocks = new QueuedLocks();
function appendActivities(storage: ActivityStorage, sessions: readonly FocusSession[]) {
  return coordinatedAppend(storage, sessions, testLocks);
}

class MemoryStorage implements ActivityStorage {
  data = new Map<string, string>();
  reads: string[] = [];
  writes = 0;
  failRead = false;
  failWrite = false;
  getItem(key: string) {
    this.reads.push(key);
    if (this.failRead) throw new Error("leitura indisponível");
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrite) throw new Error("quota excedida");
    this.writes++;
    this.data.set(key, value);
  }
}

function session(start = "2026-11-04T12:00:00Z", minutes?: BlockMinutes): FocusSession {
  let now = Date.parse(start);
  let state = createFocusSession(() => now, undefined, undefined, minutes);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  for (let i = 0; i < (minutes ?? 5) * 2; i++) {
    now += 30_000;
    state = transitionFocusSession(state, { type: "tick" }, () => now);
  }
  return transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => now);
}

test("armazena envelope v1 e relê evidência confirmada real", async () => {
  const storage = new MemoryStorage();
  assert.deepEqual(readActivities(storage), { ok: true, evidence: [], rejectedRecords: 0 });
  const result = (await appendActivities(storage, [session()]));
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(storage.data.get(key)!).version, 1);
  assert.deepEqual(readActivities(storage), result);
});

test("não lê nem altera calendário legado", async () => {
  const storage = new MemoryStorage();
  storage.data.set("juh:calendario:v1", "registro legado intocado");
  await appendActivities(storage, [session()]);
  assert.equal(storage.data.get("juh:calendario:v1"), "registro legado intocado");
  assert.ok(storage.reads.every(readKey => readKey === key || readKey === v2Key));
});

test("deduplica snapshots e IDs alterados entre sessões sem regravar", async () => {
  const storage = new MemoryStorage();
  const source = session();
  await appendActivities(storage, [source]);
  const copy = { ...source, blocks: source.blocks.map(block => ({ ...block, id: 99 })) };
  assert.equal((await appendActivities(storage, [source, copy])).evidence.length, 1);
  assert.equal(storage.writes, 1);
});

test("preserva histórico quando outra aba adicionou evidências antes da gravação", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session("2026-11-03T12:00:00Z")]);
  await appendActivities(storage, [session()]);
  const result = (await appendActivities(storage, [session("2026-11-05T12:00:00Z")]));
  assert.deepEqual(result.evidence.map(record => record.block.date), ["2026-11-03", "2026-11-04", "2026-11-05"]);
});

test("pendências não são persistidas e confirmação expirada é recusada", async () => {
  const storage = new MemoryStorage();
  const source = session();
  assert.equal((await appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: null })) }])).ok, true);
  assert.equal(storage.writes, 0);
  const result = (await appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: b.deadline + 1 })) }]));
  assert.equal(result.error, "invalid-input");
  assert.equal(storage.writes, 0);
});

test("JSON corrompido, envelope inválido e versão desconhecida bloqueiam escrita", async () => {
  for (const raw of ["{", "null", "[]", "{}", '{"version":2,"evidence":[]}', '{"version":1,"evidence":{}}']) {
    const storage = new MemoryStorage();
    storage.data.set(key, raw);
    assert.equal(readActivities(storage).ok, false);
    assert.equal((await appendActivities(storage, [session()])).ok, false);
    assert.equal(storage.data.get(key), raw);
    assert.equal(storage.writes, 0);
  }
});

test("recupera registros válidos de histórico misto e preserva conteúdo bruto", async () => {
  const storage = new MemoryStorage();
  const evidence = (await appendActivities(storage, [session()])).evidence;
  const raw = JSON.stringify({ version: 1, evidence: [null, ...evidence, { block: {} }] });
  storage.data.set(key, raw);
  const result = readActivities(storage);
  assert.deepEqual(result.evidence, evidence);
  assert.equal(result.rejectedRecords, 2);
  assert.equal(result.error, "invalid-records");
  assert.equal((await appendActivities(storage, [session("2026-11-05T12:00:00Z")])).ok, false);
  assert.equal(storage.data.get(key), raw);
});

test("valida campos, fuso, datas civis e prazo de cada registro carregado", async () => {
  const storage = new MemoryStorage();
  const [record] = (await appendActivities(storage, [session()])).evidence;
  const invalid = [null, {}, { ...record, timeZone: "inválido" }, ...[
    { id: 0 }, { id: 1.5 }, { date: "2026-02-30" }, { date: "2026-11-05" },
    { confirmedAt: null }, { completedAt: "ontem" }, { deadline: 0 },
    { confirmedAt: record.block.completedAt - 1 }, { confirmedAt: record.block.deadline + 1 },
  ].map(patch => ({ ...record, block: { ...record.block, ...patch } }))];
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [...invalid, record, record] }));
  const result = readActivities(storage);
  assert.equal(result.rejectedRecords, invalid.length);
  assert.deepEqual(result.evidence, [record]);
});

test("falha de leitura nunca vira histórico vazio gravável", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  storage.failRead = true;
  assert.equal(readActivities(storage).error, "read-failed");
  assert.equal((await appendActivities(storage, [session()])).error, "read-failed");
  assert.equal(storage.data.get(key), raw);
  assert.equal(storage.writes, 1);
});

test("falha de gravação mantém histórico e retorna apenas evidências persistidas", async () => {
  const storage = new MemoryStorage();
  const previous = (await appendActivities(storage, [session()]));
  const raw = storage.data.get(key);
  storage.failWrite = true;
  const result = (await appendActivities(storage, [session("2026-11-05T12:00:00Z")]));
  assert.equal(result.error, "write-failed");
  assert.deepEqual(result.evidence, previous.evidence);
  assert.equal(storage.data.get(key), raw);
});

test("detecta alteração por outra aba entre leituras e não sobrescreve", async () => {
  const base = new MemoryStorage();
  await appendActivities(base, [session()]);
  const external = new MemoryStorage();
  external.data.set(key, base.data.get(key)!);
  await (await appendActivities(external, [session("2026-11-05T12:00:00Z")]));
  let reads = 0;
  const storage: ActivityStorage = {
    getItem(readKey) {
      if (readKey === key && ++reads === 2) base.setItem(key, external.data.get(key)!);
      return base.getItem(readKey);
    },
    setItem: (key, value) => base.setItem(key, value),
  };
  const result = (await appendActivities(storage, [session("2026-11-06T12:00:00Z")]));
  assert.equal(result.error, "conflict");
  assert.equal(readActivities(base).evidence.length, 2);
  assert.equal(base.writes, 2);
});

test("falha na releitura também bloqueia gravação", async () => {
  const storage = new MemoryStorage();
  let reads = 0;
  const adapter: ActivityStorage = {
    getItem(readKey) {
      if (readKey === key && ++reads === 2) throw new Error("falha");
      return storage.getItem(readKey);
    },
    setItem: (key, value) => storage.setItem(key, value),
  };
  assert.equal((await appendActivities(adapter, [session()])).error, "read-failed");
  assert.equal(storage.writes, 0);
});

test("rejeita entrada malformada sem alterar histórico", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  for (const input of [null, [null], [{}], [{ ...session(), blocks: [null] }]]) {
    assert.equal((await appendActivities(storage, input as unknown as FocusSession[])).error, "invalid-input");
    assert.equal(storage.data.get(key), raw);
  }
});

test("projeção integra com validateStudyDay sem colidir IDs locais", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
  const { evidence } = readActivities(storage);
  evidence.forEach(record => { Object.freeze(record.block); Object.freeze(record); });
  Object.freeze(evidence);
  const sessions = activitiesToFocusSessions(evidence);
  assert.equal(validateStudyDay({ date: "2026-11-04", sessions,
    timeZone: "America/Sao_Paulo", now: Date.parse("2026-11-04T20:00:00Z") }).validated, true);
  assert.equal(sessions[0].status, "ended");
});

function legacy(source: FocusSession): FocusSession {
  const { sessionId: omittedSessionId, ...rest } = source;
  void omittedSessionId;
  return { ...rest, blocks: source.blocks.map(block => {
    const { blockId: omittedBlockId, ...rest } = block;
    void omittedBlockId;
    return rest;
  }) };
}

function count(storage: ActivityStorage): number {
  return validateStudyDay({ date: "2026-11-04",
    sessions: activitiesToFocusSessions(readActivities(storage).evidence),
    timeZone: "America/Sao_Paulo", now: Date.parse("2026-11-04T20:00:00Z") }).confirmedBlocks;
}

test("preserva IDs exatos em gravação, leitura, projeção e operações repetidas", async () => {
  const storage = new MemoryStorage();
  const source = session();
  const before = JSON.stringify(source);
  source.blocks.forEach(Object.freeze);
  Object.freeze(source.blocks);
  Object.freeze(source);
  await appendActivities(storage, [source]);
  await appendActivities(storage, [session("2026-11-05T12:00:00Z")]);
  await appendActivities(storage, [source]);
  const [record] = readActivities(storage).evidence;
  const [projected] = activitiesToFocusSessions([record]);
  assert.equal(record.sessionId, source.sessionId);
  assert.equal(record.block.blockId, source.blocks[0].blockId);
  assert.equal(projected.sessionId, source.sessionId);
  assert.deepEqual(projected.blocks, source.blocks);
  assert.equal(JSON.stringify(source), before);
  assert.equal(storage.writes, 2);
});

test("dois modernos distintos no mesmo instante sobrevivem e validam o dia", async () => {
  const storage = new MemoryStorage();
  const sources = [session(), session()];
  assert.equal((await appendActivities(storage, sources)).evidence.length, 2);
  assert.equal(readActivities(storage).evidence.length, 2);
  assert.equal(count(storage), 2);
  await appendActivities(storage, sources);
  assert.equal(storage.writes, 1);
});

test("legados mantêm deduplicação histórica e coexistem com modernos", async () => {
  const storage = new MemoryStorage();
  const old = legacy(session());
  await appendActivities(storage, [old, old]);
  assert.equal(count(storage), 1);
  const [record] = readActivities(storage).evidence;
  assert.equal("sessionId" in record, false);
  assert.equal("blockId" in record.block, false);
  await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
  assert.equal(readActivities(storage).evidence.length, 3);
  assert.equal(count(storage), 2);
});

test("IDs incompletos ou inválidos são rejeitados sem fallback legado", async () => {
  const source = session();
  const invalid = [undefined, null, "", "a b", "a\n", "x".repeat(201), 42];
  for (const value of invalid) {
    for (const field of ["sessionId", "blockId"]) {
      const candidate = field === "sessionId" ? { ...source, sessionId: value }
        : { ...source, blocks: source.blocks.map(block => ({ ...block, blockId: value })) };
      const storage = new MemoryStorage();
      assert.equal((await appendActivities(storage, [candidate] as unknown as FocusSession[])).error, "invalid-input");
      assert.equal(storage.writes, 0);
      const raw = JSON.stringify({ version: 1, evidence: [{ sessionId: candidate.sessionId,
        timeZone: candidate.timeZone, block: candidate.blocks[0] }] });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal((await appendActivities(storage, [session()])).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("conflitos globais e de slot local bloqueiam append e histórico contraditório", async () => {
  const source = session();
  const variants = [
    { ...source, sessionId: "outra-sessao" },
    { ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: b.confirmedAt! + 1 })) },
    { ...source, blocks: source.blocks.map(b => ({ ...b, blockId: "outro-bloco" })) },
    { ...source, blocks: source.blocks.map(b => ({ ...b, completedAt: b.completedAt + 1,
      deadline: b.deadline + 1, confirmedAt: b.confirmedAt! + 1 })) },
  ];
  for (const variant of variants) {
    for (const pair of [[source, variant], [variant, source]]) {
      const storage = new MemoryStorage();
      await appendActivities(storage, [pair[0]]);
      const before = storage.data.get(key);
      assert.equal((await appendActivities(storage, [pair[1]])).error, "invalid-input");
      assert.equal(storage.data.get(key), before);
      const records = pair.map(s => ({ sessionId: s.sessionId, timeZone: s.timeZone, block: s.blocks[0] }));
      const raw = JSON.stringify({ version: 1, evidence: records });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal((await appendActivities(storage, [session()])).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("preserva campos desconhecidos do envelope, registros e blocos ao acrescentar", async () => {
  const storage = new MemoryStorage();
  const [base] = (await appendActivities(storage, [session()])).evidence;
  const records = [1, 2].map(n => ({ ...base, extra: { n }, block: { ...base.block, future: [n] } }));
  storage.data.set(key, JSON.stringify({ version: 1, future: { keep: true }, evidence: records }));
  assert.equal((await appendActivities(storage, [session("2026-11-05T12:00:00Z")])).ok, true);
  const saved = JSON.parse(storage.data.get(key)!);
  assert.deepEqual(saved.future, { keep: true });
  assert.deepEqual(saved.evidence.slice(0, 2), records);
  assert.equal(saved.evidence.length, 3);
});

test("aliases numéricos históricos também protegem slots locais em novos appends", async () => {
  const storage = new MemoryStorage();
  const source = session();
  const [record] = (await appendActivities(storage, [source])).evidence;
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [record,
    { ...record, block: { ...record.block, id: 99 } }] }));
  const before = storage.data.get(key);
  const variant = { ...source, blocks: source.blocks.map(b => ({ ...b, id: 99, blockId: "novo" })) };
  assert.equal((await appendActivities(storage, [variant])).error, "invalid-input");
  assert.equal(storage.data.get(key), before);
});

test("concorrência simulada preserva duas evidências distintas e IDs modernos", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const sources = [session(), session()];
  const first = coordinatedAppend(storage, [sources[0]], locks);
  const second = coordinatedAppend(storage, [sources[1]], locks);
  assert.equal(storage.reads.length, 0);
  const results = await Promise.all([first, second]);
  assert.ok(results.every(result => result.ok));
  assert.equal(results[1].evidence.length, 2);
  assert.deepEqual(new Set(readActivities(storage).evidence.map(r => JSON.stringify([r.sessionId, r.block.blockId]))),
    new Set(sources.map(s => JSON.stringify([s.sessionId, s.blocks[0].blockId]))));
  assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME, ACTIVITY_LOCK_NAME]);
  assert.equal(storage.writes, 2);
});

test("concorrência simulada deduplica a mesma evidência", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const source = session();
  const results = await Promise.all([coordinatedAppend(storage, [source], locks),
    coordinatedAppend(storage, [source], locks)]);
  assert.ok(results.every(result => result.ok && result.evidence.length === 1));
  assert.equal(storage.writes, 1);
});

test("concorrência simulada recusa conflitos globais e de slot após primeira gravação", async () => {
  const source = session();
  for (const variant of [{ ...source, sessionId: "outra" },
    { ...source, blocks: source.blocks.map(b => ({ ...b, blockId: "outro" })) }]) {
    const storage = new MemoryStorage();
    const locks = new QueuedLocks();
    const results = await Promise.all([coordinatedAppend(storage, [source], locks),
      coordinatedAppend(storage, [variant], locks)]);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].error, "invalid-input");
    assert.deepEqual(readActivities(storage).evidence, results[0].evidence);
    assert.equal(storage.writes, 1);
  }
});

test("nenhuma leitura ocorre enquanto aguarda aquisição; relê histórico atualizado", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const holder = locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => gate);
  const pending = coordinatedAppend(storage, [session()], locks);
  await Promise.resolve();
  assert.equal(storage.reads.length, 0);
  const old = legacy(session("2026-11-03T12:00:00Z"));
  const record = { timeZone: old.timeZone, block: old.blocks[0] };
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [record] }));
  release();
  await holder;
  assert.equal((await pending).evidence.length, 2);
  assert.deepEqual(JSON.parse(storage.data.get(key)!).evidence[0], record);
});

test("falha de escrita libera fila para próxima operação", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  let attempts = 0;
  const adapter: ActivityStorage = {
    getItem: key => storage.getItem(key),
    setItem(key, value) {
      if (++attempts === 1) throw new Error("quota");
      storage.setItem(key, value);
    },
  };
  const first = coordinatedAppend(adapter, [session()], locks);
  const source = session("2026-11-05T12:00:00Z");
  const second = coordinatedAppend(adapter, [source], locks);
  assert.equal((await first).error, "write-failed");
  assert.equal((await second).ok, true);
  assert.equal(storage.writes, 1);
  assert.equal(readActivities(storage).evidence[0].sessionId, source.sessionId);
});

test("exceção inesperada libera coordenador e retorna lock-failed", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const malformed = { get blocks(): never { throw new Error("inesperado"); } };
  const first = coordinatedAppend(storage, [malformed] as unknown as FocusSession[], locks);
  const next = coordinatedAppend(storage, [session()], locks);
  assert.equal((await first).error, "lock-failed");
  assert.equal((await next).ok, true);
});

test("operações coordenadas preservam corrupção e versões desconhecidas", async () => {
  for (const raw of ["{", '{"version":9,"evidence":[]}']) {
    const storage = new MemoryStorage();
    storage.data.set(key, raw);
    const locks = new QueuedLocks();
    const results = await Promise.all([coordinatedAppend(storage, [session()], locks),
      coordinatedAppend(storage, [session()], locks)]);
    assert.ok(results.every(r => !r.ok));
    assert.equal(storage.data.get(key), raw);
    assert.equal(storage.writes, 0);
  }
});

test("API indisponível ou recusa de bloqueio não lê nem sobrescreve histórico", async () => {
  const storage = new MemoryStorage();
  storage.data.set(key, "histórico intocado");
  assert.equal((await coordinatedAppend(storage, [session()], null)).error, "lock-unavailable");
  const rejected: ActivityLockCoordinator = { request() { throw new Error("negado"); } };
  assert.equal((await coordinatedAppend(storage, [session()], rejected)).error, "lock-failed");
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.writes, 0);
  assert.equal(storage.data.get(key), "histórico intocado");
});

test("concorrência preserva legados, cópias históricas e campos desconhecidos", async () => {
  const storage = new MemoryStorage();
  const old = legacy(session("2026-11-03T12:00:00Z"));
  const record = { timeZone: old.timeZone, extra: { keep: true },
    block: { ...old.blocks[0], future: [1, 2] } };
  const records = [record, { ...record, extra: { keep: false } }];
  storage.data.set(key, JSON.stringify({ version: 1, future: { keep: true }, evidence: records }));
  const locks = new QueuedLocks();
  await Promise.all([coordinatedAppend(storage, [session()], locks),
    coordinatedAppend(storage, [session()], locks)]);
  const saved = JSON.parse(storage.data.get(key)!);
  assert.deepEqual(saved.future, { keep: true });
  assert.deepEqual(saved.evidence.slice(0, 2), records);
  assert.equal(saved.evidence.length, 4);
  assert.equal(readActivities(storage).evidence.length, 3);
});

test("resolve navigator.locks somente na chamada e solicita exclusividade", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    assert.equal((await coordinatedAppend(storage, [session()])).error, "lock-unavailable");
    assert.equal(storage.reads.length, 0);
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
    assert.equal((await coordinatedAppend(storage, [session()])).ok, true);
    assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME]);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});


const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const goalHooks = registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => unknown) {
    if (/\/(daily-goal-store|calendar-source|rest-store|calendar-day)\.ts$/.test(context.parentURL ?? "")
      && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const goalPath = "./daily-goal-store.ts";
const { DAILY_GOAL_STORAGE_KEY: goalKey, selectDailyGoal, lockDailyGoal }:
  typeof import("./daily-goal-store") = await import(goalPath);
const calendarPath = "../calendario/calendar-source.ts";
const dayPath = "../calendario/calendar-day.ts";
const { readCalendar }: typeof import("../calendario/calendar-source") = await import(calendarPath);
const { classifyCalendarDay }: typeof import("../calendario/calendar-day") = await import(dayPath);
goalHooks.deregister();

const goalDate = "2026-11-04";
const clock = () => Date.parse("2026-11-04T12:00:00Z");

async function prepareGoal(storage: ActivityStorage, blockMinutes: BlockMinutes, coordinator = testLocks) {
  const options = { clock, coordinator };
  assert.equal((await selectDailyGoal(storage, goalDate, blockMinutes, options)).ok, true);
  const result = await lockDailyGoal(storage, goalDate, blockMinutes, options);
  if (!result.ok) assert.fail(result.error);
  return result.goal;
}

test("v2 persiste a duração explícita, projeta blocos para a meta e preserva v1 byte a byte", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session("2026-11-03T12:00:00Z")]);
  const before = storage.data.get(key);
  const goal = await prepareGoal(storage, 10);
  const result = await coordinatedAppend(storage, [session(undefined, 10), session("2026-11-04T13:00:00Z", 10)], testLocks);
  assert.equal(result.ok, true);
  const saved = JSON.parse(storage.data.get(v2Key)!);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.evidence.map((item: { block: { blockMinutes: number } }) => item.block.blockMinutes), [10, 10]);
  assert.equal(storage.data.get(key), before);
  assert.deepEqual(readActivities(storage), result);
  const sessions = activitiesToFocusSessions(result.evidence);
  assert.deepEqual(validateStudyDay({ date: goalDate, timeZone: "America/Sao_Paulo",
    now: Date.parse("2026-11-04T14:00:00Z"), goal, sessions }),
  { date: goalDate, confirmedBlocks: 2, confirmedSeconds: 1200, validated: true });
});

test("v2 exige meta oficial bloqueada, duração correspondente e bloqueio até o início do estudo", async () => {
  const storage = new MemoryStorage();
  const source = session(undefined, 10);
  const persist = () => coordinatedAppend(storage, [source], testLocks);
  assert.equal((await persist()).error, "goal-mismatch");
  await selectDailyGoal(storage, goalDate, 10, { clock, coordinator: testLocks });
  assert.equal((await persist()).error, "goal-mismatch");
  storage.data.set(goalKey, JSON.stringify({ version: 1, goals: {
    [goalDate]: { blockMinutes: 10, lockedAt: clock() + 1 },
  } }));
  assert.equal((await persist()).error, "goal-mismatch");
  storage.data.set(goalKey, JSON.stringify({ version: 1, goals: {
    [goalDate]: { blockMinutes: 5, lockedAt: clock() },
  } }));
  assert.equal((await persist()).error, "goal-mismatch");
  assert.equal(storage.data.has(v2Key), false);
  storage.data.set(v2Key, JSON.stringify({ version: 2, evidence: [{
    timeZone: source.timeZone, sessionId: source.sessionId, block: source.blocks[0],
  }] }));
  assert.equal(readActivities(storage).error, "goal-mismatch");
  assert.deepEqual(readActivities(storage).evidence, []);
});

test("cópia v1/v2 de cinco minutos conta uma vez e duração contraditória bloqueia leitura e append", async () => {
  const storage = new MemoryStorage();
  const source = session();
  const original = (await appendActivities(storage, [source])).evidence[0];
  const before = storage.data.get(key);
  await prepareGoal(storage, 5);
  const record = { ...original, block: { ...original.block, blockMinutes: 5, startedAt: clock() } };
  const raw = JSON.stringify({ version: 2, evidence: [record] });
  storage.data.set(v2Key, raw);
  assert.equal(readActivities(storage).evidence.length, 1);
  const conflicting = { ...record, block: { ...record.block, blockMinutes: 10 as const } };
  assert.equal((await coordinatedAppend(storage, [{ ...source, blocks: [conflicting.block] }],
    testLocks)).error, "invalid-input");
  assert.equal(storage.data.get(v2Key), raw);
  storage.data.set(v2Key, JSON.stringify({ version: 2, evidence: [conflicting] }));
  assert.equal(readActivities(storage).error, "invalid-records");
  assert.equal((await coordinatedAppend(storage, [session()], testLocks)).error, "invalid-records");
  assert.equal(storage.data.get(key), before);
});

test("corrupção e versões desconhecidas no v2 bloqueiam gravação e preservam o bruto", async () => {
  for (const [raw, error] of [
    ["{", "invalid-data"], ['{"version":3,"evidence":[]}', "unsupported-version"],
    ['{"version":2,"evidence":[{}]}', "invalid-records"],
  ]) {
    const storage = new MemoryStorage();
    storage.data.set(v2Key, raw);
    assert.equal(readActivities(storage).error, error);
    assert.equal((await appendActivities(storage, [session()])).error, error);
    assert.equal(storage.writes, 0);
    assert.equal(storage.data.get(v2Key), raw);
  }
});

test("falhas de leitura de v2 e metas e de escrita v2 permanecem explícitas", async () => {
  const storage = new MemoryStorage();
  await prepareGoal(storage, 20);
  const source = session(undefined, 20);
  for (const unreadable of [v2Key, goalKey]) {
    const adapter: ActivityStorage = {
      getItem(key) {
        if (key === unreadable) throw new Error("leitura");
        return storage.getItem(key);
      },
      setItem: (key, value) => storage.setItem(key, value),
    };
    assert.equal((await coordinatedAppend(adapter, [source], testLocks)).error, "read-failed");
  }
  storage.failWrite = true;
  assert.equal((await coordinatedAppend(storage, [source], testLocks)).error, "write-failed");
  assert.equal(storage.data.has(v2Key), false);
  storage.failWrite = false;
  assert.equal((await coordinatedAppend(storage, [source], testLocks)).ok, true);
});

test("gravações v2 concorrentes relêem meta e histórico após adquirir a trava compartilhada", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  await prepareGoal(storage, 15, locks);
  const sources = [session(undefined, 15), session("2026-11-04T13:00:00Z", 15)];
  const [first, second] = await Promise.all(sources.map(source => coordinatedAppend(storage, [source], locks)));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.evidence.length, 2);
  assert.deepEqual(locks.requests, Array(4).fill(ACTIVITY_LOCK_NAME));
  const saved = JSON.parse(storage.data.get(v2Key)!);
  saved.extension = { preserved: true };
  saved.evidence[0].block.future = "preservado";
  storage.data.set(v2Key, JSON.stringify(saved));
  assert.equal((await coordinatedAppend(storage, [session("2026-11-04T14:00:00Z", 15)],
    locks)).ok, true);
  const latest = JSON.parse(storage.data.get(v2Key)!);
  assert.deepEqual(latest.extension, saved.extension);
  assert.deepEqual(latest.evidence.slice(0, 2), saved.evidence);
});

test("lote com novos registros v1 e v2 é recusado sem gravação parcial", async () => {
  const storage = new MemoryStorage();
  await prepareGoal(storage, 10);
  assert.equal((await coordinatedAppend(storage, [session(), session(undefined, 10)], testLocks)).error, "invalid-input");
  assert.equal(storage.data.has(key), false);
  assert.equal(storage.data.has(v2Key), false);
});

test("projeção v2 recusa registros brutos mesmo com uma marca declarada e aceita o retorno oficial", async () => {
  const storage = new MemoryStorage();
  const sources = [session(undefined, 5), session("2026-11-04T13:00:00Z", 5)];
  const raw = sources.map(source => ({
    sessionId: source.sessionId, timeZone: source.timeZone,
    block: { ...source.blocks[0], confirmedAt: source.blocks[0].confirmedAt! }, verified: true,
  }));
  storage.data.set(v2Key, JSON.stringify({ version: 2, evidence: raw }));
  assert.equal(readActivities(storage).error, "goal-mismatch");
  assert.deepEqual(readActivities(storage).evidence, []);
  assert.throws(() => activitiesToFocusSessions(raw), /não verificada/);
  storage.data.set(goalKey, "{");
  assert.equal(readActivities(storage).error, "invalid-data");
  // Restaura a meta oficial original do cenário, sem tentar selecionar
  // sobre evidências que ainda estão sem uma meta verificável.
  storage.data.set(goalKey, JSON.stringify({ version: 1, goals: {
    [goalDate]: { blockMinutes: 5, lockedAt: clock() },
  } }));
  const goal = { date: goalDate, blockMinutes: 5 } as const;
  const result = readActivities(storage);
  assert.equal(result.ok, true);
  assert.throws(() => activitiesToFocusSessions(result.evidence.map(record => ({ ...record }))), /não verificada/);
  assert.ok(result.evidence.every(record => Object.isFrozen(record.block) && Object.isFrozen(record)));
  const validated = validateStudyDay({ date: goalDate, now: clock() + 7_200_000,
    timeZone: "America/Sao_Paulo", goal, sessions: activitiesToFocusSessions(result.evidence) });
  assert.equal(validated.validated, true);
});

test("motor e persistência preservam dez minutos ativos após recuo de vinte segundos", async () => {
  const storage = new MemoryStorage();
  await prepareGoal(storage, 10);
  let now = clock();
  let state = createFocusSession(() => now, undefined, undefined, 10);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  now += 20_000;
  state = transitionFocusSession(state, { type: "tick" }, () => now);
  now -= 20_000;
  state = transitionFocusSession(state, { type: "tick" }, () => now);
  assert.equal(state.status, "paused");
  state = transitionFocusSession(state, { type: "resume" }, () => now);
  assert.equal(state.status, "paused");
  now += 20_000;
  state = transitionFocusSession(state, { type: "resume" }, () => now);
  assert.equal(state.status, "active");
  for (let tick = 0; tick < 19; tick++) {
    now += 30_000;
    state = transitionFocusSession(state, { type: "tick" }, () => now);
  }
  now += 10_000;
  state = transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => now);
  assert.equal(state.activeMs, 600_000);
  assert.equal(state.blocks[0].startedAt, clock());
  assert.equal(state.blocks[0].confirmedAt, clock() + 600_000);
  assert.equal((await appendActivities(storage, [state])).ok, true);
  assert.equal(readActivities(storage).evidence[0].block.startedAt, clock());
});

test("v2 recusa início ausente, fora do dia, após conclusão ou contraditório entre cópias", async () => {
  const storage = new MemoryStorage();
  await prepareGoal(storage, 10);
  const source = session("2026-11-04T13:00:00Z", 10);
  const block = source.blocks[0];
  for (const startedAt of [undefined, NaN, clock() - 86_400_000, block.completedAt + 1]) {
    assert.equal((await appendActivities(storage, [{ ...source, blocks: [{ ...block, startedAt }] }])).error, "invalid-input");
  }
  assert.equal((await appendActivities(storage, [source])).ok, true);
  const raw = storage.data.get(v2Key);
  assert.equal((await appendActivities(storage, [{ ...source,
    blocks: [{ ...block, startedAt: block.startedAt! + 1 }] }])).error, "invalid-input");
  assert.equal(storage.data.get(v2Key), raw);
});

test("append enfileirado consulta a meta atualizada sob a mesma trava", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const holder = locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => gate);
  const options = { clock, coordinator: locks };
  const selection = selectDailyGoal(storage, goalDate, 15, options);
  const locking = lockDailyGoal(storage, goalDate, 15, options);
  const pending = coordinatedAppend(storage, [session(undefined, 10)], locks);
  await Promise.resolve();
  assert.deepEqual(storage.reads, []);
  release();
  await holder;
  assert.equal((await selection).ok, true);
  assert.equal((await locking).ok, true);
  assert.equal((await pending).error, "goal-mismatch");
  assert.equal(storage.data.has(v2Key), false);
  assert.deepEqual(locks.requests, Array(4).fill(ACTIVITY_LOCK_NAME));
});

test("falha ou mudança na releitura da meta impede gravação sem tocar no v1", async () => {
  for (const mode of ["read-failed", "conflict"] as const) {
    const storage = new MemoryStorage();
    await appendActivities(storage, [session("2026-11-03T12:00:00Z")]);
    const original = storage.data.get(key);
    await prepareGoal(storage, 10);
    let reads = 0;
    const adapter: ActivityStorage = {
      getItem(readKey) {
        if (readKey === goalKey && ++reads === 2) {
          if (mode === "read-failed") throw new Error("releitura");
          return null;
        }
        return storage.getItem(readKey);
      },
      setItem: (writeKey, value) => storage.setItem(writeKey, value),
    };
    assert.equal((await appendActivities(adapter, [session(undefined, 10)])).error, mode);
    assert.equal(storage.data.get(key), original);
    assert.equal(storage.data.has(v2Key), false);
  }
});

test("calendário continua classificando histórico v1 quando outra data tem evidências v2", async () => {
  const storage = new MemoryStorage();
  const historical = [session("2026-11-03T10:00:00Z"), session("2026-11-03T11:00:00Z")];
  assert.equal((await appendActivities(storage, historical)).ok, true);
  await prepareGoal(storage, 10);
  assert.equal((await appendActivities(storage, [session(undefined, 10)])).ok, true);
  const now = clock() + 3_600_000;
  const calendar = readCalendar(storage, now);
  assert.equal(calendar.activities.ok, true);
  assert.equal(classifyCalendarDay({ date: "2026-11-03", now, activities: calendar.activities }).status, "estudou");
});

const pendingPath = "./pending-confirmations-store.ts";
const { PENDING_CONFIRMATIONS_STORAGE_KEY: queueKey, insertPendingConfirmation, readPendingConfirmations }:
  typeof import("./pending-confirmations-store") = await import(pendingPath);
type PendingConfirmation = import("./pending-confirmations-store").PendingConfirmation;

function pendingEntry(evidenceVersion: 1 | 2 = 1, date = goalDate, blockMinutes: BlockMinutes = evidenceVersion === 1 ? 5 : 10): PendingConfirmation {
  const startedAt = Date.parse(date + "T12:00:00Z");
  const completedAt = startedAt + blockMinutes * 60_000;
  return { evidenceVersion, sessionId: "session-" + date, timeZone: "America/Sao_Paulo",
    block: { id: 1, blockId: "block-" + date, date, blockMinutes, startedAt, completedAt,
      deadline: completedAt + 60_000, confirmedAt: completedAt + 1000 },
    goal: { date, blockMinutes, lockedAt: startedAt - 1000 } };
}

function pendingSession(entry: PendingConfirmation): FocusSession {
  const { blockMinutes, startedAt, ...v1Block } = entry.block;
  return { sessionId: entry.sessionId, timeZone: entry.timeZone, date: entry.block.date,
    blocks: [entry.evidenceVersion === 1 ? v1Block : entry.block], status: "ended",
    lastObservedAt: v1Block.confirmedAt, activeMs: blockMinutes * 60_000, partialMs: 0,
    ...(entry.evidenceVersion === 2 ? { blockMinutes, studyStartedAt: startedAt } : {}) };
}

function recoveryFixture(entries = [pendingEntry()]) {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  storage.data.set(goalKey, JSON.stringify({ version: 1, goals: Object.fromEntries(entries.map(({ goal }) =>
    [goal.date, { blockMinutes: goal.blockMinutes, lockedAt: goal.lockedAt }])) }));
  for (const entry of entries) assert.deepEqual(insertPendingConfirmation(storage, entry), { ok: true, status: "inserted" });
  const recover = (entry = entries[0], adapter: ActivityStorage = storage) =>
    recoverPendingConfirmation(adapter, entry.block.blockId, locks);
  return { storage, locks, recover };
}

const persisted = { ok: true, status: "persisted" };
const alreadyPersisted = { ok: true, status: "already-persisted" };
const notFound = { ok: false, stage: "queue", error: "not-found" };
const historyConflict = { ok: false, stage: "history", error: "conflict" };

for (const version of [1, 2] as const) {
  test(`recuperação grava a evidência oficial v${version} e remove somente a pendência processada`, async () => {
    const entry = pendingEntry(version);
    const other = pendingEntry(1, "2026-11-03");
    const { storage, locks, recover } = recoveryFixture([entry, other]);
    const goals = storage.data.get(goalKey);
    assert.equal(count(storage), 0);
    assert.deepEqual(await recover(), persisted);
    assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME]);
    const [record] = readActivities(storage).evidence;
    assert.deepEqual(record, { sessionId: entry.sessionId, timeZone: entry.timeZone, block: pendingSession(entry).blocks[0] });
    assert.equal(JSON.parse(storage.data.get(version === 1 ? key : v2Key)!).version, version);
    assert.equal(storage.data.get(goalKey), goals);
    assert.deepEqual(readPendingConfirmations(storage), { ok: true, envelope: { version: 1, confirmations: [other] } });
    assert.equal(activitiesToFocusSessions([record]).length, 1);
  });
}

test("recuperação reconhece evidência idêntica e repetição após limpeza não grava", async () => {
  const entry = pendingEntry(2);
  const { storage, recover } = recoveryFixture([entry]);
  assert.ok((await appendActivities(storage, [pendingSession(entry)])).ok);
  const original = storage.data.get(v2Key);
  const writes = storage.writes;
  assert.deepEqual(await recover(), alreadyPersisted);
  assert.deepEqual(await recover(), notFound);
  assert.equal(storage.data.get(v2Key), original);
  assert.equal(storage.writes, writes + 1);
});

test("recuperação preserva conflito de conteúdo, versão, sessão ou slot", async () => {
  const entry = pendingEntry();
  const source = pendingSession(entry);
  const [block] = source.blocks;
  const variants = [
    { ...source, blocks: [{ ...block, confirmedAt: entry.block.confirmedAt + 1 }] },
    { ...source, sessionId: "other-session" },
    { ...source, blocks: [{ ...block, blockId: "other-block" }] },
    pendingSession({ ...entry, evidenceVersion: 2 }),
  ];
  for (const variant of variants) {
    const { storage, recover } = recoveryFixture([entry]);
    assert.ok((await appendActivities(storage, [variant])).ok);
    const original = new Map(storage.data);
    assert.deepEqual(await recover(), historyConflict);
    assert.deepEqual(storage.data, original);
  }
});

test("recuperação exige o início original no histórico v2", async () => {
  const entry = pendingEntry(2);
  const { storage, recover } = recoveryFixture([entry]);
  const source = pendingSession(entry);
  const startedAt = entry.block.startedAt - 1;
  assert.ok((await appendActivities(storage, [{ ...source, studyStartedAt: startedAt,
    blocks: [{ ...entry.block, startedAt }] }])).ok);
  assert.deepEqual(await recover(), historyConflict);
});

test("recuperação preserva a deduplicação por ID global com alias numérico local", async () => {
  const entry = pendingEntry();
  const { storage, recover } = recoveryFixture([entry]);
  const source = pendingSession(entry);
  assert.ok((await appendActivities(storage, [{ ...source, blocks: [{ ...source.blocks[0], id: 99 }] }])).ok);
  const original = storage.data.get(key);
  assert.deepEqual(await recover(), alreadyPersisted);
  assert.equal(storage.data.get(key), original);
});

test("duas recuperações aguardam o lock e adquirem uma vez cada, sem duplicar", async () => {
  const { storage, locks, recover } = recoveryFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const holder = locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => gate);
  storage.reads.length = 0;
  const first = recover();
  const second = recover();
  await Promise.resolve();
  assert.deepEqual(storage.reads, []);
  release();
  await holder;
  assert.deepEqual(await Promise.all([first, second]), [persisted, notFound]);
  assert.deepEqual(locks.requests, Array(3).fill(ACTIVITY_LOCK_NAME));
  assert.equal(readActivities(storage).evidence.length, 1);
});

test("recuperação e append concorrentes preservam deduplicação e outros blocos", async () => {
  const entry = pendingEntry();
  const source = pendingSession(entry);
  const other = { ...source, sessionId: "other-session",
    blocks: [{ ...source.blocks[0], blockId: "other-block" }] };
  for (const appendFirst of [true, false]) {
    const { storage, locks, recover } = recoveryFixture([entry]);
    const append = () => coordinatedAppend(storage, [source, other], locks);
    const results = await Promise.all(appendFirst ? [append(), recover()] : [recover(), append()]);
    assert.deepEqual(results[appendFirst ? 1 : 0], appendFirst ? alreadyPersisted : persisted);
    assert.ok(results.every(result => result.ok));
    assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME, ACTIVITY_LOCK_NAME]);
    assert.equal(readActivities(storage).evidence.length, 2);
  }
});

test("falhas de leitura ou escrita antes da gravação preservam a fila e nenhum crédito", async () => {
  for (const error of ["read-failed", "write-failed"] as const) {
    const { storage, recover } = recoveryFixture();
    const before = new Map(storage.data);
    const adapter: ActivityStorage = {
      getItem(readKey) {
        if (readKey === key && error === "read-failed") throw new Error("leitura");
        return storage.getItem(readKey);
      },
      setItem() { throw new Error("escrita"); },
    };
    assert.deepEqual(await recover(undefined, adapter), { ok: false, stage: "history", error });
    assert.equal(count(storage), 0);
    assert.deepEqual(storage.data, before);
    assert.deepEqual(await recover(), persisted);
    assert.equal(count(storage), 1);
  }
});

test("falha na verificação após gravação mantém a pendência para nova tentativa", async () => {
  const { storage, recover } = recoveryFixture();
  const pending = storage.data.get(queueKey);
  const adapter: ActivityStorage = {
    getItem(readKey) {
      if (readKey === key && storage.data.has(key)) throw new Error("releitura");
      return storage.getItem(readKey);
    },
    setItem: (key, value) => storage.setItem(key, value),
  };
  assert.deepEqual(await recover(undefined, adapter), { ok: false, stage: "history", error: "read-failed" });
  assert.equal(count(storage), 1);
  assert.equal(storage.data.get(queueKey), pending);
  assert.deepEqual(await recover(), alreadyPersisted);
  assert.equal(count(storage), 1);
});

test("falha na limpeza é explícita e mantém o histórico válido", async () => {
  for (const throws of [true, false]) {
    const { storage, recover } = recoveryFixture();
    const pending = storage.data.get(queueKey);
    const adapter: ActivityStorage = {
      getItem: key => storage.getItem(key),
      setItem(writeKey, value) {
        if (writeKey !== queueKey) storage.setItem(writeKey, value);
        else if (throws) throw new Error("limpeza");
      },
    };
    assert.deepEqual(await recover(undefined, adapter), { ok: false, stage: "cleanup",
      error: throws ? "write-failed" : "unconfirmed-cleanup" });
    assert.equal(count(storage), 1);
    assert.equal(storage.data.get(queueKey), pending);
    assert.deepEqual(await recover(), alreadyPersisted);
    assert.equal(count(storage), 1);
  }
});

test("fila corrompida ou incompatível bloqueia recuperação sem tocar no histórico", async () => {
  for (const [raw, error] of [["{", "invalid-json"], ['{"version":9,"confirmations":[]}', "unsupported-version"]]) {
    const { storage, recover } = recoveryFixture();
    storage.data.set(queueKey, raw);
    const before = new Map(storage.data);
    assert.deepEqual(await recover(), { ok: false, stage: "queue", error });
    assert.deepEqual(storage.data, before);
  }
});

test("histórico corrompido ou incompatível preserva o conteúdo e a fila", async () => {
  for (const [raw, error] of [["{", "invalid-data"], ['{"version":9,"evidence":[]}', "unsupported-version"],
    ['{"version":2,"evidence":[null]}', "invalid-records"]]) {
    const { storage, recover } = recoveryFixture();
    storage.data.set(v2Key, raw);
    const before = new Map(storage.data);
    assert.deepEqual(await recover(), { ok: false, stage: "history", error });
    assert.deepEqual(storage.data, before);
  }
});

test("recuperação v1 e v2 exige a meta original bloqueada, inclusive o instante exato", async () => {
  for (const version of [1, 2] as const) {
    const entry = pendingEntry(version);
    for (const goal of [undefined, { blockMinutes: entry.goal.blockMinutes, lockedAt: null },
      { blockMinutes: 25, lockedAt: entry.goal.lockedAt },
      { blockMinutes: entry.goal.blockMinutes, lockedAt: entry.goal.lockedAt - 1 }]) {
      const { storage, recover } = recoveryFixture([entry]);
      storage.data.set(goalKey, JSON.stringify({ version: 1, goals: { [goalDate]: goal } }));
      const before = new Map(storage.data);
      assert.deepEqual(await recover(), { ok: false, stage: "goal", error: "goal-mismatch" });
      assert.deepEqual(storage.data, before);
    }
  }
});

test("meta ilegível ou corrompida bloqueia até a limpeza de uma evidência v1 já existente", async () => {
  const entry = pendingEntry();
  const { storage, recover } = recoveryFixture([entry]);
  assert.ok((await appendActivities(storage, [pendingSession(entry)])).ok);
  const adapter: ActivityStorage = {
    getItem(key) {
      if (key === goalKey) throw new Error("leitura da meta");
      return storage.getItem(key);
    },
    setItem: (key, value) => storage.setItem(key, value),
  };
  assert.deepEqual(await recover(entry, adapter), { ok: false, stage: "goal", error: "read-failed" });
  storage.data.set(goalKey, "{");
  const before = new Map(storage.data);
  assert.deepEqual(await recover(), { ok: false, stage: "goal", error: "invalid-data" });
  assert.deepEqual(storage.data, before);
});

test("recupera o dia anterior com meta original e preserva evidência legada sem IDs", async () => {
  const entry = pendingEntry(1, "2026-11-03");
  const today = pendingEntry(2);
  const { storage, recover } = recoveryFixture([entry, today]);
  const legacyBlock = { id: 1, date: entry.block.date, completedAt: entry.block.completedAt,
    confirmedAt: entry.block.confirmedAt, deadline: entry.block.deadline, extra: [1, 2] };
  const legacyRecord = { timeZone: entry.timeZone, block: legacyBlock };
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [legacyRecord], extra: true }));
  const goals = storage.data.get(goalKey);
  assert.deepEqual(await recover(), persisted);
  assert.deepEqual(JSON.parse(storage.data.get(key)!).evidence[0], legacyRecord);
  assert.equal(JSON.parse(storage.data.get(key)!).extra, true);
  assert.equal(storage.data.get(goalKey), goals);
  const sessions = activitiesToFocusSessions(readActivities(storage).evidence);
  assert.equal(validateStudyDay({ date: entry.block.date, timeZone: entry.timeZone, now: clock(),
    sessions }).confirmedBlocks, 1);
  assert.equal(count(storage), 0);
});

test("fila mista é recuperada por entrada e append continua recusando lote novo misto", async () => {
  const v1 = pendingEntry();
  const v2 = pendingEntry(2, "2026-11-03");
  const { storage, recover } = recoveryFixture([v1, v2]);
  const before = new Map(storage.data);
  assert.equal((await appendActivities(storage, [pendingSession(v1), pendingSession(v2)])).error, "invalid-input");
  assert.deepEqual(storage.data, before);
  assert.deepEqual(await recover(v2), persisted);
  assert.deepEqual(await recover(v1), persisted);
  assert.equal(readActivities(storage).evidence.length, 2);
});

test("escrita incerta que persistiu é comprovada e a repetição é segura", async () => {
  const { storage, recover } = recoveryFixture();
  const adapter: ActivityStorage = {
    getItem: key => storage.getItem(key),
    setItem(writeKey, value) {
      storage.setItem(writeKey, value);
      if (writeKey === key) throw new Error("resultado incerto");
    },
  };
  assert.deepEqual(await recover(undefined, adapter), persisted);
  assert.deepEqual(await recover(), notFound);
  assert.equal(count(storage), 1);
});

test("escrita sem exceção e sem evidência comprovada preserva a pendência", async () => {
  const { storage, recover } = recoveryFixture();
  const before = new Map(storage.data);
  const adapter: ActivityStorage = { getItem: key => storage.getItem(key), setItem() {} };
  assert.deepEqual(await recover(undefined, adapter), { ok: false, stage: "history", error: "unconfirmed-write" });
  assert.deepEqual(storage.data, before);
  assert.equal(count(storage), 0);
  assert.deepEqual(await recover(), persisted);
});

test("resultado incerto com releitura indisponível permite retry sem duplicação", async () => {
  const { storage, recover } = recoveryFixture();
  const pending = storage.data.get(queueKey);
  const adapter: ActivityStorage = {
    getItem(readKey) {
      if (readKey === key && storage.data.has(key)) throw new Error("releitura indisponível");
      return storage.getItem(readKey);
    },
    setItem(writeKey, value) {
      storage.setItem(writeKey, value);
      if (writeKey === key) throw new Error("resultado incerto");
    },
  };
  assert.deepEqual(await recover(undefined, adapter), { ok: false, stage: "history", error: "read-failed" });
  assert.equal(storage.data.get(queueKey), pending);
  assert.deepEqual(await recover(), alreadyPersisted);
  assert.equal(count(storage), 1);
});

test("recuperação trata lock indisponível ou recusado antes de consultar armazenamento", async () => {
  const storage = new MemoryStorage();
  const blockId = pendingEntry().block.blockId;
  const rejected: ActivityLockCoordinator = { request() { throw new Error("negado"); } };
  assert.deepEqual(await recoverPendingConfirmation(storage, blockId, null),
    { ok: false, stage: "lock", error: "lock-unavailable" });
  assert.deepEqual(await recoverPendingConfirmation(storage, blockId, rejected),
    { ok: false, stage: "lock", error: "lock-failed" });
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.writes, 0);
});

function countGoalDecodes(storage: MemoryStorage, operation: () => void): number {
  const parse = JSON.parse;
  const raw = storage.data.get(goalKey);
  let decodes = 0;
  JSON.parse = (value, reviver) => {
    if (value === raw) decodes++;
    return parse(value, reviver);
  };
  try { operation(); }
  finally { JSON.parse = parse; }
  return decodes;
}

for (const mode of ["empty", "v1", "v2", "mixed"] as const) {
  test(`leitura ${mode} consulta as metas apenas quando há evidência v2`, () => {
    const storage = new MemoryStorage();
    const v1 = pendingEntry(1, "2026-11-03");
    const v2 = pendingEntry(2);
    storage.data.set(goalKey, JSON.stringify({ version: 1, goals: {
      [v2.goal.date]: { blockMinutes: v2.goal.blockMinutes, lockedAt: v2.goal.lockedAt },
    } }));
    for (const entry of [v1, v2]) {
      if (mode !== "mixed" && mode !== `v${entry.evidenceVersion}`) continue;
      const { sessionId, timeZone, blocks } = pendingSession(entry);
      storage.data.set(entry.evidenceVersion === 1 ? key : v2Key, JSON.stringify({
        version: entry.evidenceVersion, evidence: [{ sessionId, timeZone, block: blocks[0] }],
      }));
    }
    const usesGoals = mode === "v2" || mode === "mixed";
    assert.equal(countGoalDecodes(storage, () => {
      const result = readActivities(storage);
      assert.equal(result.ok, true);
      assert.equal(result.evidence.length, mode === "empty" ? 0 : mode === "mixed" ? 2 : 1);
    }), Number(usesGoals));
    assert.deepEqual(storage.reads, [key, v2Key, ...(usesGoals ? [goalKey] : [])]);
    assert.equal(storage.writes, 0);
  });
}

test("64 datas e cópias de dois blocos por meta usam uma decodificação e nenhum crédito adicional", () => {
  const storage = new MemoryStorage();
  const days = Array.from({ length: 64 }, (_, i) =>
    new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10));
  const entries = days.map(date => pendingEntry(2, date));
  const evidence = entries.flatMap(({ sessionId, timeZone, block }) => {
    const record = { sessionId, timeZone, block };
    const next = { ...record, block: { ...block, id: 2, blockId: block.blockId + "-2",
      completedAt: block.completedAt + 600_000, deadline: block.deadline + 600_000,
      confirmedAt: block.confirmedAt + 600_000 } };
    return [record, next, { ...record, block: { ...block, id: 3 } }];
  });
  const goals = Object.fromEntries(entries.map(({ goal }) => [goal.date,
    { blockMinutes: goal.blockMinutes, lockedAt: goal.lockedAt }]));
  const raw = JSON.stringify({ version: 2, evidence });
  storage.data.set(v2Key, raw);
  storage.data.set(goalKey, JSON.stringify({ version: 1, goals }));
  assert.equal(countGoalDecodes(storage, () => {
    const result = readActivities(storage);
    assert.equal(result.ok, true);
    assert.equal(result.rejectedRecords, 0);
    assert.equal(result.evidence.length, 128);
    assert.equal(result.evidence[0].block.id, 1);
    const sessions = activitiesToFocusSessions(result.evidence);
    for (const { goal } of entries) {
      const result = validateStudyDay({ date: goal.date, sessions, now: clock(), goal, timeZone: entries[0].timeZone });
      assert.equal(result.confirmedBlocks, 2);
      assert.equal(result.confirmedSeconds, 1200);
      assert.equal(result.validated, true);
    }
  }), 1);
  assert.deepEqual(storage.reads, [key, v2Key, goalKey]);

  const date = days.at(-1)!;
  const original = goals[date];
  for (const mutation of [{ ...original, blockMinutes: 5 }, { ...original, lockedAt: null },
    { ...original, lockedAt: entries.at(-1)!.block.startedAt + 1 }, undefined]) {
    const updated = { ...goals };
    if (mutation === undefined) delete updated[date];
    else Object.assign(updated, { [date]: mutation });
    storage.data.set(goalKey, JSON.stringify({ version: 1, goals: updated }));
    assert.equal(countGoalDecodes(storage, () => assert.deepEqual(readActivities(storage), {
      ok: false, evidence: [], rejectedRecords: 0, error: "goal-mismatch",
    })), 1);
  }
  assert.equal(storage.data.get(v2Key), raw);
  assert.equal(storage.writes, 0);
});

test("append v2 valida histórico e novos blocos no mesmo retrato sob lock e relê o bruto antes de escrever", async () => {
  const first = pendingEntry(2, "2026-11-03");
  const second = pendingEntry(2);
  const { storage, locks } = recoveryFixture([first, second]);
  assert.equal((await coordinatedAppend(storage, [pendingSession(first)], locks)).ok, true);
  storage.reads.length = 0;
  const parse = JSON.parse;
  const raw = storage.data.get(goalKey);
  let decodes = 0;
  JSON.parse = (value, reviver) => {
    if (value === raw) decodes++;
    return parse(value, reviver);
  };
  try {
    const appended = await coordinatedAppend(storage, [pendingSession(second)], locks);
    assert.equal(appended.ok, true);
    assert.equal(appended.evidence.length, 2);
  } finally { JSON.parse = parse; }
  assert.equal(decodes, 1);
  assert.deepEqual(storage.reads, [key, v2Key, goalKey, key, v2Key, goalKey]);
});

for (const error of ["invalid-data", "unsupported-version", "read-failed"] as const) {
  test(`uma nova leitura de v2 detecta ${error} na meta após um retrato válido`, async () => {
    const entry = pendingEntry(2);
    const { storage, locks } = recoveryFixture([entry]);
    assert.equal((await coordinatedAppend(storage, [pendingSession(entry)], locks)).ok, true);
    assert.equal(readActivities(storage).ok, true);

    const raw = storage.data.get(v2Key);
    if (error === "invalid-data") storage.data.set(goalKey, "{");
    if (error === "unsupported-version") storage.data.set(goalKey, '{"version":2,"goals":{}}');
    const adapter: ActivityStorage = {
      getItem(readKey) {
        if (readKey === goalKey && error === "read-failed") throw new Error("meta indisponível");
        return storage.getItem(readKey);
      },
      setItem() { assert.fail("histórico indisponível não permite escrita"); },
    };
    assert.deepEqual(readActivities(adapter), { ok: false, evidence: [], rejectedRecords: 0, error });
    assert.equal((await coordinatedAppend(adapter, [pendingSession(entry)], locks)).error, error);
    assert.equal(storage.data.get(v2Key), raw);
  });
}

test("recuperação relê a meta original depois da prova oficial e preserva a fila se ela mudou", async () => {
  const entry = pendingEntry(2);
  const previous = pendingEntry(2, "2026-11-03");
  const { storage, recover } = recoveryFixture([entry, previous]);
  const pendingBefore = storage.data.get(queueKey);
  let goalReads = 0;
  const adapter: ActivityStorage = {
    getItem(readKey) {
      const raw = storage.getItem(readKey);
      if (readKey !== goalKey || ++goalReads !== 4) return raw;
      const envelope = JSON.parse(raw!);
      envelope.goals[entry.goal.date].lockedAt--;
      return JSON.stringify(envelope);
    },
    setItem(writeKey, value) { storage.setItem(writeKey, value); },
  };

  assert.deepEqual(await recover(entry, adapter), { ok: false, stage: "goal", error: "goal-mismatch" });
  assert.equal(goalReads, 4);
  assert.equal(storage.data.get(queueKey), pendingBefore);
  assert.equal(readActivities(storage).evidence.length, 1);
  assert.deepEqual(await recover(entry), alreadyPersisted);
  assert.equal(readActivities(storage).evidence.length, 1);
});
