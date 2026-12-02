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
    if (/\/(focus-controller|daily-goal-selection|daily-goal-store|calendar-day|calendar-source|rest-store)\.ts$/.test(context.parentURL ?? "") && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const controllerPath = "./focus-controller.ts";
const runtimePath = "./focus-runtime.ts";
const motorPath = "./focus-session.ts";
const storagePath = "./activity-store.ts";
const queuePath = "./pending-confirmations-store.ts";
const { PENDING_CONFIRMATIONS_STORAGE_KEY, readPendingConfirmations }: typeof import("./pending-confirmations-store") = await import(queuePath);
const lockPath = "./focus-lock.ts";
const { createFocusController }: typeof import("./focus-controller") = await import(controllerPath);
const { connectFocusRuntime, createFocusStorageChannel, hasUnsavedFocusProgress, isFocusStorageChange, retryFocusConfirmations }: typeof import("./focus-runtime") = await import(runtimePath);
const { createFocusSession, transitionFocusSession }: typeof import("./focus-session") = await import(motorPath);
const { appendActivities, readActivities, ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, ACTIVITY_LOCK_NAME }: typeof import("./activity-store") = await import(storagePath);
const { createFocusControl, FOCUS_LOCK_NAME }: typeof import("./focus-lock") = await import(lockPath);
const goalsPath = "./daily-goal-store.ts";
const calendarPath = "../calendario/calendar-day.ts";
const restPath = "../calendario/rest-store.ts";
const { DAILY_GOAL_STORAGE_KEY, readDailyGoal, selectDailyGoal }: typeof import("./daily-goal-store") = await import(goalsPath);
const { classifyCalendarDay, readCalendarActivities }: typeof import("../calendario/calendar-day") = await import(calendarPath);
const { changeRestPlan }: typeof import("../calendario/rest-store") = await import(restPath);
const selectionPath = "./daily-goal-selection.ts";
const durationPath = "./daily-goal.ts";
const { readGoalSelection, saveGoalSelection }: typeof import("./daily-goal-selection") = await import(selectionPath);
const { BLOCK_MINUTES, dailyGoalTotalMinutes }: typeof import("./daily-goal") = await import(durationPath);
hooks.deregister();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
// Exclusão simulada, sem abas reais. Persistências desta integração são seriadas.
class Locks implements FocusLockCoordinator {
  held = new Set<string>();
  requests: string[] = [];
  gate?: Promise<void>;
  entered = deferred();
  async request<T>(name: string, options: { mode: "exclusive"; ifAvailable?: true },
    operation: (lock: { name: string } | null) => T | Promise<T>): Promise<T> {
    this.requests.push(name);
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
  removeItem(key: string) { this.records.delete(key); }
  clear() { this.records.clear(); }
  readonly reads = new Map<string, number>();
  failRead = false;
  failReadKey?: string;
  fail = false;
  activityWrites = 0;
  beforeWrite?: (key: string, value: string) => "ignore" | void;
  afterWrite?: (key: string) => void;
  getItem(key: string) {
    this.reads.set(key, (this.reads.get(key) ?? 0) + 1);
    if (this.failRead || this.failReadKey === key) throw new Error("leitura indisponível");
    return this.records.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.fail) throw new Error("quota");
    if (this.beforeWrite?.(key, value) === "ignore") return;
    this.records.set(key, value);
    if (key === ACTIVITY_STORAGE_KEY || key === ACTIVITY_STORAGE_V2_KEY) this.activityWrites++;
    this.afterWrite?.(key);
  }
}
function setup(start = "2026-11-04T12:00:00Z") {
  let now = Date.parse(start);
  const locks = new Locks();
  const storage = new Storage();
  const control = createFocusControl(locks);
  let monotonic = 0;
  const model = createFocusController({ storage, control, coordinator: locks, clock: () => now,
    monotonicClock: () => monotonic });
  function advance(ms: number) {
    now += ms;
    monotonic += Math.max(ms, 0);
  }
  return { model, locks, storage, control, clock: () => now, advance,
    block(minutes = 5) { for (let i = 0; i < minutes * 2; i++) { advance(30_000); model.tick(); } } };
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
  const other = createFocusController({ storage: s.storage, control: createFocusControl(s.locks), coordinator: s.locks });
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
  const delayed = createFocusController({ storage: s.storage, control: createFocusControl(s.locks), coordinator: s.locks, clock: () => now,
    persist: async sessions => { await gate.promise; return appendActivities(s.storage, sessions, s.locks); } });
  await delayed.start();
  for (let i = 0; i < 10; i++) { now += 30_000; delayed.tick(); }
  assert.equal(delayed.getSnapshot().session?.status, "confirming");
  assert.equal(s.storage.activityWrites, 0);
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
  assert.equal(s.storage.activityWrites, 1);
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
  assert.equal(s.storage.activityWrites, 0);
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
  await s.model.start();
  s.storage.data = "{";
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily, null);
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
  const next = createFocusController({ storage: first.storage, control: createFocusControl(first.locks), coordinator: first.locks });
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
  const model = createFocusController({ storage, control: createFocusControl(locks), coordinator: locks, clock: () => now,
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
  const model = createFocusController({ storage, control: createFocusControl(locks), coordinator: locks, clock: () => now,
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
  assert.equal(storage.activityWrites, 1);
  await model.dispose();
});

test("resultado tardio de gravação após desmontagem não notifica consumidor", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const gate = deferred();
  let now = Date.parse("2026-11-04T12:00:00Z");
  let notifications = 0;
  const model = createFocusController({ storage, control: createFocusControl(locks), coordinator: locks, clock: () => now,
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
  const model = createFocusController({ storage, coordinator: locks, control: {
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

const TEST_DATE = "2026-11-04";

test("início padrão grava a meta de cinco minutos antes de publicar o motor ativo", async () => {
  const s = setup();
  const observed: unknown[] = [];
  s.model.subscribe(() => {
    if (s.model.getSnapshot().session?.status === "active") observed.push(readDailyGoal(s.storage, TEST_DATE));
  });
  await s.model.start();
  assert.ok(observed.length > 0);
  for (const goal of observed) assert.deepEqual(goal, { ok: true, source: "stored",
    goal: { date: TEST_DATE, blockMinutes: 5, locked: true, lockedAt: s.clock() } });
  assert.equal(s.model.getSnapshot().session?.blockMinutes ?? 5, 5);
  s.block();
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.ok(s.storage.getItem(ACTIVITY_STORAGE_KEY));
  assert.equal(s.storage.getItem(ACTIVITY_STORAGE_V2_KEY), null);
  await s.model.dispose();
});

test("duas abas disputam simultaneamente uma meta persistida de dez minutos", async () => {
  const s = setup();
  assert.ok((await selectDailyGoal(s.storage, TEST_DATE, 10, { clock: s.clock, coordinator: s.locks })).ok);
  const other = createFocusController({ storage: s.storage, clock: s.clock,
    control: createFocusControl(s.locks), coordinator: s.locks });
  await Promise.all([s.model.start(), other.start()]);
  const controllers = [s.model, other];
  assert.equal(controllers.filter(model => model.getSnapshot().session?.blockMinutes === 10).length, 1);
  assert.equal(controllers.filter(model => /Outra aba/.test(model.getSnapshot().controlError)).length, 1);
  const official = readDailyGoal(s.storage, TEST_DATE);
  assert.ok(official.ok && official.goal.locked && official.goal.blockMinutes === 10);
  await Promise.all(controllers.map(model => model.dispose()));
});

test("falha ao gravar o bloqueio libera a sessão exclusiva e permite novo início", async () => {
  const s = setup();
  assert.ok((await selectDailyGoal(s.storage, TEST_DATE, 10, { clock: s.clock, coordinator: s.locks })).ok);
  const previous = s.storage.getItem(DAILY_GOAL_STORAGE_KEY);
  s.storage.fail = true;
  await s.model.start();
  assert.equal(s.model.getSnapshot().session, null);
  assert.match(s.model.getSnapshot().controlError, /bloquear.*write-failed/);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), previous);
  assert.equal(s.locks.held.size, 0);
  s.storage.fail = false;
  await s.model.start();
  assert.equal(s.model.getSnapshot().session?.blockMinutes, 10);
  await s.model.dispose();
});

test("meia-noite enquanto aguarda a meta impede gravação e início para a data anterior", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  const entered = deferred();
  const gate = deferred();
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    coordinator: { async request(name, options, operation) {
      assert.equal(name, ACTIVITY_LOCK_NAME);
      entered.resolve();
      await gate.promise;
      return s.locks.request(name, options, operation);
    } } });
  const start = model.start();
  await entered.promise;
  s.advance(1_000);
  gate.resolve();
  await start;
  assert.equal(model.getSnapshot().session, null);
  assert.match(model.getSnapshot().controlError, /data mudou/);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
  assert.equal(s.locks.held.size, 0);
  await model.start();
  assert.equal(model.getSnapshot().session?.date, "2026-11-05");
  await model.dispose();
});

test("meia-noite entre o bloqueio gravado e a resposta impede que o motor use a meta anterior", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    coordinator: { async request(name, options, operation) {
      const result = await s.locks.request(name, options, operation);
      s.advance(1_000);
      return result;
    } } });
  await model.start();
  assert.equal(model.getSnapshot().session, null);
  assert.equal(s.locks.held.size, 0);
  const previous = readDailyGoal(s.storage, TEST_DATE);
  assert.ok(previous.ok && previous.goal.locked);
  await model.dispose();
});

test("cancelamento e desmontagem durante a espera da meta impedem gravação tardia", async () => {
  for (const action of ["end", "dispose"] as const) {
    const s = setup();
    const entered = deferred();
    const gate = deferred();
    const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
      coordinator: { async request(name, options, operation) {
        entered.resolve();
        await gate.promise;
        return s.locks.request(name, options, operation);
      } } });
    const start = model.start();
    await entered.promise;
    await model[action]();
    gate.resolve();
    await start;
    assert.equal(model.getSnapshot().session, null);
    assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
    assert.equal(s.locks.held.size, 0);
    await model.dispose();
  }
});

