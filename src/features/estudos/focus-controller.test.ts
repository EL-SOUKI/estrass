import assert from "node:assert/strict";
import { test } from "node:test";
import type { FocusSession } from "./focus-session";
import type { FocusLockCoordinator } from "./focus-lock";
import type { ActivityStorage } from "./activity-store";
import type { FocusRuntime } from "./focus-runtime";

// Node 24 executa TS nativo; resolve apenas os imports locais desta integração,
// sem mudar o tsconfig nem as resoluções usadas pelo Next.js na aplicação.
const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const hooks = registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => unknown) {
    if (context.parentURL?.endsWith("/focus-controller.ts") && specifier.startsWith("./") && !specifier.endsWith(".ts")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const controllerPath = "./focus-controller.ts";
const runtimePath = "./focus-runtime.ts";
const motorPath = "./focus-session.ts";
const storagePath = "./activity-store.ts";
const lockPath = "./focus-lock.ts";
const { createFocusController }: typeof import("./focus-controller") = await import(controllerPath);
const { connectFocusRuntime }: typeof import("./focus-runtime") = await import(runtimePath);
const { createFocusSession, transitionFocusSession }: typeof import("./focus-session") = await import(motorPath);
const { appendActivities, readActivities, ACTIVITY_STORAGE_KEY }: typeof import("./activity-store") = await import(storagePath);
const { createFocusControl, FOCUS_LOCK_NAME }: typeof import("./focus-lock") = await import(lockPath);
hooks.deregister();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
// Exclusão simulada, sem abas reais. Persistências desta integração são seriadas.
class Locks implements FocusLockCoordinator {
  held = new Set<string>();
  gate?: Promise<void>;
  entered = deferred();
  async request<T>(name: string, options: { mode: "exclusive"; ifAvailable?: true },
    operation: (lock: { name: string } | null) => T | Promise<T>): Promise<T> {
    this.entered.resolve();
    await this.gate;
    if (this.held.has(name)) {
      assert.equal(options.ifAvailable, true);
      return await operation(null);
    }
    this.held.add(name);
    try { return await operation({ name }); }
    finally { this.held.delete(name); }
  }
}
class Storage implements ActivityStorage {
  private records = new Map<string, string>();
  get data() { return this.records.get(ACTIVITY_STORAGE_KEY) ?? null; }
  set data(value: string | null) {
    if (value === null) this.records.delete(ACTIVITY_STORAGE_KEY);
    else this.records.set(ACTIVITY_STORAGE_KEY, value);
  }
  failRead = false;
  fail = false;
  writes = 0;
  getItem(key: string) {
    if (this.failRead) throw new Error("leitura indisponível");
    return this.records.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.fail) throw new Error("quota");
    this.records.set(key, value);
    this.writes++;
  }
}
function setup() {
  let now = Date.parse("2026-11-04T12:00:00Z");
  const locks = new Locks();
  const storage = new Storage();
  const control = createFocusControl(locks);
  const model = createFocusController({ storage, control, clock: () => now,
    persist: sessions => appendActivities(storage, sessions, locks) });
  return { model, locks, storage, control, advance(ms: number) { now += ms; },
    block() { for (let i = 0; i < 10; i++) { now += 30_000; model.tick(); } } };
}

test("início só ocorre após aquisição; cliques repetidos não criam sessões", async () => {
  const s = setup();
  const gate = deferred();
  s.locks.gate = gate.promise;
  const starting = s.model.start();
  assert.equal(s.model.getSnapshot().session, null);
  await s.model.start();
  gate.resolve();
  await starting;
  const session = s.model.getSnapshot().session;
  assert.equal(session?.status, "active");
  await s.model.start();
  assert.equal(s.model.getSnapshot().session, session);
  await s.model.dispose();
});

test("segunda instância recebe recusa explícita e não inicia motor", async () => {
  const s = setup();
  await s.model.start();
  const other = createFocusController({ storage: s.storage, control: createFocusControl(s.locks) });
  await other.start();
  assert.equal(other.getSnapshot().session, null);
  assert.match(other.getSnapshot().controlError, /Outra aba/);
  await s.model.dispose();
  await other.dispose();
});

test("API ausente nunca autoriza início", async () => {
  const model = createFocusController({ storage: new Storage(), control: createFocusControl(null) });
  await model.start();
  assert.equal(model.getSnapshot().session, null);
  assert.match(model.getSnapshot().controlError, /Web Locks/);
  await model.dispose();
});

test("pausa, retomada e invisibilidade usam tempo reconhecido pelo motor", async () => {
  const s = setup();
  await s.model.start();
  s.advance(10_000);
  s.model.act({ type: "pause" });
  assert.equal(s.model.getSnapshot().session?.partialMs, 10_000);
  s.advance(100_000);
  s.model.act({ type: "resume" });
  s.advance(5_000);
  s.model.act({ type: "visibility-lost" });
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().session?.activeMs, 15_000);
  assert.equal(s.locks.held.has(FOCUS_LOCK_NAME), true);
  await s.model.dispose();
});