test("seleção concorrente entre a leitura e o bloqueio impede início com duração antiga", async () => {
  const s = setup();
  const entered = deferred();
  const gate = deferred();
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    coordinator: { async request(name, options, operation) {
      entered.resolve();
      await gate.promise;
      return s.locks.request(name, options, operation);
    } } });
  const start = model.start();
  await entered.promise;
  assert.ok((await selectDailyGoal(s.storage, TEST_DATE, 20, { clock: s.clock, coordinator: s.locks })).ok);
  gate.resolve();
  await start;
  assert.equal(model.getSnapshot().session, null);
  assert.match(model.getSnapshot().controlError, /conflict/);
  assert.equal(s.locks.held.size, 0);
  await model.start();
  assert.equal(model.getSnapshot().session?.blockMinutes, 20);
  await model.dispose();
});

test("evidência v1 gravada antes do lock impede selecionar uma meta incompatível", async () => {
  const s = setup();
  const entered = deferred();
  const gate = deferred();
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    coordinator: { async request(name, options, operation) {
      entered.resolve();
      await gate.promise;
      return s.locks.request(name, options, operation);
    } } });
  const start = model.start(10);
  await entered.promise;
  assert.ok((await appendActivities(s.storage, [confirmedSession(s.clock() - 600_000)], s.locks)).ok);
  const original = s.storage.getItem(ACTIVITY_STORAGE_KEY);
  gate.resolve();
  await start;
  assert.match(model.getSnapshot().controlError, /incompatível/);
  assert.equal(model.getSnapshot().session, null);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
  assert.equal(s.storage.getItem(ACTIVITY_STORAGE_KEY), original);
  await model.start();
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
  await model.dispose();
});

test("meta corrompida impede início e preserva os dados brutos", async () => {
  const s = setup();
  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, "{");
  await s.model.start(10);
  assert.equal(s.model.getSnapshot().session, null);
  assert.match(s.model.getSnapshot().controlError, /ler a meta/);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), "{");
  assert.equal(s.locks.held.size, 0);
  await s.model.dispose();
});

test("dois blocos de dez minutos sobrevivem a regressão e retry, validam calendário e impedem descanso", async () => {
  const s = setup();
  const startedAt = s.clock();
  await s.model.start(10);
  const initial = s.model.getSnapshot().session;
  assert.equal(initial?.blockMinutes, 10);
  assert.equal(initial?.studyStartedAt, startedAt);
  s.advance(10_000);
  s.model.tick();
  s.advance(-1_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().session?.partialMs, 10_000);
  assert.equal(s.model.getSnapshot().session?.blockMinutes, 10);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  s.advance(1_000);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "active");

  const classify = () => classifyCalendarDay({ date: TEST_DATE, now: s.clock(), activities: readCalendarActivities(s.storage) });
  s.block(10);
  s.storage.fail = true;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(classify().confirmedBlocks, 0);
  s.storage.fail = false;
  await s.model.save();
  assert.equal(classify().confirmedBlocks, 1);
  assert.equal(classify().status, "andamento");
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "active");
  s.block(10);
  s.model.act({ type: "confirm", blockId: 2 });
  await s.model.save();
  s.model.act({ type: "confirm", blockId: 2 });
  await s.model.save();
  const evidence = readActivities(s.storage).evidence;
  assert.equal(evidence.length, 2);
  assert.equal(new Set(evidence.map(record => record.block.blockId)).size, 2);
  for (const record of evidence) {
    assert.equal(record.sessionId, initial?.sessionId);
    assert.equal(record.block.blockMinutes, 10);
    assert.equal(record.block.startedAt, startedAt);
  }
  assert.equal(s.storage.getItem(ACTIVITY_STORAGE_KEY), null);
  assert.equal(s.storage.activityWrites, 2);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().daily?.validated, true);
  assert.equal(classify().status, "estudou");
  assert.equal(classify().confirmedSeconds, 1_200);
  assert.equal((await changeRestPlan(s.storage, TEST_DATE, "plan", s.clock, s.locks)).error, "studied");
  await s.model.dispose();
});

test("retomada após meia-noite bloqueia a meta do novo dia e usa um novo motor", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  await s.model.start(10);
  const oldId = s.model.getSnapshot().session?.sessionId;
  s.advance(1_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.ok((await selectDailyGoal(s.storage, "2026-11-05", 25, { clock: s.clock, coordinator: s.locks })).ok);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.date, "2026-11-05");
  assert.equal(s.model.getSnapshot().session?.blockMinutes, 25);
  assert.equal(s.model.getSnapshot().session?.studyStartedAt, s.clock());
  assert.notEqual(s.model.getSnapshot().session?.sessionId, oldId);
  assert.equal(s.locks.held.has(FOCUS_LOCK_NAME), true);
  await s.model.dispose();
});

test("histórico corrompido antes do início impede a sessão e mantém a meta sem gravação", async () => {
  const s = setup();
  s.storage.data = "{";
  await s.model.start();
  assert.equal(s.model.getSnapshot().session, null);
  assert.match(s.model.getSnapshot().controlError, /verificar o histórico/);
  assert.equal(s.storage.data, "{");
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
  assert.equal(s.locks.held.size, 0);
  await s.model.dispose();
});

test("aba oculta durante o bloqueio de meta não inicia o motor", async () => {
  const s = setup();
  const entered = deferred();
  const gate = deferred();
  let visible = true;
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    canActivate: () => visible,
    coordinator: { async request(name, options, operation) {
      entered.resolve();
      await gate.promise;
      return s.locks.request(name, options, operation);
    } } });
  const start = model.start();
  await entered.promise;
  visible = false;
  gate.resolve();
  await start;
  assert.equal(model.getSnapshot().session, null);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
  assert.equal(s.locks.held.size, 0);
  await model.dispose();
});

test("retry após a virada grava pendências v1 e v2 sem misturar versões na mesma escrita", async () => {
  const s = setup("2026-11-05T02:54:30Z");
  const persist = async (sessions: readonly FocusSession[]) => {
    if (sessions[0].blockMinutes === undefined && rejectV1) {
      return { ok: false, error: "write-failed" as const, evidence: [], rejectedRecords: 0 };
    }
    return appendActivities(s.storage, sessions, s.locks);
  };
  let rejectV1 = true;
  const model = createFocusController({ storage: s.storage, control: s.control, clock: s.clock,
    coordinator: s.locks, persist });
  await model.start();
  for (let tick = 0; tick < 10; tick++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  assert.equal(model.getSnapshot().pending, 1);
  s.advance(30_000);
  model.tick();
  assert.ok((await selectDailyGoal(s.storage, "2026-11-05", 10, { clock: s.clock, coordinator: s.locks })).ok);
  await model.act({ type: "resume" });
  for (let tick = 0; tick < 20; tick++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  assert.equal(model.getSnapshot().pending, 2);
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 0);
  rejectV1 = false;
  await model.save();
  assert.equal(model.getSnapshot().pending, 0);
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.storage.activityWrites, 2);
  assert.equal(readActivities(s.storage).evidence.length, 2);
  await model.dispose();
});

test("regressão para antes do início preserva o parcial e só permite confirmação v2 após recuperar o relógio", async () => {
  const s = setup();
  const startedAt = s.clock();
  await s.model.start(10);
  const sessionId = s.model.getSnapshot().session?.sessionId;
  for (let i = 0; i < 19; i++) { s.advance(30_000); s.model.tick(); }
  const recoveryAt = s.clock();
  s.advance(-1_170_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.clockRecoveryAt, recoveryAt);
  await s.model.act({ type: "resume" });
  s.advance(30_000);
  s.model.tick();
  s.model.act({ type: "confirm", blockId: 1 });
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().session?.activeMs, 570_000);
  assert.equal(s.model.getSnapshot().session?.partialMs, 570_000);
  assert.deepEqual(s.model.getSnapshot().session?.blocks, []);
  assert.equal(s.model.getSnapshot().pending, 0);

  s.advance(recoveryAt - s.clock() - 1);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  s.advance(1);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.clockRecoveryAt, undefined);
  assert.equal(s.model.getSnapshot().session?.activeMs, 570_000);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "active");
  s.advance(30_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "confirming");
  s.advance(60_000);
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  const [saved] = readActivities(s.storage).evidence;
  assert.ok(s.storage.getItem(ACTIVITY_STORAGE_V2_KEY));
  assert.equal(saved.sessionId, sessionId);
  assert.equal(saved.block.startedAt, startedAt);
  assert.equal(saved.block.completedAt, recoveryAt + 30_000);
  assert.equal(saved.block.confirmedAt, saved.block.deadline);
  assert.equal(s.model.getSnapshot().session?.activeMs, 600_000);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  await s.model.dispose();
});

test("cancelamento síncrono na notificação de aquisição não solicita o lock", async () => {
  const s = setup();
  let ending: Promise<void> | undefined;
  const unsubscribe = s.model.subscribe(() => {
    if (s.model.getSnapshot().acquiring) ending = s.model.end();
  });
  await s.model.start();
  assert.ok(ending);
  await ending;
  unsubscribe();
  assert.deepEqual(s.locks.requests, []);
  assert.equal(s.model.getSnapshot().session, null);
  assert.equal(s.locks.held.size, 0);
  const other = createFocusController({ storage: s.storage, clock: s.clock,
    control: createFocusControl(s.locks), coordinator: s.locks });
  await other.start();
  assert.equal(other.getSnapshot().session?.status, "active");
  await Promise.all([s.model.dispose(), other.dispose()]);
});

test("início padrão concilia seleção desbloqueada antiga com a duração v1", async () => {
  const s = setup();
  await appendActivities(s.storage, [confirmedSession(s.clock() - 600_000)], s.locks);
  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, JSON.stringify({ version: 1,
    goals: { [TEST_DATE]: { blockMinutes: 10, lockedAt: null } } }));
  const previous = s.storage.getItem(ACTIVITY_STORAGE_KEY);
  await s.model.start();
  assert.equal(s.model.getSnapshot().session?.status, "active");
  assert.equal(s.model.getSnapshot().session?.blockMinutes ?? 5, 5);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  const officiallyLocked = readDailyGoal(s.storage, TEST_DATE);
  assert.ok(officiallyLocked.ok && officiallyLocked.goal.locked && officiallyLocked.goal.blockMinutes === 5);
  assert.equal(s.storage.getItem(ACTIVITY_STORAGE_KEY), previous);
  await s.model.dispose();
});

test("confirmação v2 sobrevive ao recuo do relógio e é salva dentro do prazo original", async () => {
  const s = setup("2026-11-04T12:00:00Z");
  let monotonic = 0;
  const model = createFocusController({ storage: s.storage, clock: s.clock,
    monotonicClock: () => monotonic, coordinator: s.locks, control: s.control });
  await model.start(10);
  for (let i = 0; i < 20; i++) {
    s.advance(30_000);
    monotonic += 30_000;
    model.tick();
  }
  const completed = model.getSnapshot().session?.blocks[0];
  assert.ok(completed);
  assert.equal(model.getSnapshot().session?.status, "confirming");
  assert.equal(completed.deadline, completed.completedAt + 60_000);
  s.advance(-1_000);
  monotonic += 500;
  model.tick();
  model.act({ type: "confirm", blockId: 1 });
  assert.equal(model.getSnapshot().session?.status, "confirming");
  assert.equal(model.getSnapshot().session?.clockRecoveryAt, completed.completedAt);
  assert.deepEqual(model.getSnapshot().session?.blocks[0], completed);
  assert.equal(readActivities(s.storage).evidence.length, 0);
  s.advance(2_000);
  monotonic += 500;
  model.act({ type: "confirm", blockId: 42 });
  assert.equal(model.getSnapshot().session?.status, "confirming");
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  const evidence = readActivities(s.storage).evidence;
  assert.equal(evidence.length, 1);
  assert.deepEqual(evidence[0].block, { ...completed, confirmedAt: completed.completedAt + 1_000 });
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.storage.activityWrites, 1);
  await model.dispose();
});

test("recuos repetidos através da meia-noite preservam o parcial, o início e a identidade v2", async () => {
  const s = setup("2026-11-05T03:00:00Z");
  const start = s.clock();
  await s.model.start(10);
  const sessionId = s.model.getSnapshot().session?.sessionId;
  s.advance(30_000);
  s.model.tick();
  for (const delta of [-31_000, 15_000, -20_000, 32_000]) {
    s.advance(delta);
    s.model.tick();
    await s.model.act({ type: "resume" });
    const state = s.model.getSnapshot().session;
    assert.equal(state?.status, "paused");
    assert.equal(state?.date, "2026-11-05");
    assert.equal(state?.clockRecoveryAt, start + 30_000);
    assert.equal(state?.activeMs, 30_000);
    assert.equal(state?.partialMs, 30_000);
    assert.equal(state?.studyStartedAt, start);
    assert.equal(state?.sessionId, sessionId);
  }
  s.advance(start + 30_000 - s.clock());
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "active");
  for (let i = 0; i < 19; i++) { s.advance(30_000); s.model.tick(); }
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  const [saved] = readActivities(s.storage).evidence;
  assert.equal(saved.sessionId, sessionId);
  assert.ok(saved.block.blockId);
  assert.equal(saved.block.date, "2026-11-05");
  assert.equal(saved.block.startedAt, start);
  assert.equal(saved.block.completedAt, start + 600_000);
  assert.equal(s.model.getSnapshot().session?.activeMs, 600_000);
  await s.model.dispose();
});

test("seletor oferece as durações oficiais e calcula a meta de dois blocos", () => {
  assert.deepEqual(BLOCK_MINUTES, [5, 10, 15, 20, 25, 30, 40, 45, 50, 60]);
  assert.deepEqual(BLOCK_MINUTES.map(dailyGoalTotalMinutes), [10, 20, 30, 40, 50, 60, 80, 90, 100, 120]);
  const s = setup();
  assert.deepEqual(readGoalSelection(s.storage, s.clock()), { source: "default",
    goal: { date: TEST_DATE, blockMinutes: 5, locked: false, lockedAt: null } });
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
});

test("seletor relê a duração salva, o cronômetro a bloqueia e recarregar preserva o bloqueio", async () => {
  const s = setup();
  const options = { clock: s.clock, coordinator: s.locks };
  assert.equal(await saveGoalSelection(s.storage, TEST_DATE, 15, options), "");
  assert.equal(await saveGoalSelection(s.storage, TEST_DATE, 25, options), "");
  assert.deepEqual(readGoalSelection(s.storage, s.clock()), { source: "stored",
    goal: { date: TEST_DATE, blockMinutes: 25, locked: false, lockedAt: null } });
  await s.model.start();
  assert.equal(s.model.getSnapshot().session?.blockMinutes, 25);
  assert.equal(readGoalSelection(s.storage, s.clock()).goal?.locked, true);
  const raw = s.storage.getItem(DAILY_GOAL_STORAGE_KEY);
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 10, options), /bloqueada/);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), raw);

  await s.model.dispose();
  const reloaded = createFocusController({ storage: s.storage, clock: s.clock,
    control: createFocusControl(s.locks), coordinator: s.locks });
  reloaded.refresh();
  assert.equal(readGoalSelection(s.storage, reloaded.getSnapshot().now).goal?.locked, true);
  await reloaded.start();
  assert.equal(reloaded.getSnapshot().session?.blockMinutes, 25);
  await reloaded.dispose();
});

test("seletor preserva dados diante de falhas de gravação, leitura ou histórico inválido", async () => {
  const s = setup();
  const options = { clock: s.clock, coordinator: s.locks };
  assert.equal(await saveGoalSelection(s.storage, TEST_DATE, 10, options), "");
  s.storage.fail = true;
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 20, options), /Não foi possível salvar/);
  assert.equal(readGoalSelection(s.storage, s.clock()).goal?.blockMinutes, 10);
  s.storage.fail = false;
  s.storage.failRead = true;
  assert.equal(readGoalSelection(s.storage, s.clock()).goal, null);
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 20, options), /Não foi possível salvar/);
  await s.model.start();
  assert.equal(s.model.getSnapshot().session, null);
  s.storage.failRead = false;
  s.storage.data = "{corrompido";
  assert.equal(readGoalSelection(s.storage, s.clock()).goal, null);
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 20, options), /Não foi possível salvar/);
  assert.equal(s.storage.data, "{corrompido");
  await s.model.dispose();
});

test("seletor acompanha eventos de outra aba e atualiza na virada de São Paulo", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  const observing = createFocusController({ storage: s.storage, clock: s.clock });
  let selection = readGoalSelection(s.storage, s.clock());
  const unsubscribe = observing.subscribe(() => {
    selection = readGoalSelection(s.storage, observing.getSnapshot().now);
  });
  let history!: () => void;
  let tick!: () => void;
  const disconnect = connectFocusRuntime(observing, {
    visible: () => true,
    everySecond(callback) { tick = callback; return () => {}; },
    onVisibility() { return () => {}; },
    onHistory(callback) { history = callback; return () => {}; },
  });
  const options = { clock: s.clock, coordinator: s.locks };
  assert.equal(await saveGoalSelection(s.storage, TEST_DATE, 20, options), "");
  history();
  assert.equal(selection.goal?.blockMinutes, 20);
  await s.model.start();
  history();
  assert.equal(selection.goal?.locked, true);
  s.advance(1_000);
  tick();
  assert.deepEqual(selection, { source: "default",
    goal: { date: "2026-11-05", blockMinutes: 5, locked: false, lockedAt: null } });
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 15, options), /data mudou/);
  const previous = readDailyGoal(s.storage, TEST_DATE);
  assert.ok(previous.ok);
  assert.equal(previous.goal.blockMinutes, 20);
  unsubscribe();
  disconnect();
  await s.model.dispose();
});

test("seletor verifica novamente a data após aguardar a gravação", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  const gate = deferred();
  s.locks.gate = gate.promise;
  const selecting = saveGoalSelection(s.storage, TEST_DATE, 40, { clock: s.clock, coordinator: s.locks });
  await s.locks.entered.promise;
  s.advance(1_000);
  gate.resolve();
  assert.match(await selecting, /data mudou/);
  assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), null);
  await s.model.dispose();
});

test("seletor respeita evidência v1 e apresenta a incompatibilidade sem sobrescrever registros", async () => {
  const s = setup();
  const options = { clock: s.clock, coordinator: s.locks };
  let now = s.clock();
  let session = createFocusSession(() => now);
  session = transitionFocusSession(session, { type: "start" }, () => now);
  for (let i = 0; i < 10; i++) {
    now += 30_000;
    session = transitionFocusSession(session, { type: "tick" }, () => now);
  }
  session = transitionFocusSession(session, { type: "confirm", blockId: 1 }, () => now);
  assert.ok((await appendActivities(s.storage, [session], s.locks)).ok);
  const raw = s.storage.data;
  assert.match(await saveGoalSelection(s.storage, TEST_DATE, 30, options), /incompatível/);
  assert.equal(s.storage.data, raw);
  assert.equal(readGoalSelection(s.storage, s.clock()).goal?.blockMinutes, 5);
  await s.model.dispose();
});

test("meta personalizada conta um e dois blocos apenas após persistência", async () => {
  const s = setup();
  assert.equal(await saveGoalSelection(s.storage, TEST_DATE, 10, { clock: s.clock, coordinator: s.locks }), "");
  await s.model.start();
  s.block(10);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.fail = true;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.fail = false;
  await s.model.save();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  await s.model.act({ type: "resume" });
  s.block(10);
  s.model.act({ type: "confirm", blockId: 2 });
  await s.model.save();
  assert.deepEqual(s.model.getSnapshot().daily, { date: TEST_DATE, confirmedBlocks: 2,
    confirmedSeconds: 1200, validated: true });
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 2);
  await s.model.dispose();
});

const queueKey = PENDING_CONFIRMATIONS_STORAGE_KEY;
function queued(storage: ActivityStorage) {
  const result = readPendingConfirmations(storage);
  assert.ok(result.ok);
  return result.envelope.confirmations;
}

for (const minutes of [5, 10] as const) {
  test(`fila precede o histórico v${minutes === 5 ? 1 : 2} e preserva a meta oficial original`, async () => {
    const s = setup();
    await s.model.start(minutes);
    const origin = s.clock();
    const goal = readDailyGoal(s.storage, TEST_DATE);
    assert.ok(goal.ok && goal.goal.locked);
    s.block(minutes);
    const session = s.model.getSnapshot().session!;
    const [block] = session.blocks;
    const keys: string[] = [];
    const historyKey = minutes === 5 ? ACTIVITY_STORAGE_KEY : ACTIVITY_STORAGE_V2_KEY;
    s.storage.beforeWrite = key => {
      keys.push(key);
      assert.ok(s.locks.held.has(ACTIVITY_LOCK_NAME));
      assert.ok(s.locks.held.has(FOCUS_LOCK_NAME));
      if (key === historyKey) {
        assert.deepEqual(queued(s.storage), [{
          evidenceVersion: minutes === 5 ? 1 : 2, sessionId: session.sessionId, timeZone: session.timeZone,
          block: { ...block, startedAt: origin, blockMinutes: minutes, confirmedAt: block.deadline },
          goal: { date: TEST_DATE, blockMinutes: minutes, lockedAt: goal.goal.lockedAt },
        }]);
        assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
      }
    };
    s.advance(60_000);
    s.model.act({ type: "confirm", blockId: 1 });
    await s.model.save();
    assert.deepEqual(keys, [queueKey, historyKey, queueKey]);
    assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
    const [official] = readActivities(s.storage).evidence;
    assert.equal(official.block.startedAt, minutes === 5 ? undefined : origin);
    assert.equal(official.block.confirmedAt, block.deadline);
    assert.deepEqual(queued(s.storage), []);
    await s.model.dispose();
  });
}