test("lacuna longa e regressão suspendem sem creditar intervalo", async () => {
  const s = setup();
  await s.model.start();
  s.advance(31_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.activeMs, 0);
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  s.model.act({ type: "resume" });
  s.advance(-1_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().session?.activeMs, 0);
  await s.model.dispose();
});

test("confirmação exige presença e só credita visualmente o histórico após salvar", async () => {
  const s = setup();
  const gate = deferred();
  // Usa relógio explicitamente controlado para completar um bloco real.
  let now = Date.parse("2026-11-04T12:00:00Z");
  const delayed = createFocusController({ storage: s.storage, control: createFocusControl(s.locks), clock: () => now,
    persist: async sessions => { await gate.promise; return appendActivities(s.storage, sessions, s.locks); } });
  await delayed.start();
  for (let i = 0; i < 10; i++) { now += 30_000; delayed.tick(); }
  assert.equal(delayed.getSnapshot().session?.status, "confirming");
  assert.equal(s.storage.writes, 0);
  assert.equal(delayed.getSnapshot().daily?.confirmedBlocks, 0);
  delayed.act({ type: "confirm", blockId: 1 });
  assert.equal(delayed.getSnapshot().session?.status, "paused");
  assert.equal(delayed.getSnapshot().pending, 1);
  assert.equal(delayed.getSnapshot().daily?.confirmedBlocks, 0);
  const saving = delayed.save();
  assert.strictEqual(delayed.save(), saving);
  gate.resolve();
  await saving;
  assert.equal(delayed.getSnapshot().pending, 0);
  assert.equal(delayed.getSnapshot().daily?.confirmedBlocks, 1);
  const [record] = readActivities(s.storage).evidence;
  assert.equal(record.sessionId, delayed.getSnapshot().session?.sessionId);
  assert.equal(record.block.blockId, delayed.getSnapshot().session?.blocks[0].blockId);
  await delayed.dispose();
  await s.model.dispose();
});

test("falha de persistência retém evidência; retry não duplica crédito", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.fail = true;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.match(s.model.getSnapshot().storageError, /não salvas/);
  s.storage.fail = false;
  await s.model.save();
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.storage.writes, 1);
  await s.model.dispose();
});

test("confirmação expirada não gera evidência nem persistência", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.advance(60_001);
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.storage.writes, 0);
  await s.model.dispose();
});

test("encerrar libera controle e mantém pendências para nova tentativa", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.fail = true;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.end();
  assert.equal(s.model.getSnapshot().session?.status, "ended");
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.locks.held.size, 0);
  const oldId = s.model.getSnapshot().session?.sessionId;
  await s.model.start();
  assert.equal(s.model.getSnapshot().session?.sessionId, oldId);
  s.storage.fail = false;
  await s.model.save();
  await s.model.start();
  assert.notEqual(s.model.getSnapshot().session?.sessionId, oldId);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  await s.model.dispose();
});

test("cancelamento de início pendente impede aquisição tardia e permite tentar de novo", async () => {
  const s = setup();
  const gate = deferred();
  s.locks.gate = gate.promise;
  const starting = s.model.start();
  await s.locks.entered.promise;
  const ending = s.model.end();
  gate.resolve();
  await Promise.all([starting, ending]);
  assert.equal(s.model.getSnapshot().session, null);
  assert.equal(s.model.getSnapshot().acquiring, false);
  assert.equal(s.locks.held.size, 0);
  await s.model.start();
  assert.equal(s.model.getSnapshot().session?.status, "active");
  await s.model.dispose();
});