for (const situation of ["incompleto", "concluído sem confirmação", "expirado", "relógio civil em regressão", "relógio monotônico expirado"] as const) {
  test(`fila permanece vazia com bloco ${situation}`, async () => {
    const s = setup();
    let monotonic = 0;
    const model = createFocusController({ storage: s.storage, coordinator: s.locks, control: s.control,
      clock: s.clock, monotonicClock: () => monotonic });
    await model.start();
    const ticks = situation === "incompleto" ? 9 : 10;
    for (let i = 0; i < ticks; i++) {
      s.advance(30_000);
      monotonic += 30_000;
      model.tick();
    }
    if (situation === "expirado") s.advance(60_001);
    if (situation === "relógio civil em regressão") s.advance(-1);
    if (situation === "relógio monotônico expirado") monotonic += 60_001;
    if (situation !== "concluído sem confirmação") model.act({ type: "confirm", blockId: 1 });
    await model.save();
    assert.equal(model.getSnapshot().pending, 0);
    assert.equal(s.storage.getItem(queueKey), null);
    assert.equal(s.storage.activityWrites, 0);
    await model.dispose();
  });
}

test("confirmação aceita no mesmo passo que conclui o bloco também entra na fila", async () => {
  const s = setup();
  await s.model.start();
  for (let i = 0; i < 9; i++) {
    s.advance(30_000);
    s.model.tick();
  }
  assert.deepEqual(s.model.getSnapshot().session?.blocks, []);
  s.storage.beforeWrite = key => {
    if (key === ACTIVITY_STORAGE_KEY) assert.equal(queued(s.storage).length, 1);
  };
  s.advance(30_000);
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  await s.model.dispose();
});

test("confirmação aceita após recuperar o relógio civil mantém os instantes da fila", async () => {
  const s = setup();
  let monotonic = 0;
  const model = createFocusController({ storage: s.storage, coordinator: s.locks, control: s.control,
    clock: s.clock, monotonicClock: () => monotonic });
  await model.start();
  for (let i = 0; i < 10; i++) {
    s.advance(30_000);
    monotonic += 30_000;
    model.tick();
  }
  const completedAt = s.clock();
  s.advance(-500);
  monotonic += 1_000;
  model.act({ type: "confirm", blockId: 1 });
  assert.equal(s.storage.getItem(queueKey), null);
  s.advance(500);
  monotonic += 59_000;
  s.storage.beforeWrite = key => { if (key === ACTIVITY_STORAGE_KEY) throw new Error("quota"); };
  model.act({ type: "confirm", blockId: 1 });
  await model.save();
  const [entry] = queued(s.storage);
  assert.equal(entry.block.completedAt, completedAt);
  assert.equal(entry.block.confirmedAt, completedAt);
  assert.equal(entry.block.deadline, completedAt + 60_000);
  await model.dispose();
});

test("falha de escrita da fila usa o histórico sob lock e comprova o fallback", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.beforeWrite = key => {
    assert.ok(s.locks.held.has(ACTIVITY_LOCK_NAME));
    if (key === queueKey) throw new Error("quota da fila");
    assert.equal(s.storage.getItem(queueKey), null);
  };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().storageError, "");
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.storage.activityWrites, 1);
  await s.model.dispose();
});

test("fila salva e histórico indisponível mantêm a pendência ao encerrar, sem crédito", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.beforeWrite = key => { if (key === ACTIVITY_STORAGE_KEY) throw new Error("quota"); };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.end();
  assert.equal(s.model.getSnapshot().session?.status, "ended");
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.equal(queued(s.storage).length, 1);
  assert.equal(s.locks.held.size, 0);
  assert.match(s.model.getSnapshot().storageError, /history: write-failed/);
  await s.model.dispose();
  assert.equal(queued(s.storage).length, 1);
});

test("falha de limpeza concede só o crédito comprovado e retry remove a fila sem outro append", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.beforeWrite = (key, value) => {
    if (key === queueKey && JSON.parse(value).confirmations.length === 0) throw new Error("limpeza");
  };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(queued(s.storage).length, 1);
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.match(s.model.getSnapshot().storageError, /limpeza da fila pendente/);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  s.storage.beforeWrite = undefined;
  await s.model.save();
  await s.model.save();
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().storageError, "");
  assert.equal(s.storage.activityWrites, 1);
  await s.model.dispose();
});

for (const outcome of ["grava e lança", "omite a gravação"] as const) {
  test(`resultado incerto do histórico é relido quando o armazenamento ${outcome}`, async () => {
    const s = setup();
    await s.model.start();
    s.block();
    if (outcome === "grava e lança") {
      s.storage.afterWrite = key => { if (key === ACTIVITY_STORAGE_KEY) throw new Error("resposta incerta"); };
    } else {
      s.storage.beforeWrite = key => { if (key === ACTIVITY_STORAGE_KEY) return "ignore"; };
    }
    s.model.act({ type: "confirm", blockId: 1 });
    await s.model.save();
    const proven = outcome === "grava e lança";
    assert.equal(queued(s.storage).length, proven ? 0 : 1);
    assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, proven ? 1 : 0);
    if (!proven) assert.match(s.model.getSnapshot().storageError, /unconfirmed-write/);
    s.storage.beforeWrite = undefined;
    s.storage.afterWrite = undefined;
    await s.model.save();
    assert.equal(s.storage.activityWrites, 1);
    assert.deepEqual(queued(s.storage), []);
    await s.model.dispose();
  });
}

for (const [raw, error] of [["{", "invalid-json"], ['{"version":99}', "unsupported-version"]] as const) {
  test(`fila ${error} preserva o bruto e mantém a confirmação em memória`, async () => {
    const s = setup();
    await s.model.start();
    s.block();
    s.storage.setItem(queueKey, raw);
    s.model.act({ type: "confirm", blockId: 1 });
    await s.model.save();
    assert.equal(s.storage.getItem(queueKey), raw);
    assert.equal(s.model.getSnapshot().pending, 1);
    assert.match(s.model.getSnapshot().storageError, new RegExp(error));
    assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
    s.storage.setItem(queueKey, '{"version":1,"confirmations":[]}');
    await s.model.save();
    assert.equal(s.model.getSnapshot().pending, 0);
    assert.equal(s.storage.activityWrites, 1);
    await s.model.dispose();
  });
}

test("indisponibilidade temporária da leitura permite salvar na mesma instância", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.failRead = true;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(s.model.getSnapshot().daily, null);
  s.storage.failRead = false;
  assert.equal(s.storage.getItem(queueKey), null);
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.storage.activityWrites, 1);
  await s.model.dispose();
});

test("save reentrante compartilha o job e uma próxima confirmação é protegida durante a escrita", async () => {
  const s = setup();
  const entered = deferred();
  const gate = deferred();
  let calls = 0;
  const model = createFocusController({ storage: s.storage, coordinator: s.locks, control: s.control,
    clock: s.clock, persist: async sessions => {
      if (++calls === 1) {
        entered.resolve();
        await gate.promise;
      }
      return appendActivities(s.storage, sessions, s.locks);
    } });
  await model.start();
  let reentrant: Promise<void> | undefined;
  model.subscribe(() => {
    if (model.getSnapshot().saving) reentrant = model.save();
  });
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  const saving = model.save();
  assert.equal(reentrant, saving);
  await entered.promise;
  const secondStaged = deferred();
  s.storage.afterWrite = key => {
    if (key === queueKey && queued(s.storage).length === 2) secondStaged.resolve();
  };
  await model.act({ type: "resume" });
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 2 });
  await secondStaged.promise;
  assert.equal(reentrant, saving);
  assert.deepEqual(queued(s.storage).map(entry => entry.block.id), [1, 2]);
  assert.equal(s.storage.activityWrites, 0);
  gate.resolve();
  await saving;
  assert.equal(calls, 2);
  assert.equal(s.storage.activityWrites, 2);
  assert.deepEqual(queued(s.storage), []);
  await model.dispose();
});

test("dispose permite concluir a escrita solicitada e deixa a próxima confirmação na fila", async () => {
  const s = setup();
  const entered = deferred();
  const gate = deferred();
  let calls = 0;
  const model = createFocusController({ storage: s.storage, coordinator: s.locks, control: s.control,
    clock: s.clock, persist: async sessions => {
      calls++;
      entered.resolve();
      await gate.promise;
      return appendActivities(s.storage, sessions, s.locks);
    } });
  let notifications = 0;
  model.subscribe(() => notifications++);
  await model.start();
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  const saving = model.save();
  await entered.promise;
  await model.act({ type: "resume" });
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  const staged = deferred();
  s.storage.afterWrite = key => {
    if (key === queueKey && queued(s.storage).length === 2) staged.resolve();
  };
  model.act({ type: "confirm", blockId: 2 });
  await staged.promise;
  const before = notifications;
  await model.dispose();
  assert.equal(s.locks.held.size, 0);
  gate.resolve();
  await saving;
  await model.save();
  await model.recoverPending();
  assert.equal(calls, 1);
  assert.equal(notifications, before);
  assert.deepEqual(queued(s.storage).map(entry => entry.block.id), [2]);
  assert.equal(s.storage.activityWrites, 1);
});

for (const nextDay of [false, true]) {
  test(`recuperação explícita em nova instância sem adquirir sessão ${nextDay ? "após a virada" : "na mesma data"}`, async () => {
    const s = setup("2026-11-05T02:45:00Z");
    await s.model.start(10);
    s.block(10);
    s.storage.beforeWrite = key => { if (key === ACTIVITY_STORAGE_V2_KEY) throw new Error("quota"); };
    s.model.act({ type: "confirm", blockId: 1 });
    await s.model.save();
    const [entry] = queued(s.storage);
    const previousGoal = s.storage.getItem(DAILY_GOAL_STORAGE_KEY);
    await s.model.dispose();
    if (nextDay) s.advance(300_000);
    s.storage.beforeWrite = undefined;
    const requestCount = s.locks.requests.length;
    const model = createFocusController({ storage: s.storage, clock: s.clock,
      control: createFocusControl(s.locks), coordinator: s.locks });
    model.refresh();
    assert.equal(s.storage.activityWrites, 0);
    const recovery = model.recoverPending();
    assert.equal(model.recoverPending(), recovery);
    await recovery;
    assert.deepEqual(s.locks.requests.slice(requestCount), [ACTIVITY_LOCK_NAME]);
    assert.equal(model.getSnapshot().session, null);
    assert.equal(model.getSnapshot().daily?.confirmedBlocks, nextDay ? 0 : 1);
    assert.deepEqual(queued(s.storage), []);
    const [official] = readActivities(s.storage).evidence;
    assert.equal(official.sessionId, entry.sessionId);
    assert.deepEqual(official.block, entry.block);
    assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), previousGoal);
    assert.equal(s.storage.activityWrites, 1);
    await model.dispose();
  });
}

test("o fallback exige lockedAt original, mesmo com duração oficial idêntica", async () => {
  const s = setup();
  await s.model.start(10);
  const original = s.storage.getItem(DAILY_GOAL_STORAGE_KEY)!;
  const replacement = JSON.parse(original);
  replacement.goals[TEST_DATE].lockedAt += 1;
  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, JSON.stringify(replacement));
  s.block(10);
  s.storage.beforeWrite = key => { if (key === queueKey) throw new Error("quota"); };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.match(s.model.getSnapshot().storageError, /goal-mismatch.*Proteção local não comprovada/);
  assert.equal(s.storage.activityWrites, 0);
  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, original);
  s.storage.beforeWrite = undefined;
  await s.model.save();
  assert.equal(s.storage.activityWrites, 1);
  assert.equal(s.model.getSnapshot().pending, 0);
  await s.model.dispose();
});

test("conflito de identidade com o histórico mantém a fila e o histórico original", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  const session = s.model.getSnapshot().session!;
  const [block] = session.blocks;
  assert.ok((await appendActivities(s.storage, [{
    ...session, blocks: [{ ...block, confirmedAt: block.completedAt + 1 }],
  }], s.locks)).ok);
  const history = s.storage.data;
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.match(s.model.getSnapshot().storageError, /history: conflict/);
  assert.equal(s.model.getSnapshot().pending, 1);
  assert.equal(queued(s.storage)[0].block.blockId, block.blockId);
  assert.equal(s.storage.data, history);
  assert.equal(s.storage.activityWrites, 1);
  await s.model.dispose();
});

test("fila e fallback em memória coexistem e cada confirmação mantém sua identidade no retry", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.beforeWrite = (key, value) => {
    if (key === ACTIVITY_STORAGE_KEY || (key === queueKey && JSON.parse(value).confirmations.length === 2)) {
      throw new Error("quota seletiva");
    }
  };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  await s.model.act({ type: "resume" });
  s.block();
  s.model.act({ type: "confirm", blockId: 2 });
  await s.model.save();
  const ids = s.model.getSnapshot().session!.blocks.map(block => block.blockId);
  assert.deepEqual(queued(s.storage).map(entry => entry.block.blockId), [ids[0]]);
  assert.equal(s.model.getSnapshot().pending, 2);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.beforeWrite = undefined;
  await s.model.save();
  await s.model.save();
  assert.deepEqual(readActivities(s.storage).evidence.map(entry => entry.block.blockId), ids);
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 2);
  await s.model.dispose();
});

test("duas instâncias leem a mesma pendência e o lock oficial produz um único crédito", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  s.storage.beforeWrite = key => { if (key === ACTIVITY_STORAGE_KEY) throw new Error("quota"); };
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  await s.model.dispose();
  s.storage.beforeWrite = undefined;

  const bothRequested = deferred();
  const release = deferred();
  let requests = 0;
  let tail = release.promise;
  const coordinator = {
    request<T>(name: string, options: { mode: "exclusive" }, operation: () => T) {
      assert.equal(name, ACTIVITY_LOCK_NAME);
      const job = tail.then(() => s.locks.request(name, options, operation));
      tail = job.then(() => {}, () => {});
      if (++requests === 2) bothRequested.resolve();
      return job;
    },
  };
  const options = { storage: s.storage, clock: s.clock, coordinator };
  const first = createFocusController(options);
  const second = createFocusController(options);
  const saving = [first.recoverPending(), second.recoverPending()];
  await bothRequested.promise;
  assert.equal(queued(s.storage).length, 1);
  assert.equal(s.storage.activityWrites, 0);
  release.resolve();
  await Promise.all(saving);
  assert.equal(requests, 2);
  assert.equal(s.storage.activityWrites, 1);
  assert.deepEqual(queued(s.storage), []);
  for (const model of [first, second]) {
    assert.equal(model.getSnapshot().session, null);
    assert.equal(model.getSnapshot().storageError, "");
    assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
    await model.dispose();
  }
  assert.equal(s.locks.held.size, 0);
});

function mountStudy(model: ReturnType<typeof createFocusController>) {
  let storageChanged: (() => void) | undefined;
  const disconnect = connectFocusRuntime(model, {
    visible: () => true,
    everySecond: () => () => {},
    onVisibility: () => () => {},
    onHistory(callback) {
      storageChanged = callback;
      return () => { storageChanged = undefined; };
    },
  });
  return { disconnect, externalStorageChanged: () => storageChanged?.() };
}

async function leavePending(s: ReturnType<typeof setup>, minutes: 5 | 10, count = 1) {
  await s.model.start(minutes);
  s.storage.beforeWrite = key => {
    if (key === ACTIVITY_STORAGE_KEY || key === ACTIVITY_STORAGE_V2_KEY) throw new Error("quota");
  };
  for (let id = 1; id <= count; id++) {
    s.block(minutes);
    s.model.act({ type: "confirm", blockId: id });
    await s.model.save();
    if (id < count) await s.model.act({ type: "resume" });
  }
  const entries = queued(s.storage);
  assert.equal(entries.length, count);
  await s.model.dispose();
  s.storage.beforeWrite = undefined;
  return entries;
}

test("montagem sem pendências apenas lê o estado e preserva a seleção desbloqueada", async () => {
  const s = setup();
  const date = readGoalSelection(s.storage, s.clock()).goal!.date;
  await saveGoalSelection(s.storage, date, 15, { clock: s.clock, coordinator: s.locks });
  const { length: requests } = s.locks.requests;
  const page = mountStudy(s.model);
  assert.equal(s.model.getSnapshot().saving, false);
  assert.deepEqual(s.model.getSnapshot().confirmations, []);
  assert.equal(s.model.getSnapshot().queueIssue, null);
  assert.equal(s.model.getSnapshot().session, null);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.equal(s.locks.requests.length, requests);
  assert.equal(s.storage.activityWrites, 0);
  assert.equal(readGoalSelection(s.storage, s.clock()).goal?.blockMinutes, 15);
  assert.equal(readGoalSelection(s.storage, s.clock()).goal?.locked, false);
  page.disconnect();
});

for (const { minutes, nextDay, count } of [
  { minutes: 5, nextDay: false, count: 1 },
  { minutes: 10, nextDay: true, count: 1 },
  { minutes: 10, nextDay: false, count: 2 },
] as const) {
  test(`montagem após recarregar recupera ${count} evidência(s) de ${minutes} min ${nextDay ? "do dia anterior" : "do dia atual"}`, async () => {
    const s = setup("2026-11-05T02:35:00Z");
    const entries = await leavePending(s, minutes, count);
    if (nextDay) s.advance(900_000);
    const originalGoal = s.storage.getItem(DAILY_GOAL_STORAGE_KEY);
    const requests = s.locks.requests.length;
    const model = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
    const page = mountStudy(model);
    assert.equal(model.getSnapshot().saving, true);
    assert.equal(model.getSnapshot().daily?.confirmedBlocks, 0);
    assert.deepEqual(model.getSnapshot().confirmations.map(e => e.state), entries.map(() => "protected"));
    assert.equal(hasUnsavedFocusProgress(model.getSnapshot()), false);
    await model.recoverPending();
    const official = readActivities(s.storage).evidence;
    assert.deepEqual(official.map(e => e.block.blockId), entries.map(e => e.block.blockId));
    assert.deepEqual(official.map(e => e.block.confirmedAt), entries.map(e => e.block.confirmedAt));
    assert.deepEqual(official.map(e => e.block.date), entries.map(e => e.block.date));
    assert.deepEqual(official.map(e => e.timeZone), entries.map(e => e.timeZone));
    assert.ok(s.storage.getItem(minutes === 5 ? ACTIVITY_STORAGE_KEY : ACTIVITY_STORAGE_V2_KEY));
    assert.deepEqual(s.locks.requests.slice(requests), entries.map(() => ACTIVITY_LOCK_NAME));
    assert.deepEqual(model.getSnapshot().confirmations.map(e => e.state), entries.map(() => "saved"));
    assert.equal(model.getSnapshot().session, null);
    assert.equal(model.getSnapshot().daily?.confirmedBlocks, nextDay ? 0 : count);
    assert.equal(readGoalSelection(s.storage, s.clock()).goal?.locked, !nextDay);
    assert.equal(s.storage.getItem(DAILY_GOAL_STORAGE_KEY), originalGoal);
    assert.deepEqual(queued(s.storage), []);
    page.disconnect();
  });
}

test("falha transitória de uma pendência deixa as outras recuperar e só repete por ação manual", async () => {
  const s = setup();
  const [first, second] = await leavePending(s, 5, 2);
  let writes = 0;
  s.storage.beforeWrite = key => {
    if (key === ACTIVITY_STORAGE_KEY && ++writes === 1) throw new Error("quota temporária");
  };
  const model = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const page = mountStudy(model);
  await model.recoverPending();
  assert.deepEqual(model.getSnapshot().confirmations, [
    { id: first.block.blockId, state: "protected", failure: "history" },
    { id: second.block.blockId, state: "saved" },
  ]);
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.deepEqual(queued(s.storage), [first]);
  page.externalStorageChanged();
  page.externalStorageChanged();
  model.tick();
  assert.equal(model.getSnapshot().saving, false);
  assert.equal(writes, 2);
  await Promise.all([retryFocusConfirmations(model), retryFocusConfirmations(model)]);
  assert.equal(writes, 3);
  assert.deepEqual(queued(s.storage), []);
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 2);
  assert.equal(s.storage.activityWrites, 2);
  page.disconnect();
});