test("desmontagem durante aquisição não notifica nem inicia sessão tardia", async () => {
  const s = setup();
  let notifications = 0;
  s.model.subscribe(() => { notifications++; });
  const gate = deferred();
  s.locks.gate = gate.promise;
  const starting = s.model.start();
  await s.locks.entered.promise;
  const cleanup = s.model.dispose();
  const before = notifications;
  gate.resolve();
  await Promise.all([starting, cleanup]);
  assert.equal(notifications, before);
  assert.equal(s.model.getSnapshot().session, null);
  assert.equal(s.locks.held.size, 0);
});

function confirmedSession(start: number): FocusSession {
  let now = start;
  let state = createFocusSession(() => now);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  for (let i = 0; i < 10; i++) { now += 30_000; state = transitionFocusSession(state, { type: "tick" }, () => now); }
  return transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => now);
}

test("meta diária inclui evidências históricas e não somente a sessão atual", async () => {
  const s = setup();
  const start = Date.parse("2026-11-04T10:00:00Z");
  await appendActivities(s.storage, [confirmedSession(start), confirmedSession(start + 600_000)], s.locks);
  s.model.refresh();
  assert.equal(s.model.getSnapshot().session, null);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 2);
  assert.equal(s.model.getSnapshot().daily?.validated, true);
  await s.model.dispose();
});

test("histórico corrompido bloqueia crédito e gravação sem apagar bruto", async () => {
  const s = setup();
  s.storage.data = "{";
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily, null);
  await s.model.start();
  s.block();
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.storage.data, "{");
  await s.model.dispose();
});

test("mudança de dia usa o mesmo fuso no motor e na meta diária", async () => {
  const s = setup();
  await s.model.start();
  s.advance(Date.parse("2026-11-05T02:59:50Z") - s.model.getSnapshot().now);
  s.model.tick();
  s.model.act({ type: "resume" });
  s.advance(20_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().session?.partialMs, 0);
  assert.equal(s.model.getSnapshot().session?.date, "2026-11-05");
  assert.equal(s.model.getSnapshot().daily?.date, "2026-11-05");
  await s.model.dispose();
});

test("runtime remove timer e listeners uma vez e libera sessão", async () => {
  const s = setup();
  let visible = true;
  let tick!: () => void;
  let visibility!: () => void;
  let history!: () => void;
  const stopped: string[] = [];
  const runtime: FocusRuntime = {
    visible: () => visible,
    everySecond(callback) { tick = callback; return () => { stopped.push("timer"); }; },
    onVisibility(callback) { visibility = callback; return () => { stopped.push("visibility"); }; },
    onHistory(callback) { history = callback; return () => { stopped.push("history"); }; },
  };
  const disconnect = connectFocusRuntime(s.model, runtime);
  await s.model.start();
  s.advance(1_000);
  tick();
  assert.equal(s.model.getSnapshot().session?.activeMs, 1_000);
  visible = false;
  visibility();
  s.advance(10_000);
  tick();
  assert.equal(s.model.getSnapshot().session?.activeMs, 1_000);
  visible = true;
  visibility();
  history();
  disconnect();
  disconnect();
  await s.control.dispose();
  assert.deepEqual(stopped, ["timer", "visibility", "history"]);
  assert.equal(s.locks.held.size, 0);
  const snapshot = s.model.getSnapshot();
  tick();
  assert.equal(s.model.getSnapshot(), snapshot);
});

test("montar, limpar e montar novamente não reutiliza controle descartado (Strict Mode)", async () => {
  const first = setup();
  await first.model.dispose();
  await first.model.start();
  assert.equal(first.model.getSnapshot().session, null);
  const next = createFocusController({ storage: first.storage, control: createFocusControl(first.locks) });
  await next.start();
  assert.equal(next.getSnapshot().session?.status, "active");
  await next.dispose();
});