test("histórico gravado continua salvo quando a limpeza falha e a montagem só remove a cópia", async () => {
  const s = setup();
  await leavePending(s, 5);
  s.storage.beforeWrite = (key, value) => {
    if (key === queueKey && JSON.parse(value).confirmations.length === 0) throw new Error("limpeza");
  };
  const first = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const page = mountStudy(first);
  await first.recoverPending();
  assert.equal(first.getSnapshot().confirmations[0].state, "cleanup-pending");
  assert.equal(hasUnsavedFocusProgress(first.getSnapshot()), false);
  assert.equal(first.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(queued(s.storage).length, 1);
  page.disconnect();
  s.storage.beforeWrite = undefined;
  const second = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const reloaded = mountStudy(second);
  assert.equal(second.getSnapshot().confirmations[0].state, "cleanup-pending");
  await second.recoverPending();
  assert.equal(second.getSnapshot().confirmations[0].state, "saved");
  assert.equal(s.storage.activityWrites, 1);
  assert.deepEqual(queued(s.storage), []);
  reloaded.disconnect();
});

for (const [raw, error] of [
  ["{", "invalid-json"],
  ['{"version":2,"confirmations":[]}', "unsupported-version"],
] as const) {
  test(`montagem preserva a fila ilegível (${error})`, () => {
    const s = setup();
    s.storage.setItem(queueKey, raw);
    const page = mountStudy(s.model);
    assert.equal(s.model.getSnapshot().queueIssue, error);
    assert.equal(s.model.getSnapshot().saving, false);
    assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
    assert.equal(s.storage.getItem(queueKey), raw);
    assert.equal(s.locks.requests.length, 0);
    assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), false);
    page.disconnect();
  });
}

test("nova tentativa consegue ler uma fila que estava inacessível na montagem", async () => {
  const s = setup();
  await leavePending(s, 5);
  const model = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  s.storage.failRead = true;
  const page = mountStudy(model);
  assert.equal(model.getSnapshot().queueIssue, "read-failed");
  assert.equal(model.getSnapshot().historyUnavailable, true);
  assert.equal(model.getSnapshot().daily, null);
  s.storage.failRead = false;
  await retryFocusConfirmations(model);
  assert.equal(model.getSnapshot().queueIssue, null);
  assert.equal(model.getSnapshot().confirmations[0].state, "saved");
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 1);
  page.disconnect();
});

test("aviso acompanha a proteção em andamento, a falha em memória e a gravação comprovada", async () => {
  const s = setup();
  const page = mountStudy(s.model);
  await s.model.start();
  assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), false);
  s.advance(1_000);
  s.model.tick();
  assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), true);
  for (let step = 0; step < 10; step++) {
    s.advance(30_000);
    s.model.tick();
  }
  assert.equal(s.model.getSnapshot().session?.status, "confirming");
  const current = s.model.getSnapshot();
  assert.equal(hasUnsavedFocusProgress(current, {
    now: current.now, date: current.session?.date, monotonic: current.session!.confirmationTiming!.deadline + 1,
  }), false);
  const barrier = deferred();
  s.locks.gate = barrier.promise;
  s.storage.fail = true;
  s.model.act({ type: "confirm", blockId: 1 });
  assert.equal(s.model.getSnapshot().confirmations[0].state, "saving");
  assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), true);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  barrier.resolve();
  await s.model.save();
  assert.equal(s.model.getSnapshot().confirmations[0].state, "at-risk");
  assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), true);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.fail = false;
  await retryFocusConfirmations(s.model);
  assert.equal(s.model.getSnapshot().confirmations[0].state, "saved");
  assert.equal(hasUnsavedFocusProgress(s.model.getSnapshot()), false);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  page.disconnect();
  await s.control.dispose();
  assert.equal(s.locks.held.size, 0);
});