test("confirmações enquanto gravação está pendente são salvas em sequência sem perda", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const gate = deferred();
  let now = Date.parse("2026-11-04T12:00:00Z");
  let calls = 0;
  let concurrent = 0;
  let maximum = 0;
  const model = createFocusController({ storage, control: createFocusControl(locks), clock: () => now,
    persist: async sessions => {
      concurrent++;
      maximum = Math.max(maximum, concurrent);
      if (++calls === 1) await gate.promise;
      try {
        assert.ok(sessions.every(s => s.blocks.every(b => b.confirmedAt !== null)));
        return await appendActivities(storage, sessions, locks);
      } finally { concurrent--; }
    } });
  await model.start();
  for (let block = 1; block <= 2; block++) {
    for (let i = 0; i < 10; i++) { now += 30_000; model.tick(); }
    model.act({ type: "confirm", blockId: block });
    await Promise.resolve();
    if (block === 1) model.act({ type: "resume" });
  }
  assert.equal(model.getSnapshot().pending, 2);
  assert.equal(model.getSnapshot().daily?.validated, false);
  gate.resolve();
  await model.save();
  assert.equal(maximum, 1);
  assert.equal(calls, 2);
  assert.equal(model.getSnapshot().pending, 0);
  assert.equal(model.getSnapshot().daily?.validated, true);
  assert.equal(model.getSnapshot().daily?.confirmedSeconds, 600);
  await model.dispose();
});

test("rejeição inesperada da persistência permite retry e mantém confirmação", async () => {
  const storage = new Storage();
  const locks = new Locks();
  let now = Date.parse("2026-11-04T12:00:00Z");
  let fail = true;
  const model = createFocusController({ storage, control: createFocusControl(locks), clock: () => now,
    persist: sessions => {
      if (fail) return Promise.reject(new Error("indisponível"));
      return appendActivities(storage, sessions, locks);
    } });
  await model.start();
  for (let i = 0; i < 10; i++) { now += 30_000; model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  assert.equal(model.getSnapshot().pending, 1);
  assert.equal(model.getSnapshot().saving, false);
  fail = false;
  await model.save();
  assert.equal(model.getSnapshot().pending, 0);
  assert.equal(storage.writes, 1);
  await model.dispose();
});

test("resultado tardio de gravação após desmontagem não notifica consumidor", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const gate = deferred();
  let now = Date.parse("2026-11-04T12:00:00Z");
  let notifications = 0;
  const model = createFocusController({ storage, control: createFocusControl(locks), clock: () => now,
    persist: async sessions => { await gate.promise; return appendActivities(storage, sessions, locks); } });
  model.subscribe(() => { notifications++; });
  await model.start();
  for (let i = 0; i < 10; i++) { now += 30_000; model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  const saving = model.save();
  await model.dispose();
  const before = notifications;
  gate.resolve();
  await saving;
  assert.equal(notifications, before);
  assert.equal(locks.held.size, 0);
  assert.equal(readActivities(storage).evidence.length, 1);
});

test("falha de liberação é apresentada e impede novo início nesta instância", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const control = createFocusControl(locks);
  const model = createFocusController({ storage, control: {
    acquire: () => control.acquire(),
    dispose: () => control.dispose(),
    async release() { await control.release(); return { ok: false, error: "release-failed" }; },
  } });
  await model.start();
  await model.end();
  assert.equal(model.getSnapshot().releaseFailed, true);
  assert.match(model.getSnapshot().controlError, /liberação/);
  await model.start();
  assert.equal(model.getSnapshot().session?.status, "ended");
  await model.dispose();
});

test("cronômetro legado mantém leitura e gravação de cinco minutos com histórico v2 válido", async () => {
  const s = setup();
  const start = Date.parse("2026-11-03T10:00:00Z");
  const date = "2026-11-03";
  const v2 = "juh:atividades:v2";
  const completedAt = start + 600_000;
  s.storage.setItem("juh:metas-diarias:v1", JSON.stringify({ version: 1,
    goals: { [date]: { blockMinutes: 10, lockedAt: start } } }));
  s.storage.setItem(v2, JSON.stringify({ version: 2, evidence: [{ sessionId: "previous-session",
    timeZone: "America/Sao_Paulo", block: { id: 1, blockId: "previous-block", date, startedAt: start,
      blockMinutes: 10, completedAt, deadline: completedAt + 60_000, confirmedAt: completedAt } }] }));
  const before = s.storage.getItem(v2);
  await appendActivities(s.storage, [confirmedSession(Date.parse("2026-11-04T10:00:00Z"))], s.locks);
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  await s.model.start();
  s.block();
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().daily?.confirmedSeconds, 600);
  assert.equal(s.model.getSnapshot().daily?.validated, true);
  assert.equal(s.storage.getItem(v2), before);
  await s.model.dispose();
});