test("confirmação só muda para protegida quando a fila comprova a gravação", async () => {
  const s = setup();
  const writingHistory = deferred();
  const allowHistory = deferred();
  const model = createFocusController({ storage: s.storage, clock: s.clock, control: s.control,
    monotonicClock: s.clock, coordinator: s.locks, async persist(sessions) {
      writingHistory.resolve();
      await allowHistory.promise;
      return appendActivities(s.storage, sessions, s.locks);
    } });
  const page = mountStudy(model);
  await model.start();
  for (let step = 0; step < 10; step++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  assert.equal(model.getSnapshot().confirmations[0].state, "saving");
  await writingHistory.promise;
  assert.equal(model.getSnapshot().confirmations[0].state, "protected");
  assert.equal(model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.equal(hasUnsavedFocusProgress(model.getSnapshot()), false);
  allowHistory.resolve();
  await model.save();
  assert.equal(model.getSnapshot().confirmations[0].state, "saved");
  page.disconnect();
  await s.control.dispose();
});

test("aba observadora atualiza fila e histórico sem disputar lock nem adiantar crédito", async () => {
  const s = setup();
  const observer = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const page = mountStudy(observer);
  const [entry] = await leavePending(s, 5);
  let requests = s.locks.requests.length;
  page.externalStorageChanged();
  assert.equal(observer.getSnapshot().confirmations[0].state, "protected");
  assert.equal(observer.getSnapshot().daily?.confirmedBlocks, 0);
  assert.equal(observer.getSnapshot().saving, false);
  assert.equal(s.locks.requests.length, requests);
  const writer = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const writingPage = mountStudy(writer);
  await writer.recoverPending();
  requests = s.locks.requests.length;
  page.externalStorageChanged();
  assert.equal(observer.getSnapshot().confirmations[0].id, entry.block.blockId);
  assert.equal(observer.getSnapshot().confirmations[0].state, "saved");
  assert.equal(observer.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.locks.requests.length, requests);
  assert.equal(hasUnsavedFocusProgress(observer.getSnapshot()), false);
  page.disconnect();
  writingPage.disconnect();
});

test("duas montagens concorrentes e desmontagem em recuperação mantêm um único histórico sem notificar após dispose", async () => {
  const s = setup();
  await leavePending(s, 5, 2);
  const bothRequested = deferred();
  const release = deferred();
  let requests = 0;
  let tail = release.promise;
  const coordinator = {
    request<T>(name: string, options: { mode: "exclusive" }, operation: () => T) {
      assert.equal(name, ACTIVITY_LOCK_NAME);
      const job = tail.then(() => s.locks.request(name, options, operation));
      tail = job.then(() => {}, () => {});
      if (++requests === 2) bothRequested.resolve();
      return job;
    },
  };
  const options = { storage: s.storage, clock: s.clock, coordinator };
  const first = createFocusController(options);
  const second = createFocusController(options);
  let notifications = 0;
  first.subscribe(() => notifications++);
  const firstPage = mountStudy(first);
  const secondPage = mountStudy(second);
  const jobs = [first.recoverPending(), second.recoverPending()];
  await bothRequested.promise;
  assert.equal(s.storage.activityWrites, 0);
  assert.equal(first.getSnapshot().daily?.confirmedBlocks, 0);
  firstPage.disconnect();
  const before = notifications;
  release.resolve();
  await Promise.all(jobs);
  assert.equal(notifications, before);
  assert.equal(requests, 3);
  assert.equal(s.storage.activityWrites, 2);
  assert.equal(second.getSnapshot().daily?.confirmedBlocks, 2);
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.locks.held.size, 0);
  secondPage.disconnect();
});

test("desmontagem imediata cancela a recuperação antes de solicitar qualquer lock", async () => {
  const s = setup();
  await leavePending(s, 5);
  const model = createFocusController({ storage: s.storage, clock: s.clock, coordinator: s.locks });
  const requests = s.locks.requests.length;
  const page = mountStudy(model);
  const work = model.recoverPending();
  page.disconnect();
  await work;
  assert.equal(s.locks.requests.length, requests);
  assert.equal(s.storage.activityWrites, 0);
  assert.equal(queued(s.storage).length, 1);
});

for (const state of ["idle", "active", "paused"] as const) {
  test(`60 ticks de ${state} não leem armazenamento nem recalculam seleção e fila`, async () => {
    const s = setup();
    const mounted = mountStudy(s.model);
    if (state !== "idle") await s.model.start();
    if (state === "paused") s.model.act({ type: "pause" });
    const before = s.model.getSnapshot();
    let notifications = 0;
    const unsubscribe = s.model.subscribe(() => { notifications++; });
    s.storage.reads.clear();
    for (let i = 0; i < 60; i++) {
      s.advance(1_000);
      s.model.tick();
    }
    const after = s.model.getSnapshot();
    assert.deepEqual([...s.storage.reads], []);
    assert.equal(after.now, before.now + 60_000);
    assert.equal(after.selection, before.selection);
    assert.equal(after.confirmations, before.confirmations);
    assert.equal(after.daily, before.daily);
    assert.equal(after.session?.partialMs ?? 0, state === "active" ? 60_000 : 0);
    assert.equal(notifications, state === "active" ? 60 : 0);
    unsubscribe();
    mounted.disconnect();
  });
}

test("o prazo monotônico ainda expira após regressão civil, sem consultar armazenamento", async () => {
  const s = setup();
  await s.model.start();
  s.block();
  assert.equal(s.model.getSnapshot().session?.status, "confirming");
  s.storage.reads.clear();
  s.advance(-120_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "confirming");
  assert.ok(s.model.getSnapshot().session?.clockRecoveryAt);
  for (let i = 0; i < 60; i++) {
    s.advance(1_000);
    s.model.tick();
  }
  assert.equal(s.model.getSnapshot().session?.status, "confirming");
  s.advance(1_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.deepEqual([...s.storage.reads], []);
  assert.equal(s.storage.activityWrites, 0);
  await s.model.dispose();
});

test("virada civil e regressão através da meia-noite reconciliam a data sem alterar a regra de retomada", async () => {
  const s = setup("2026-11-05T02:59:59Z");
  await s.model.start();
  s.storage.reads.clear();
  s.advance(1_000);
  s.model.tick();
  assert.equal(s.model.getSnapshot().selection.goal?.date, "2026-11-05");
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  assert.equal(s.storage.reads.get(ACTIVITY_STORAGE_KEY), 1);
  assert.equal(s.storage.reads.get(PENDING_CONFIRMATIONS_STORAGE_KEY), 1);
  s.storage.reads.clear();
  s.advance(-1_000);
  s.model.tick();
  const { selection, session } = s.model.getSnapshot();
  assert.equal(selection.goal?.date, TEST_DATE);
  assert.equal(session?.date, "2026-11-05");
  assert.equal(session?.clockRecoveryAt, s.clock() + 1_000);
  assert.equal(s.storage.reads.get(DAILY_GOAL_STORAGE_KEY), 1);
  await s.model.act({ type: "resume" });
  assert.equal(s.model.getSnapshot().session?.status, "paused");
  await s.model.dispose();
});

test("crédito do mesmo dia acompanha o instante de confirmação sem reler o histórico", async () => {
  const s = setup();
  await appendActivities(s.storage, [confirmedSession(s.clock() - 299_999)], s.locks);
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.reads.clear();
  s.advance(1);
  s.model.tick();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  s.advance(-1);
  s.model.tick();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 0);
  assert.deepEqual([...s.storage.reads], []);
  await s.model.dispose();
});

test("eventos externos publicam seleção, bloqueio e histórico e reconhecem remoção e clear", async () => {
  const s = setup();
  const mounted = mountStudy(s.model);
  const observer = createFocusController({ storage: s.storage, clock: s.clock });
  const other = mountStudy(observer);
  const options = { clock: s.clock, coordinator: s.locks };
  const dispatch = (key: string | null) => {
    if (isFocusStorageChange(key)) other.externalStorageChanged();
  };
  await selectDailyGoal(s.storage, TEST_DATE, 10, options);
  dispatch("irrelevante");
  assert.equal(observer.getSnapshot().selection.goal?.blockMinutes, 5);
  dispatch(DAILY_GOAL_STORAGE_KEY);
  assert.equal(observer.getSnapshot().selection.goal?.blockMinutes, 10);
  await s.model.start();
  dispatch(DAILY_GOAL_STORAGE_KEY);
  assert.equal(observer.getSnapshot().selection.goal?.locked, true);
  s.block(10);
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(observer.getSnapshot().daily?.confirmedBlocks, 0);
  dispatch(ACTIVITY_STORAGE_V2_KEY);
  assert.equal(observer.getSnapshot().daily?.confirmedBlocks, 1);
  s.storage.removeItem(ACTIVITY_STORAGE_V2_KEY);
  dispatch(ACTIVITY_STORAGE_V2_KEY);
  assert.equal(observer.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.failRead = true;
  dispatch(null);
  assert.equal(observer.getSnapshot().selection.goal, null);
  assert.equal(observer.getSnapshot().historyUnavailable, true);
  s.storage.failRead = false;
  observer.refresh();
  assert.equal(observer.getSnapshot().selection.goal?.locked, true);
  s.storage.clear();
  dispatch(null);
  assert.equal(observer.getSnapshot().selection.goal?.locked, false);
  mounted.disconnect();
  other.disconnect();
});

test("retorno da visibilidade reconcilia dados mesmo sem evento storage", async () => {
  const s = setup();
  let visible = false;
  let tick!: () => void;
  let visibility!: () => void;
  const disconnect = connectFocusRuntime(s.model, {
    visible: () => visible,
    everySecond(callback) { tick = callback; return () => {}; },
    onVisibility(callback) { visibility = callback; return () => {}; },
    onHistory: () => () => {},
  });
  await selectDailyGoal(s.storage, TEST_DATE, 20, { clock: s.clock, coordinator: s.locks });
  s.storage.reads.clear();
  tick();
  assert.deepEqual([...s.storage.reads], []);
  assert.equal(s.model.getSnapshot().selection.goal?.blockMinutes, 5);
  visible = true;
  visibility();
  assert.equal(s.model.getSnapshot().selection.goal?.blockMinutes, 20);
  assert.equal(s.storage.reads.get(ACTIVITY_STORAGE_KEY), 1);
  disconnect();
});

test("gravação tardia da instância descartada atualiza nova montagem na mesma aba", async () => {
  const s = setup();
  const channel = createFocusStorageChannel(s.storage);
  const first = channel.open();
  const second = channel.open();
  const release = deferred();
  const entered = deferred();
  const oldControl = createFocusControl(s.locks);
  const old = createFocusController({ storage: first.storage, clock: s.clock,
    control: oldControl, coordinator: s.locks,
    async persist(sessions) {
      entered.resolve();
      await release.promise;
      return appendActivities(first.storage, sessions, s.locks);
    } });
  const attach = (model: ReturnType<typeof createFocusController>, client: typeof first) =>
    connectFocusRuntime(model, { visible: () => true, everySecond: () => () => {},
      onVisibility: () => () => {}, onHistory: client.subscribe });
  const detach = attach(old, first);
  await old.start();
  for (let i = 0; i < 10; i++) {
    s.advance(30_000);
    old.tick();
  }
  old.act({ type: "confirm", blockId: 1 });
  const save = old.save();
  await entered.promise;
  let afterDetach = 0;
  old.subscribe(() => { afterDetach++; });
  detach();
  assert.equal(old.getSnapshot().session, null);
  assert.equal(old.getSnapshot().daily, null);
  assert.equal(old.getSnapshot().pending, 0);
  assert.deepEqual(old.getSnapshot().confirmations, []);
  await oldControl.dispose();
  assert.equal(s.locks.held.has(FOCUS_LOCK_NAME), false);

  const fresh = createFocusController({ storage: second.storage, clock: s.clock,
    control: createFocusControl(s.locks), coordinator: s.locks });
  // A nova montagem encontra a proteção e tenta recuperar sob o mesmo lock oficial.
  s.storage.beforeWrite = key => {
    if (key === ACTIVITY_STORAGE_KEY) throw new Error("quota transitória");
  };
  const disconnect = attach(fresh, second);
  await fresh.recoverPending();
  assert.equal(fresh.getSnapshot().daily?.confirmedBlocks, 0);
  s.storage.beforeWrite = undefined;
  release.resolve();
  await save;
  assert.equal(afterDetach, 0);
  assert.deepEqual(old.getSnapshot().confirmations, []);
  assert.equal(old.getSnapshot().saving, false);
  assert.equal(fresh.getSnapshot().daily?.confirmedBlocks, 1);
  await retryFocusConfirmations(fresh);
  assert.equal(fresh.getSnapshot().daily?.confirmedBlocks, 1);
  assert.equal(s.storage.activityWrites, 1);
  assert.deepEqual(queued(s.storage), []);
  disconnect();
});

test("snapshot de apresentação anterior à corrupção não autoriza gravação sob lock", async () => {
  const s = setup();
  await s.model.start();
  assert.equal(s.model.getSnapshot().historyUnavailable, false);
  s.storage.data = "{corrompido";
  s.storage.reads.clear();
  s.block();
  assert.deepEqual([...s.storage.reads], []);
  assert.equal(s.model.getSnapshot().session?.status, "confirming");

  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  assert.ok(s.locks.requests.includes(ACTIVITY_LOCK_NAME));
  assert.equal(s.model.getSnapshot().historyUnavailable, true);
  assert.equal(s.model.getSnapshot().daily, null);
  assert.equal(s.storage.activityWrites, 0);
  assert.equal(s.storage.data, "{corrompido");
  assert.equal(queued(s.storage).length, 1);

  s.storage.data = null;
  await retryFocusConfirmations(s.model);
  await retryFocusConfirmations(s.model);
  assert.equal(s.storage.activityWrites, 1);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 1);
  assert.deepEqual(queued(s.storage), []);
  await s.model.dispose();
});

async function saveConfirmedBlocks(s: ReturnType<typeof setup>, count: number) {
  await s.model.start();
  for (let id = 1; id <= count; id++) {
    if (id > 1) await s.model.act({ type: "resume" });
    s.block();
    s.model.act({ type: "confirm", blockId: id });
    await s.model.save();
  }
}

test("retém as últimas 12 confirmações terminais e recupera uma cópia antiga sem duplicar o histórico", async () => {
  const s = setup();
  let oldest: ReturnType<typeof queued>[number] | undefined;
  s.storage.afterWrite = key => {
    if (key === queueKey) oldest ??= queued(s.storage)[0];
  };
  await saveConfirmedBlocks(s, 15);
  const saved = s.model.getSnapshot();
  assert.equal(saved.pending, 0);
  assert.equal(saved.daily?.confirmedBlocks, 15);
  assert.equal(saved.confirmations.length, 12);
  assert.deepEqual(saved.confirmations.map(({ id }) => id), saved.session?.blocks.slice(-12).map(block => block.blockId));
  assert.ok(saved.confirmations.every(({ state }) => state === "saved"));
  assert.ok(oldest);
  const oldestId = oldest.block.blockId;

  // Outra montagem pode voltar a observar uma cópia protegida já gravada.
  s.storage.setItem(queueKey, JSON.stringify({ version: 1, confirmations: [oldest] }));
  s.model.refresh();
  assert.deepEqual(s.model.getSnapshot().confirmations.find(({ id }) => id === oldestId),
    { id: oldestId, state: "cleanup-pending" });
  await retryFocusConfirmations(s.model);
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.storage.activityWrites, 15);
  assert.equal(s.model.getSnapshot().confirmations.length, 12);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 15);
  await s.model.dispose();
});

test("pendências protegidas acima do limite e uma entrada em risco sobrevivem ao encerramento e ao retry", async () => {
  const s = setup();
  s.storage.beforeWrite = (key, value) => {
    if (key === ACTIVITY_STORAGE_KEY || (key === queueKey && JSON.parse(value).confirmations.length === 14)) {
      throw new Error("quota");
    }
  };
  await saveConfirmedBlocks(s, 14);
  await s.model.end();
  const ended = s.model.getSnapshot();
  assert.equal(ended.session?.status, "ended");
  assert.equal(ended.session.blocks.length, 0);
  assert.equal(ended.pending, 14);
  assert.equal(ended.confirmations.filter(({ state }) => state === "protected").length, 13);
  assert.equal(ended.confirmations.filter(({ state }) => state === "at-risk").length, 1);
  assert.equal(queued(s.storage).length, 13);

  s.storage.beforeWrite = undefined;
  await retryFocusConfirmations(s.model);
  await retryFocusConfirmations(s.model);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.model.getSnapshot().confirmations.length, 12);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 14);
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.storage.activityWrites, 14);
  await s.model.dispose();
});

test("limpeza pendente continua visível quando a fila fica ilegível com a retenção cheia", async () => {
  const s = setup();
  await saveConfirmedBlocks(s, 12);
  s.storage.beforeWrite = (key, value) => {
    if (key === queueKey && JSON.parse(value).confirmations.length === 0) throw new Error("limpeza");
  };
  await s.model.act({ type: "resume" });
  s.block();
  s.model.act({ type: "confirm", blockId: 13 });
  await s.model.save();
  const rawQueue = s.storage.getItem(queueKey);
  assert.ok(rawQueue);
  s.storage.beforeWrite = undefined;
  s.storage.setItem(queueKey, "{");
  s.model.refresh();
  assert.equal(s.model.getSnapshot().queueIssue, "invalid-json");
  assert.equal(s.model.getSnapshot().confirmations.filter(({ state }) => state === "saved").length, 12);
  assert.equal(s.model.getSnapshot().confirmations.filter(({ state }) => state === "cleanup-pending").length, 1);
  assert.equal(s.model.getSnapshot().pending, 1);

  s.storage.setItem(queueKey, rawQueue);
  await retryFocusConfirmations(s.model);
  assert.equal(s.model.getSnapshot().confirmations.length, 12);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.equal(s.storage.activityWrites, 13);
  assert.deepEqual(queued(s.storage), []);
  await s.model.dispose();
});

test("confirmação de limpeza pelo escritor permite aplicar o limite mesmo se a releitura de apresentação falhar", async () => {
  const s = setup();
  await saveConfirmedBlocks(s, 12);
  let cleanupReads = 0;
  s.storage.afterWrite = key => {
    if (key === queueKey && queued(s.storage).length === 0) cleanupReads = 2;
  };
  const getItem = s.storage.getItem.bind(s.storage);
  s.storage.getItem = key => {
    if (key === queueKey && cleanupReads > 0 && --cleanupReads === 0) throw new Error("leitura");
    return getItem(key);
  };
  const failedReads: number[] = [];
  s.model.subscribe(() => {
    const { queueIssue, confirmations } = s.model.getSnapshot();
    if (queueIssue === "read-failed") failedReads.push(confirmations.length);
  });
  await s.model.act({ type: "resume" });
  s.block();
  s.model.act({ type: "confirm", blockId: 13 });
  await s.model.save();
  assert.deepEqual(failedReads, [12, 12]);
  assert.equal(s.model.getSnapshot().daily?.confirmedBlocks, 13);
  assert.equal(s.model.getSnapshot().pending, 0);
  assert.deepEqual(queued(s.storage), []);
  await s.model.dispose();
});

test("save com falha após descarte ainda aguarda a proteção já solicitada para outro bloco", async () => {
  const s = setup();
  const entered = deferred();
  const firstWrite = deferred();
  const secondStage = deferred();
  const model = createFocusController({ storage: s.storage, coordinator: s.locks, control: s.control,
    clock: s.clock, async persist() {
      entered.resolve();
      await firstWrite.promise;
      throw new Error("quota");
    } });
  await model.start();
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  model.act({ type: "confirm", blockId: 1 });
  const saving = model.save();
  await entered.promise;
  await model.act({ type: "resume" });
  for (let i = 0; i < 10; i++) { s.advance(30_000); model.tick(); }
  s.locks.gate = secondStage.promise;
  model.act({ type: "confirm", blockId: 2 });
  s.locks.gate = undefined;
  await model.dispose();
  firstWrite.resolve();

  const settledEarly = await Promise.race([
    saving.then(() => true),
    new Promise<boolean>(resolve => setImmediate(() => resolve(false))),
  ]);
  secondStage.resolve();
  await saving;
  assert.equal(settledEarly, false);
  assert.deepEqual(queued(s.storage).map(entry => entry.block.id), [1, 2]);
  assert.equal(s.storage.activityWrites, 0);
});

function projectedCalendarDay(s: ReturnType<typeof setup>) {
  return classifyCalendarDay({ date: TEST_DATE, now: s.clock(), activities: readCalendarActivities(s.storage) });
}

test("histórico vazio é distinto de leitura parcial e as duas telas mostram só o subconjunto deduplicado", async () => {
  const s = setup();
  s.model.refresh();
  const empty = s.model.getSnapshot().historyAvailability;
  const emptyDay = projectedCalendarDay(s);
  await saveConfirmedBlocks(s, 2);
  const valid = s.model.getSnapshot().historyAvailability;
  const raw = JSON.parse(s.storage.data!);
  raw.evidence.push(raw.evidence[0], null);
  const partial = JSON.stringify(raw);
  s.storage.data = partial;
  s.model.refresh();

  const view = s.model.getSnapshot();
  const day = projectedCalendarDay(s);
  assert.equal(day.status, "parcial");
  assert.equal(view.daily?.validated, false);
  assert.equal(day.validated, false);
  assert.equal(view.daily?.confirmedBlocks, 2);
  assert.equal(day.confirmedBlocks, view.daily.confirmedBlocks);
  assert.equal(day.confirmedSeconds, view.daily.confirmedSeconds);
  assert.equal(day.historyAvailability, "partial");
  assert.equal(view.historyAvailability, "partial");
  assert.equal(valid, "valid");
  assert.equal(empty, "empty");
  assert.equal(emptyDay.historyAvailability, "empty");
  assert.equal(emptyDay.status, "andamento");
  assert.equal(view.selection.goal, null);
  assert.equal(day.canPlan, false);
  assert.equal((await changeRestPlan(s.storage, TEST_DATE, "plan", s.clock, s.locks)).error,
    "activities-unavailable");
  s.storage.reads.clear();
  for (let i = 0; i < 60; i++) { s.advance(1_000); s.model.tick(); }
  assert.equal(s.storage.reads.size, 0);
  assert.equal(s.model.getSnapshot().daily, view.daily);
  assert.equal(s.storage.data, partial);
  await s.model.dispose();
});

test("corrupção estrutural e falhas de leitura ficam indisponíveis nas duas telas e preservam os dados", async () => {
  const s = setup();
  await saveConfirmedBlocks(s, 2);
  const history = s.storage.data;
  for (const { raw, readKey } of [
    { raw: "{" },
    { raw: '{"version":1,"evidence":[null]}' },
    { raw: history, readKey: ACTIVITY_STORAGE_V2_KEY },
    { raw: history, readKey: DAILY_GOAL_STORAGE_KEY },
  ]) {
    s.storage.data = raw;
    s.storage.failReadKey = readKey;
    s.model.refresh();
    const view = s.model.getSnapshot();
    const day = projectedCalendarDay(s);
    assert.equal(view.historyAvailability, "unavailable");
    assert.equal(day.historyAvailability, "unavailable");
    assert.equal(view.daily, null);
    assert.equal(day.confirmedBlocks, 0);
    assert.equal(day.status, "indisponivel");
    assert.equal(s.storage.data, raw);
  }
  s.storage.failReadKey = undefined;
  s.model.refresh();
  assert.equal(s.model.getSnapshot().daily?.validated, true);
  assert.equal(projectedCalendarDay(s).status, "estudou");
  assert.equal(s.storage.activityWrites, 2);
  await s.model.dispose();
});

test("meta v2 incompatível bloqueia as duas projeções e a releitura íntegra usa um único snapshot de metas", async () => {
  const s = setup();
  await s.model.start(10);
  s.block(10);
  s.model.act({ type: "confirm", blockId: 1 });
  await s.model.save();
  const original = s.storage.getItem(DAILY_GOAL_STORAGE_KEY);
  assert.ok(original);
  const incompatible = JSON.parse(original);
  incompatible.goals[TEST_DATE].blockMinutes = 25;
  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, JSON.stringify(incompatible));
  s.model.refresh();
  assert.equal(s.model.getSnapshot().historyAvailability, "unavailable");
  assert.equal(s.model.getSnapshot().daily, null);
  assert.equal(projectedCalendarDay(s).historyAvailability, "unavailable");
  assert.equal(projectedCalendarDay(s).confirmedBlocks, 0);
  assert.equal(s.storage.activityWrites, 1);

  s.storage.setItem(DAILY_GOAL_STORAGE_KEY, original);
  s.storage.reads.clear();
  s.model.refresh();
  assert.equal(s.storage.reads.get(DAILY_GOAL_STORAGE_KEY), 1);
  const view = s.model.getSnapshot();
  s.storage.reads.clear();
  const day = projectedCalendarDay(s);
  assert.equal(s.storage.reads.get(DAILY_GOAL_STORAGE_KEY), 1);
  assert.equal(view.historyAvailability, "valid");
  assert.equal(day.historyAvailability, "valid");
  assert.equal(view.daily?.confirmedSeconds, 600);
  assert.equal(day.confirmedSeconds, 600);
  await s.model.dispose();
});

test("leitura parcial preserva a fila e retry volta a validar nas duas telas após restaurar o histórico", async () => {
  const s = setup();
  await saveConfirmedBlocks(s, 2);
  const original = s.storage.data;
  const raw = JSON.parse(original!);
  raw.evidence.push(null);
  const partial = JSON.stringify(raw);
  s.storage.data = partial;
  await s.model.act({ type: "resume" });
  s.block();
  s.model.act({ type: "confirm", blockId: 3 });
  await s.model.save();
  await retryFocusConfirmations(s.model);
  assert.equal(s.model.getSnapshot().confirmations.at(-1)?.state, "protected");
  assert.equal(queued(s.storage).length, 1);
  assert.equal(s.storage.data, partial);
  assert.equal(s.storage.activityWrites, 2);
  assert.equal(projectedCalendarDay(s).validated, false);

  s.storage.data = original;
  await retryFocusConfirmations(s.model);
  await retryFocusConfirmations(s.model);
  const view = s.model.getSnapshot();
  assert.equal(view.daily?.validated, true);
  assert.equal(view.daily.confirmedBlocks, 3);
  assert.equal(projectedCalendarDay(s).confirmedBlocks, 3);
  assert.equal(projectedCalendarDay(s).status, "estudou");
  assert.deepEqual(queued(s.storage), []);
  assert.equal(s.storage.activityWrites, 3);
  await s.model.dispose();
});
