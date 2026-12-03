import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import type { ActivityLockCoordinator, ActivityStorage } from "../estudos/activity-store";
import type { BlockMinutes } from "../estudos/daily-goal";
import type { FocusSession } from "../estudos/focus-session";

// Resolução somente nos novos módulos para testes nativos com Node 24.
const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const hooks = registerHooks({ resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => unknown) {
  if (/\/(calendar-day|rest-store|calendar-source|calendar-projection|dashboard-projection|dashboard-source|daily-goal-store)\.ts$/.test(context.parentURL ?? "") && specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(`${specifier}.ts`, context);
  return next(specifier, context);
} });
const dayPath = "./calendar-day.ts";
const restPath = "./rest-store.ts";
const sourcePath = "./calendar-source.ts";
const projectionPath = "./calendar-projection.ts";
const dashboardPath = "../dashboard/dashboard-projection.ts";
const dashboardSourcePath = "../dashboard/dashboard-source.ts";
const dashboardPresentationPath = "../dashboard/dashboard-presentation.ts";
const activityPath = "../estudos/activity-store.ts";
const motorPath = "../estudos/focus-session.ts";
const streakPath = "../streak/calculate-streak.ts";
const { classifyCalendarDay, indexCalendarStudy, studyDate }: typeof import("./calendar-day") = await import(dayPath);
const { changeRestPlan, readRestPlans, REST_STORAGE_KEY }: typeof import("./rest-store") = await import(restPath);
const { readCalendar, connectCalendarSource, isCalendarStorageChange, createBrowserCalendarEnvironment }: typeof import("./calendar-source") = await import(sourcePath);
const { createCalendarProjection }: typeof import("./calendar-projection") = await import(projectionPath);
const { projectDashboard }: typeof import("../dashboard/dashboard-projection") = await import(dashboardPath);
const { connectDashboardSource }: typeof import("../dashboard/dashboard-source") = await import(dashboardSourcePath);
const { presentDashboard }: typeof import("../dashboard/dashboard-presentation") = await import(dashboardPresentationPath);
const { appendActivities, readActivities, recoverPendingConfirmation, ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, ACTIVITY_LOCK_NAME }: typeof import("../estudos/activity-store") = await import(activityPath);
const { createFocusSession, transitionFocusSession }: typeof import("../estudos/focus-session") = await import(motorPath);
const { calculateStreak }: typeof import("../streak/calculate-streak") = await import(streakPath);
const goalPath = "../estudos/daily-goal-store.ts";
const minutesPath = "../estudos/daily-goal.ts";
const { selectDailyGoal, lockDailyGoal, DAILY_GOAL_STORAGE_KEY }: typeof import("../estudos/daily-goal-store") = await import(goalPath);
const { BLOCK_MINUTES }: typeof import("../estudos/daily-goal") = await import(minutesPath);
const pendingPath = "../estudos/pending-confirmations-store.ts";
const { insertPendingConfirmation }: typeof import("../estudos/pending-confirmations-store") = await import(pendingPath);
hooks.deregister();

const NOW = Date.parse("2026-11-04T15:00:00Z");
class Storage implements ActivityStorage {
  data = new Map<string, string>();
  writes: string[] = [];
  failRead?: string;
  failWrite = false;
  getItem(key: string) { if (this.failRead === key) throw new Error("leitura"); return this.data.get(key) ?? null; }
  setItem(key: string, value: string) { if (this.failWrite) throw new Error("quota"); this.data.set(key, value); this.writes.push(key); }
}
// Fila determinística compartilhada: simula escritores cooperantes, não abas reais.
class Locks implements ActivityLockCoordinator {
  tail: Promise<unknown> = Promise.resolve();
  names: string[] = [];
  request<T>(name: string, options: { mode: "exclusive" }, operation: () => T): Promise<T> {
    assert.equal(options.mode, "exclusive");
    this.names.push(name);
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function session(start = "2026-11-04T12:00:00Z", minutes?: BlockMinutes): FocusSession {
  let now = Date.parse(start);
  let state = createFocusSession(() => now, undefined, undefined, minutes);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  for (let i = 0; i < (minutes ?? 5) * 2; i++) { now += 30_000; state = transitionFocusSession(state, { type: "tick" }, () => now); }
  return transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => now);
}
function classify(storage: Storage, date = "2026-11-04", now = NOW, commitments: string[] = []) {
  const data = readCalendar(storage, now);
  return classifyCalendarDay({ date, now, activities: data.activities, plannedRestDates: data.rest.dates,
    restAvailable: data.rest.ok, committedStudyDates: commitments, legacy: data.legacy.records[date] });
}

test("dois blocos persistidos de sessões diferentes validam automaticamente", async () => {
  const storage = new Storage();
  await appendActivities(storage, [session(), session("2026-11-04T12:10:00Z")], new Locks());
  const result = classify(storage);
  assert.equal(result.status, "estudou");
  assert.equal(result.confirmedBlocks, 2);
  assert.equal(result.confirmedSeconds, 600);
  assert.equal(result.category.symbol, "✓");
  assert.equal(result.canPlan, false);
});

test("um único bloco persistido não valida o dia e mantém andamento", async () => {
  const storage = new Storage();
  await appendActivities(storage, [session()], new Locks());
  assert.equal(classify(storage).status, "andamento");
  assert.equal(classify(storage).confirmedBlocks, 1);
  assert.equal(classify(storage).confirmedSeconds, 300);
});

test("confirmações somente em memória não concedem crédito no calendário", () => {
  const storage = new Storage();
  session(); session();
  assert.equal(classify(storage).confirmedBlocks, 0);
  assert.equal(classify(storage).validated, false);
});

test("duplicatas persistidas não duplicam crédito", async () => {
  const storage = new Storage();
  const source = session();
  await appendActivities(storage, [source, source], new Locks());
  const raw = JSON.parse(storage.data.get(ACTIVITY_STORAGE_KEY)!);
  raw.evidence.push(raw.evidence[0]);
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify(raw));
  assert.equal(classify(storage).confirmedBlocks, 1);
  assert.equal(classify(storage).validated, false);
});

test("evidências expiradas e inválidas não concedem crédito", () => {
  const storage = new Storage();
  const source = session();
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify({ version: 1, evidence: [
    { sessionId: source.sessionId, timeZone: source.timeZone, block: { ...source.blocks[0], confirmedAt: source.blocks[0].deadline + 1 } }, null,
  ] }));
  assert.equal(classify(storage).confirmedBlocks, 0);
  assert.equal(classify(storage).status, "indisponivel");
});

test("dias passados e futuros sem compromissos ficam sem registro", () => {
  const storage = new Storage();
  assert.equal(classify(storage, "2026-11-03").status, "sem-registro");
  assert.equal(classify(storage).status, "andamento");
  assert.equal(classify(storage, "2026-11-05").status, "sem-registro");
});

test("procrastinação exige compromisso explícito e data encerrada", () => {
  const storage = new Storage();
  const commitments = ["2026-11-03", "2026-11-04", "2026-11-05"];
  assert.equal(classify(storage, commitments[0], NOW, commitments).status, "procrastinou");
  assert.equal(classify(storage, commitments[1], NOW, commitments).status, "andamento");
  assert.equal(classify(storage, commitments[2], NOW, commitments).status, "sem-registro");
});

test("planeja e cancela descanso de hoje sem apagar eventos", async () => {
  const storage = new Storage(); const locks = new Locks();
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks)).ok, true);
  assert.equal(classify(storage).status, "descanso");
  assert.equal(classify(storage).canCancel, true);
  assert.equal((await changeRestPlan(storage, "2026-11-04", "cancel", () => NOW + 1, locks)).ok, true);
  assert.equal(classify(storage, "2026-11-04", NOW + 1).status, "andamento");
  const events = JSON.parse(storage.data.get(REST_STORAGE_KEY)!).events;
  assert.deepEqual(events.map((e: { type: string }) => e.type), ["plan", "cancel"]);
  assert.equal(events[0].at, NOW);
});

test("descanso futuro é permitido; repetição não regrava", async () => {
  const storage = new Storage(); const locks = new Locks();
  await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks);
  await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks);
  assert.equal(classify(storage, "2026-11-05").status, "descanso");
  assert.equal(storage.writes.length, 1);
});

test("planejamento e cancelamento retroativos são recusados", async () => {
  const storage = new Storage(); const locks = new Locks();
  await changeRestPlan(storage, "2026-11-03", "plan", () => NOW - 86_400_000, locks);
  const raw = storage.data.get(REST_STORAGE_KEY);
  for (const action of ["plan", "cancel"] as const) {
    assert.equal((await changeRestPlan(storage, "2026-11-03", action, () => NOW, locks)).error, "past-date");
    assert.equal(storage.data.get(REST_STORAGE_KEY), raw);
  }
  assert.equal(classify(storage, "2026-11-03").canCancel, false);
});

test("estudo validado prevalece sobre descanso e impede novo planejamento", async () => {
  const storage = new Storage(); const locks = new Locks();
  await changeRestPlan(storage, "2026-11-04", "plan", () => NOW - 3_600_000, locks);
  await appendActivities(storage, [session(), session()], locks);
  assert.equal(classify(storage).status, "estudou");
  assert.equal(classify(storage).plannedRest, true);
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks)).error, "studied");
  await changeRestPlan(storage, "2026-11-04", "cancel", () => NOW, locks);
  assert.equal(classify(storage).status, "estudou");
  assert.equal(readActivities(storage).evidence.length, 2);
});

test("descanso válido evita procrastinação quando há compromisso futuro integrado", async () => {
  const storage = new Storage(); const locks = new Locks();
  await changeRestPlan(storage, "2026-11-03", "plan", () => NOW - 86_400_000, locks);
  assert.equal(classify(storage, "2026-11-03", NOW, ["2026-11-03"]).status, "descanso");
});

test("registros manuais históricos são exibíveis sem estudo, descanso ou streak automático", () => {
  for (const status of ["estudou", "procrastinou", "descansou"]) {
    const storage = new Storage();
    const raw = JSON.stringify({ "2026-11-03": status, extra: { preserve: true } });
    storage.data.set("juh:calendario:v1", raw);
    const result = classify(storage, "2026-11-03");
    assert.equal(result.legacy, status);
    assert.equal(result.status, "sem-registro");
    assert.equal(result.confirmedBlocks, 0);
    assert.equal(result.plannedRest, false);
    assert.equal(storage.data.get("juh:calendario:v1"), raw);
    assert.deepEqual(calculateStreak({ today: "2026-11-04", validatedStudyDates: [], plannedRestDates: readRestPlans(storage, NOW).dates }), { currentStreak: 0, longestStreak: 0 });
  }
});

test("planejar descanso preserva bruto legado inclusive corrompido e histórico de atividades", async () => {
  for (const raw of ['{"2026-11-03":"estudou","future":{"keep":true}}', "{", '{"version":9,"records":[]}']) {
    const storage = new Storage(); const locks = new Locks();
    storage.data.set("juh:calendario:v1", raw);
    await appendActivities(storage, [session()], locks);
    const activities = storage.data.get(ACTIVITY_STORAGE_KEY);
    await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks);
    assert.equal(storage.data.get("juh:calendario:v1"), raw);
    assert.equal(storage.data.get(ACTIVITY_STORAGE_KEY), activities);
    assert.ok(storage.writes.every(key => key !== "juh:calendario:v1"));
  }
});

test("históricos corrompidos e versões incompatíveis de descanso nunca são sobrescritos", async () => {
  for (const raw of ["{", "[]", '{"version":2,"events":[]}', '{"version":1,"events":[{}]}', '{"version":1,"events":[{"date":"2026-02-30","at":0,"type":"plan"}]}']) {
    const storage = new Storage();
    storage.data.set(REST_STORAGE_KEY, raw);
    const result = await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, new Locks());
    assert.equal(result.ok, false);
    assert.equal(storage.data.get(REST_STORAGE_KEY), raw);
    assert.equal(storage.writes.length, 0);
  }
});

test("falha de leitura de descansos bloqueia escrita sem virar vazio", async () => {
  const storage = new Storage();
  storage.data.set(REST_STORAGE_KEY, "histórico intocado");
  storage.failRead = REST_STORAGE_KEY;
  assert.equal(readRestPlans(storage, NOW).error, "read-failed");
  assert.equal((await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, new Locks())).error, "read-failed");
  assert.equal(storage.data.get(REST_STORAGE_KEY), "histórico intocado");
  assert.equal(storage.writes.length, 0);
});

test("falha na leitura das atividades impede planejar descanso sem apagar evidências", async () => {
  const storage = new Storage();
  storage.failRead = ACTIVITY_STORAGE_KEY;
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, new Locks())).error, "activities-unavailable");
  assert.equal(storage.writes.length, 0);
  assert.equal(classify(storage, "2026-11-03", NOW, ["2026-11-03"]).status, "indisponivel");
});

test("falha de gravação mantém estado persistido e libera operações posteriores", async () => {
  const storage = new Storage(); const locks = new Locks();
  storage.failWrite = true;
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks)).error, "write-failed");
  assert.deepEqual(readRestPlans(storage, NOW).dates, []);
  storage.failWrite = false;
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks)).ok, true);
});

test("dois escritores concorrentes preservam ambos os descansos", async () => {
  const storage = new Storage(); const locks = new Locks();
  const first = changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks);
  const second = changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks);
  assert.equal(storage.writes.length, 0);
  assert.ok((await Promise.all([first, second])).every(result => result.ok));
  assert.deepEqual(readRestPlans(storage, NOW).dates, ["2026-11-04", "2026-11-05"]);
  assert.deepEqual(locks.names, [ACTIVITY_LOCK_NAME, ACTIVITY_LOCK_NAME]);
});

test("planejar e cancelar concorrentemente relê a versão da primeira operação", async () => {
  const storage = new Storage(); const locks = new Locks();
  await Promise.all([changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks),
    changeRestPlan(storage, "2026-11-04", "cancel", () => NOW, locks)]);
  assert.deepEqual(readRestPlans(storage, NOW).dates, []);
  assert.equal(JSON.parse(storage.data.get(REST_STORAGE_KEY)!).events.length, 2);
});

test("planejamento relê evidências persistidas pelo escritor anterior no mesmo lock", async () => {
  const storage = new Storage(); const locks = new Locks();
  const saved = appendActivities(storage, [session(), session()], locks);
  const planned = changeRestPlan(storage, "2026-11-04", "plan", () => NOW, locks);
  assert.equal((await saved).ok, true);
  assert.equal((await planned).error, "studied");
  assert.equal(storage.data.has(REST_STORAGE_KEY), false);
});

test("sem Web Locks ou falha de aquisição não há escrita improvisada", async () => {
  const storage = new Storage();
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, null)).error, "lock-unavailable");
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => NOW, { request() { throw new Error("lock"); } })).error, "lock-failed");
  assert.equal(storage.writes.length, 0);
});

test("datas próximas à meia-noite seguem São Paulo, não a data UTC", async () => {
  const storage = new Storage(); const locks = new Locks();
  const before = Date.parse("2026-11-05T02:59:59Z");
  const after = Date.parse("2026-11-05T03:00:00Z");
  assert.equal(studyDate(before), "2026-11-04");
  assert.equal(studyDate(after), "2026-11-05");
  assert.equal(classify(storage, "2026-11-04", before).status, "andamento");
  assert.equal(classify(storage, "2026-11-04", after).status, "sem-registro");
  assert.equal((await changeRestPlan(storage, "2026-11-04", "plan", () => after, locks)).error, "past-date");
});

test("esperar pelo bloqueio não autoriza descanso retroativo após meia-noite", async () => {
  const storage = new Storage(); const locks = new Locks(); const gate = deferred();
  let now = Date.parse("2026-11-05T02:59:59Z");
  const holder = locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => gate.promise);
  const pending = changeRestPlan(storage, "2026-11-04", "plan", () => now, locks);
  now += 1000;
  gate.resolve();
  await holder;
  assert.equal((await pending).error, "past-date");
  assert.equal(storage.writes.length, 0);
});

test("releitura atualiza classificação após novas evidências e limpa recursos", async () => {
  const storage = new Storage(); const locks = new Locks();
  let now = NOW;
  let onChange!: () => void; let onClock!: () => void;
  const snapshots: ReturnType<typeof readCalendar>[] = [];
  const stopped: string[] = [];
  const stop = connectCalendarSource(storage, data => snapshots.push(data), {
    clock: () => now,
    onChange(callback) { onChange = callback; return () => { stopped.push("changes"); }; },
    onClock(callback) { onClock = callback; return () => { stopped.push("clock"); }; },
  });
  assert.equal(snapshots.length, 1);
  await appendActivities(storage, [session(), session()], locks);
  onChange();
  assert.equal(classifyCalendarDay({ date: "2026-11-04", now, activities: snapshots.at(-1)!.activities }).status, "estudou");
  now = Date.parse("2026-11-05T03:00:00Z"); onClock();
  assert.equal(studyDate(snapshots.at(-1)!.now), "2026-11-05");
  stop(); stop();
  const count = snapshots.length; onChange(); onClock();
  assert.equal(snapshots.length, count);
  assert.deepEqual(stopped, ["changes", "clock"]);
});

test("vários descansos não aumentam streak nem contornam limite semanal existente", async () => {
  const storage = new Storage(); const locks = new Locks();
  await changeRestPlan(storage, "2026-11-03", "plan", () => NOW - 2 * 86_400_000, locks);
  await changeRestPlan(storage, "2026-11-05", "plan", () => NOW - 2 * 86_400_000, locks);
  assert.deepEqual(calculateStreak({ today: "2026-11-06", validatedStudyDates: ["2026-11-02", "2026-11-04", "2026-11-06"],
    plannedRestDates: readRestPlans(storage, NOW + 2 * 86_400_000).dates }), { currentStreak: 1, longestStreak: 2 });
});

test("campos desconhecidos e eventos antigos são preservados ao acrescentar", async () => {
  const storage = new Storage(); const locks = new Locks();
  const event = { type: "plan", date: "2026-11-04", at: NOW, future: { keep: true } };
  storage.data.set(REST_STORAGE_KEY, JSON.stringify({ version: 1, future: [1, 2], events: [event] }));
  await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks);
  const result = JSON.parse(storage.data.get(REST_STORAGE_KEY)!);
  assert.deepEqual(result.events[0], event);
  assert.deepEqual(result.future, [1, 2]);
});

async function lockGoal(storage: Storage, locks: Locks, date: string, minutes: BlockMinutes) {
  const clock = () => Date.parse(`${date}T11:00:00Z`);
  assert.ok((await selectDailyGoal(storage, date, minutes, { clock, coordinator: locks })).ok);
  assert.ok((await lockDailyGoal(storage, date, minutes, { clock, coordinator: locks })).ok);
}

test("cada duração oficial exige dois blocos da mesma duração e tem precedência sobre descanso", async () => {
  for (const minutes of BLOCK_MINUTES) {
    const storage = new Storage();
    const locks = new Locks();
    const date = "2026-11-04";
    assert.ok((await changeRestPlan(storage, date, "plan", () => Date.parse(`${date}T10:00:00Z`), locks)).ok);
    await lockGoal(storage, locks, date, minutes);
    assert.ok((await appendActivities(storage, [session("2026-11-04T12:00:00Z", minutes)], locks)).ok);
    const partial = classify(storage);
    assert.equal(partial.confirmedBlocks, 1);
    assert.equal(partial.validated, false);
    assert.ok((await appendActivities(storage, [session("2026-11-04T13:00:00Z", minutes)], locks)).ok);
    const complete = classify(storage);
    assert.equal(complete.status, "estudou");
    assert.equal(complete.confirmedSeconds, 120 * minutes);
    assert.equal(complete.canPlan, false);
    assert.deepEqual(readRestPlans(storage, NOW).dates, [date]);
  }
});

test("evidências v2 sem meta compatível deixam o histórico indisponível e sem crédito", async () => {
  const storage = new Storage();
  const locks = new Locks();
  await lockGoal(storage, locks, "2026-11-04", 10);
  assert.ok((await appendActivities(storage, [session(undefined, 10), session("2026-11-04T13:00:00Z", 10)], locks)).ok);
  const raw = storage.getItem(ACTIVITY_STORAGE_V2_KEY);
  storage.data.delete(DAILY_GOAL_STORAGE_KEY);
  const absent = classify(storage);
  assert.equal(absent.confirmedBlocks, 0);
  assert.equal(absent.status, "indisponivel");
  storage.data.set(DAILY_GOAL_STORAGE_KEY, JSON.stringify({ version: 1, goals: {
    "2026-11-04": { blockMinutes: 25, lockedAt: Date.parse("2026-11-04T11:00:00Z") },
  } }));
  assert.equal(classify(storage).confirmedBlocks, 0);
  assert.equal(classify(storage).status, "indisponivel");
  assert.equal(storage.getItem(ACTIVITY_STORAGE_V2_KEY), raw);
});

test("calendário consulta a meta de cada data e preserva o significado do v1", async () => {
  const storage = new Storage();
  const locks = new Locks();
  await lockGoal(storage, locks, "2026-11-03", 25);
  await lockGoal(storage, locks, "2026-11-04", 10);
  assert.ok((await appendActivities(storage, [session("2026-11-03T12:00:00Z", 25),
    session("2026-11-03T13:00:00Z", 25), session(undefined, 10)], locks)).ok);
  assert.ok((await appendActivities(storage, [session("2026-11-02T12:00:00Z"),
    session("2026-11-02T13:00:00Z"), session("2026-11-04T13:00:00Z")], locks)).ok);

  assert.equal(classify(storage, "2026-11-02").confirmedSeconds, 600);
  assert.equal(classify(storage, "2026-11-02").status, "estudou");
  assert.equal(classify(storage, "2026-11-03").confirmedSeconds, 3_000);
  assert.equal(classify(storage, "2026-11-03").status, "estudou");
  assert.equal(classify(storage, "2026-11-04").confirmedSeconds, 600);
  assert.equal(classify(storage, "2026-11-04").status, "andamento");
});

test("falha na leitura da meta protege histórico v1 e impede gravação de descanso", async () => {
  const storage = new Storage();
  const locks = new Locks();
  assert.ok((await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")], locks)).ok);
  const raw = storage.getItem(ACTIVITY_STORAGE_KEY);
  const date = "2026-11-04";
  storage.failRead = DAILY_GOAL_STORAGE_KEY;
  assert.equal(classify(storage).status, "indisponivel");
  assert.equal((await changeRestPlan(storage, date, "plan", () => NOW, locks)).error, "activities-unavailable");
  assert.equal(storage.getItem(ACTIVITY_STORAGE_KEY), raw);
  assert.equal(storage.getItem(REST_STORAGE_KEY), null);
  storage.failRead = undefined;
  assert.equal(classify(storage).status, "estudou");
});

test("descanso verifica meta e evidências v2 confirmadas por escritores anteriores na fila", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const date = "2026-11-04";
  const clock = () => Date.parse(`${date}T11:00:00Z`);
  const selected = selectDailyGoal(storage, date, 10, { clock, coordinator: locks });
  const locked = lockDailyGoal(storage, date, 10, { clock, coordinator: locks });
  const saved = appendActivities(storage, [session(undefined, 10), session("2026-11-04T13:00:00Z", 10)], locks);
  const planned = changeRestPlan(storage, date, "plan", () => NOW, locks);
  assert.ok((await Promise.all([selected, locked, saved])).every(result => result.ok));
  assert.equal((await planned).error, "studied");
  assert.equal(storage.getItem(REST_STORAGE_KEY), null);
  assert.deepEqual(locks.names, Array(4).fill(ACTIVITY_LOCK_NAME));
});

test("eventos de outra aba para metas e atividades v2 atualizam a classificação", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const date = "2026-11-04";
  let onChange!: () => void;
  const snapshots: ReturnType<typeof readCalendar>[] = [];
  const disconnect = connectCalendarSource(storage, data => snapshots.push(data), {
    clock: () => NOW,
    onChange(callback) { onChange = callback; return () => {}; },
    onClock() { return () => {}; },
  });
  const storageEvent = (key: string | null) => { if (isCalendarStorageChange(key)) onChange(); };
  const currentDay = () => classifyCalendarDay({ date, now: NOW, activities: snapshots.at(-1)!.activities });
  assert.equal(currentDay().status, "andamento");
  storageEvent("outro-recurso");
  assert.equal(snapshots.length, 1);
  await lockGoal(storage, locks, date, 10);
  storageEvent(DAILY_GOAL_STORAGE_KEY);
  assert.equal(snapshots.length, 2);
  assert.ok((await appendActivities(storage, [session(undefined, 10), session("2026-11-04T13:00:00Z", 10)], locks)).ok);
  storageEvent(ACTIVITY_STORAGE_V2_KEY);
  assert.equal(currentDay().status, "estudou");
  for (const key of [ACTIVITY_STORAGE_KEY, REST_STORAGE_KEY, null]) assert.equal(isCalendarStorageChange(key), true);
  disconnect();
});

test("seleção oficial preserva v1, inclusive quando a gravação dos blocos está na fila", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const date = "2026-11-04";
  const options = { clock: () => NOW, coordinator: locks };
  const first = await appendActivities(storage, [session()], locks);
  assert.ok(first.ok);
  const original = storage.getItem(ACTIVITY_STORAGE_KEY);
  assert.deepEqual(await selectDailyGoal(storage, date, 10, options), { ok: false, error: "incompatible-evidence" });
  assert.equal(storage.getItem(ACTIVITY_STORAGE_KEY), original);
  assert.equal(storage.getItem(DAILY_GOAL_STORAGE_KEY), null);

  const second = appendActivities(storage, [session("2026-11-04T13:00:00Z")], locks);
  const selection = selectDailyGoal(storage, date, 10, options);
  assert.ok((await second).ok);
  assert.deepEqual(await selection, { ok: false, error: "incompatible-evidence" });
  const persisted = storage.getItem(ACTIVITY_STORAGE_KEY);
  assert.ok((await selectDailyGoal(storage, date, 5, options)).ok);
  const compatible = storage.getItem(DAILY_GOAL_STORAGE_KEY);
  assert.deepEqual(await selectDailyGoal(storage, date, 10, options), { ok: false, error: "incompatible-evidence" });
  assert.equal(storage.getItem(DAILY_GOAL_STORAGE_KEY), compatible);
  assert.equal(storage.getItem(ACTIVITY_STORAGE_KEY), persisted);
  assert.equal(classify(storage).status, "estudou");
  assert.equal((await changeRestPlan(storage, date, "plan", options.clock, locks)).error, "studied");
});

test("seleção desbloqueada anterior à gravação v1 cede ao histórico sem reescrita na leitura", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const date = "2026-11-04";
  const clock = () => NOW;
  const selected = selectDailyGoal(storage, date, 10, { clock, coordinator: locks });
  const saved = appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")], locks);
  assert.ok((await selected).ok);
  assert.ok((await saved).ok);
  const before = [...storage.data];
  assert.equal(classify(storage).status, "estudou");
  assert.equal(classify(storage).confirmedSeconds, 600);
  assert.equal((await changeRestPlan(storage, date, "plan", clock, locks)).error, "studied");
  assert.deepEqual([...storage.data], before);
});

test("seleção oficial falha sem escrever quando o histórico está corrompido ou indisponível", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const options = { clock: () => NOW, coordinator: locks };
  storage.data.set(ACTIVITY_STORAGE_KEY, "{");
  assert.deepEqual(await selectDailyGoal(storage, "2026-11-04", 10, options), { ok: false, error: "activities-unavailable" });
  storage.failRead = ACTIVITY_STORAGE_KEY;
  assert.deepEqual(await selectDailyGoal(storage, "2026-11-04", 5, options), { ok: false, error: "activities-unavailable" });
  assert.deepEqual([...storage.data], [[ACTIVITY_STORAGE_KEY, "{"]]);
  assert.deepEqual(storage.writes, []);
});

test("descanso recusa confirmações v1 e v2 à frente do relógio e mantém os registros", async () => {
  const date = "2026-11-04";
  const now = Date.parse(`${date}T12:21:00Z`);
  for (const minutes of [undefined, 10] as const) {
    const storage = new Storage();
    const locks = new Locks();
    if (minutes) await lockGoal(storage, locks, date, minutes);
    const saved = appendActivities(storage, [session(`${date}T12:00:00Z`, minutes), session(`${date}T12:10:00Z`, minutes)], locks);
    const planned = changeRestPlan(storage, date, "plan", () => now - 900_000, locks);
    assert.ok((await saved).ok);
    assert.equal((await planned).error, "clock-reversed");
    assert.equal(storage.getItem(REST_STORAGE_KEY), null);
    assert.equal(classify(storage, date, now).status, "estudou");
    assert.equal((await changeRestPlan(storage, date, "plan", () => now, locks)).error, "studied");
    assert.equal(storage.getItem(REST_STORAGE_KEY), null);
    assert.ok((await changeRestPlan(storage, "2026-11-05", "plan", () => now, locks)).ok);
  }
});

test("descanso distingue data futura sem atividade de data aparentemente futura com confirmação persistida", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const first = "2026-11-05";
  const second = "2026-11-06";
  assert.ok((await appendActivities(storage, [session(`${first}T12:00:00Z`)], locks)).ok);
  assert.equal((await changeRestPlan(storage, first, "plan", () => NOW, locks)).error, "clock-reversed");
  assert.equal(storage.getItem(REST_STORAGE_KEY), null);
  assert.ok((await changeRestPlan(storage, second, "plan", () => NOW, locks)).ok);
  assert.deepEqual(readRestPlans(storage, NOW).dates, [second]);
});

test("projeção mensal reutiliza o índice e preserva crédito, disponibilidade e resumo com leitura parcial", async () => {
  const storage = new Storage();
  const locks = new Locks();
  await lockGoal(storage, locks, "2026-11-04", 10);
  assert.ok((await appendActivities(storage, [session(undefined, 10), session("2026-11-04T13:00:00Z", 10)], locks)).ok);
  assert.ok((await appendActivities(storage, [session("2026-11-02T12:00:00Z"), session("2026-10-31T12:00:00Z")], locks)).ok);
  assert.ok((await changeRestPlan(storage, "2026-11-05", "plan", () => NOW, locks)).ok);
  const raw = JSON.parse(storage.getItem(ACTIVITY_STORAGE_KEY)!);
  raw.evidence.push(raw.evidence[0], { invalid: true });
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify(raw));
  const data = readCalendar(storage, NOW);
  assert.equal(data.activities.ok, false);
  const commitments = ["2026-11-01"];
  let evidenceReads = 0;
  const projection = createCalendarProjection({ ...data, activities: {
    ...data.activities, get evidence() { evidenceReads++; return data.activities.evidence; },
  } }, commitments);
  const indexedReads = evidenceReads;
  assert.equal(indexedReads, 1);
  for (const month of ["2026-11-01", "2026-10-01"]) {
    const { days, summary } = projection.projectMonth(month);
    assert.deepEqual(summary, { estudou: 0, descanso: 0, andamento: 0 });
    if (month === "2026-11-01") {
      assert.equal(days[3].status, "parcial");
      assert.equal(days[3].confirmedBlocks, 2);
      assert.equal(days[4].plannedRest, true);
      assert.equal(days[4].canCancel, true);
    }
    const expected = days.map(({ date }) => classifyCalendarDay({
      date, now: NOW, activities: data.activities, restAvailable: data.rest.ok,
      plannedRestDates: data.rest.dates, legacy: data.legacy.records[date], committedStudyDates: commitments,
    }));
    assert.deepEqual(days, expected);
    assert.deepEqual(summary, {
      estudou: expected.filter(day => day.status === "estudou").length,
      descanso: expected.filter(day => day.status === "descanso").length,
      andamento: expected.filter(day => day.status === "andamento").length,
    });
    assert.strictEqual(days[3], days[Number(days[3].date.slice(-2)) - 1]);
  }
  assert.equal(evidenceReads, indexedReads);
});

test("a fonte invalida na confirmação, regressão entre ticks, releitura, falha e clear", async () => {
  const storage = new Storage();
  const date = "2026-11-04";
  const first = session();
  const second = session("2026-11-04T13:00:00Z");
  const confirmedAt = second.blocks[0].confirmedAt!;
  let now = confirmedAt - 2_000;
  assert.ok((await appendActivities(storage, [first, second], new Locks())).ok);
  let onChange!: () => void; let onClock!: () => void;
  let publications = 0;
  let current!: ReturnType<typeof createCalendarProjection>;
  const stop = connectCalendarSource(storage, data => {
    publications++;
    current = createCalendarProjection(data);
  }, {
    clock: () => now,
    onChange(callback) { onChange = callback; return () => {}; },
    onClock(callback) { onClock = callback; return () => {}; },
  });
  const initial = current;
  const selected = () => current.projectMonth(date.slice(0, 7) + "-01").days[3];
  assert.equal(selected().confirmedBlocks, 1);
  now += 1_000; onClock();
  assert.strictEqual(current, initial);
  now = confirmedAt; onClock();
  assert.equal(selected().status, "estudou");
  now += 2_000; onClock();
  now -= 1_000; onClock();
  assert.equal(publications, 3);
  now = confirmedAt - 1; onClock();
  assert.equal(selected().confirmedBlocks, 1);
  storage.failRead = ACTIVITY_STORAGE_KEY;
  onChange(); // retorno à visibilidade
  assert.equal(selected().status, "indisponivel");
  storage.failRead = undefined;
  now += 15_000; onClock();
  assert.equal(selected().status, "estudou");
  storage.data.clear();
  if (isCalendarStorageChange(null)) onChange();
  assert.equal(selected().status, "andamento");
  assert.equal(initial.projectMonth("2026-11-01").days[3].confirmedBlocks, 1);
  assert.ok((await appendActivities(storage, [first, second], new Locks())).ok);
  now += 14_999; onClock();
  assert.equal(selected().status, "andamento");
  now += 1; onClock();
  assert.equal(selected().status, "estudou");
  stop();
  const last = current;
  now += 15_000; onClock(); onChange();
  assert.strictEqual(current, last);
});

test("índice diário expõe uma data por grupo de evidências", async () => {
  const storage = new Storage();
  await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z"),
    session("2026-11-03T12:00:00Z")], new Locks());
  const { dates, validate } = indexCalendarStudy(NOW, readCalendar(storage, NOW).activities);
  assert.deepEqual([...dates()], ["2026-11-03", "2026-11-04"]);
  assert.equal(validate("2026-11-04").confirmedBlocks, 2);
});

test("dashboard soma blocos v1 e v2 deduplicados, com a meta correta e uma validação por data", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const now = Date.parse("2026-11-05T15:00:00Z");
  await lockGoal(storage, locks, "2026-11-03", 10);
  await lockGoal(storage, locks, "2026-11-05", 20);
  assert.ok((await appendActivities(storage, [
    session("2026-11-02T12:00:00Z"), session("2026-11-02T13:00:00Z"),
    session("2026-11-03T14:00:00Z"), session("2026-11-04T12:00:00Z"),
  ], locks)).ok);
  assert.ok((await appendActivities(storage, [
    session("2026-11-03T12:00:00Z", 10), session("2026-11-03T13:00:00Z", 10),
    session("2026-11-05T19:00:00Z", 20),
  ], locks)).ok);
  const v1 = JSON.parse(storage.getItem(ACTIVITY_STORAGE_KEY)!);
  v1.evidence.push(v1.evidence[0]);
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify(v1));

  const data = readCalendar(storage, now);
  const dateReads: string[] = [];
  let evidenceReads = 0;
  const goals = new Proxy(data.activities.goals!, {
    get(target, date: string) { dateReads.push(date); return target[date]; },
  });
  const activities = { ...data.activities, goals,
    get evidence() { evidenceReads++; return data.activities.evidence; } };
  assert.deepEqual(projectDashboard({ ...data, activities }), {
    historyAvailability: "valid", weeklySeconds: 2100, streak: { currentStreak: 0, longestStreak: 2 },
  });
  assert.equal(evidenceReads, 1);
  assert.deepEqual(dateReads.sort(), ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"]);

  const rawGoals = JSON.parse(storage.getItem(DAILY_GOAL_STORAGE_KEY)!);
  rawGoals.goals["2026-11-03"].blockMinutes = 15;
  storage.data.set(DAILY_GOAL_STORAGE_KEY, JSON.stringify(rawGoals));
  assert.deepEqual(projectDashboard(readCalendar(storage, now)), {
    historyAvailability: "unavailable", weeklySeconds: null, streak: null,
  });
});

test("dashboard muda a semana ISO na meia-noite de São Paulo e atravessa o ano civil", async () => {
  const storage = new Storage();
  assert.ok((await appendActivities(storage, [
    session("2020-12-27T12:00:00Z"), session("2020-12-28T12:00:00Z"),
    session("2021-01-03T12:00:00Z"), session("2021-01-03T13:00:00Z"),
    session("2021-01-04T12:00:00Z"),
  ], new Locks())).ok);
  const midnight = Date.parse("2021-01-04T03:00:00Z");
  assert.equal(projectDashboard(readCalendar(storage, midnight - 1)).weeklySeconds, 900);
  const nextWeek = projectDashboard(readCalendar(storage, midnight));
  assert.equal(nextWeek.weeklySeconds, 0);
  assert.deepEqual(nextWeek.streak, { currentStreak: 1, longestStreak: 1 });
  assert.equal(projectDashboard(readCalendar(storage, Date.parse("2021-01-04T15:00:00Z"))).weeklySeconds, 300);
});

test("dashboard usa descansos oficiais e um dia de estudo prevalece sobre seu descanso", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const beforeWeek = () => Date.parse("2026-11-01T12:00:00Z");
  for (const date of ["2026-11-02", "2026-11-03", "2026-11-05", "2026-11-07"]) {
    assert.ok((await changeRestPlan(storage, date, "plan", beforeWeek, locks)).ok);
  }
  for (const date of ["2026-11-02", "2026-11-04", "2026-11-06"]) {
    assert.ok((await appendActivities(storage, [
      session(`${date}T12:00:00Z`), session(`${date}T13:00:00Z`),
    ], locks)).ok);
  }
  const data = readCalendar(storage, Date.parse("2026-11-06T15:00:00Z"));
  data.legacy.records["2026-11-05"] = "estudou";
  assert.deepEqual(projectDashboard(data), {
    historyAvailability: "valid", weeklySeconds: 1800, streak: { currentStreak: 1, longestStreak: 2 },
  });
});

test("dashboard exibe zero para histórico vazio e mantém histórico incompleto sem totais", async () => {
  const storage = new Storage();
  assert.deepEqual(projectDashboard(readCalendar(storage, NOW)), {
    historyAvailability: "empty", weeklySeconds: 0, streak: { currentStreak: 0, longestStreak: 0 },
  });
  assert.ok((await appendActivities(storage, [session()], new Locks())).ok);
  const raw = JSON.parse(storage.getItem(ACTIVITY_STORAGE_KEY)!);
  raw.evidence.push(null);
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify(raw));
  assert.deepEqual(projectDashboard(readCalendar(storage, NOW)), {
    historyAvailability: "partial", weeklySeconds: null, streak: null,
  });
  storage.data.set(ACTIVITY_STORAGE_KEY, "{");
  assert.deepEqual(projectDashboard(readCalendar(storage, NOW)), {
    historyAvailability: "unavailable", weeklySeconds: null, streak: null,
  });
  storage.failRead = ACTIVITY_STORAGE_KEY;
  assert.deepEqual(projectDashboard(readCalendar(storage, NOW)), {
    historyAvailability: "unavailable", weeklySeconds: null, streak: null,
  });
});

test("dashboard preserva tempo semanal quando a leitura de descansos falha", async () => {
  const storage = new Storage();
  assert.ok((await appendActivities(storage, [session()], new Locks())).ok);
  storage.failRead = REST_STORAGE_KEY;
  assert.deepEqual(projectDashboard(readCalendar(storage, NOW)), {
    historyAvailability: "valid", weeklySeconds: 300, streak: null,
  });
});


type DashboardSnapshot = ReturnType<typeof projectDashboard>;

function dashboardBrowser(storage: Storage, start = NOW) {
  // O adaptador real registra os listeners nestes EventTargets. O relógio é controlado pelo teste.
  const timers = new Set<() => void>();
  const browser = Object.assign(new EventTarget(), {
    setInterval: (callback: () => void, ms?: number) => {
      assert.equal(ms, 1000);
      assert.equal(timers.size, 0);
      timers.add(callback);
      return 1;
    },
    clearInterval: (timer: number) => {
      assert.equal(timer, 1);
      assert.equal(timers.size, 1);
      timers.clear();
    },
  });
  const page = new EventTarget();
  const snapshots: DashboardSnapshot[] = [];
  let now = start;
  const environment = { ...createBrowserCalendarEnvironment(browser, page), clock: () => now };
  const current = () => snapshots.at(-1) ?? null;
  const stop = connectDashboardSource(storage, value => snapshots.push(value), environment);
  return {
    browser, page, snapshots, stop, current,
    storageEvent: (key: string | null) => browser.dispatchEvent(Object.assign(new Event("storage"), { key })),
    tick(instant: number) { now = instant; timers.forEach(callback => callback()); },
  };
}

test("fonte do dashboard acompanha storage, clear e retorno à aba", async () => {
  const storage = new Storage();
  const source = dashboardBrowser(storage);
  assert.deepEqual(source.current(), {
    historyAvailability: "empty", weeklySeconds: 0, streak: { currentStreak: 0, longestStreak: 0 },
  });

  assert.ok((await appendActivities(storage, [session()], new Locks())).ok);
  source.storageEvent("outra-chave");
  assert.equal(source.current()?.weeklySeconds, 0);
  source.storageEvent(ACTIVITY_STORAGE_KEY);
  assert.equal(source.current()?.weeklySeconds, 300);

  assert.ok((await appendActivities(storage, [session("2026-11-04T13:00:00Z")], new Locks())).ok);
  source.page.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(source.current()?.streak, { currentStreak: 1, longestStreak: 1 });

  storage.data.clear();
  source.storageEvent(null);
  assert.equal(source.current()?.historyAvailability, "empty");
  assert.equal(source.current()?.weeklySeconds, 0);
  source.stop();
});

test("fonte do dashboard descarta eventos e relógio, inclusive em descarte repetido", t => {
  const storage = new Storage();
  const getItem = t.mock.method(storage, "getItem");
  const source = dashboardBrowser(storage);
  assert.equal(source.snapshots.length, 1);
  source.stop();
  source.stop();
  for (const event of ["storage", "focus", "pageshow"]) {
    assert.equal(getEventListeners(source.browser, event).length, 0);
  }
  assert.equal(getEventListeners(source.page, "visibilitychange").length, 0);
  getItem.mock.resetCalls();
  source.storageEvent(null);
  source.browser.dispatchEvent(new Event("focus"));
  source.browser.dispatchEvent(new Event("pageshow"));
  source.page.dispatchEvent(new Event("visibilitychange"));
  source.tick(NOW + 15_000);
  assert.equal(getItem.mock.callCount(), 0);
  assert.equal(source.snapshots.length, 1);
});

test("a apresentação mantém o tempo e a jornada durante uma falha nos descansos", async t => {
  const storage = new Storage();
  assert.ok((await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")], new Locks())).ok);
  const source = dashboardBrowser(storage);
  t.after(source.stop);

  const initial = presentDashboard(source.current());
  assert.deepEqual([initial.weeklyTime.value, initial.weeklyTime.unit], ["10", "min"]);
  assert.deepEqual([initial.streak.value, initial.streak.unit], ["1", "dia"]);

  storage.failRead = REST_STORAGE_KEY;
  source.storageEvent(REST_STORAGE_KEY);
  const duringFailure = presentDashboard(source.current());
  assert.deepEqual(duringFailure.weeklyTime, initial.weeklyTime);
  assert.deepEqual(duringFailure.journey, initial.journey);
  assert.equal(duringFailure.streak.value, "—");
  assert.match(duringFailure.streak.description, /sequência indisponível.*descansos/i);

  storage.failRead = undefined;
  source.storageEvent(REST_STORAGE_KEY);
  assert.deepEqual(presentDashboard(source.current()), initial);
});

test("fonte do dashboard acompanha a virada da semana em São Paulo e a regressão de data", async () => {
  const storage = new Storage();
  const sunday = session("2026-11-08T12:00:00Z");
  assert.ok((await appendActivities(storage, [sunday], new Locks())).ok);
  const midnight = Date.parse("2026-11-09T03:00:00Z");
  const source = dashboardBrowser(storage, midnight - 1);
  assert.equal(source.current()?.weeklySeconds, 300);
  source.tick(midnight);
  assert.equal(source.current()?.weeklySeconds, 0);
  source.tick(midnight - 1);
  assert.equal(source.current()?.weeklySeconds, 300);
  source.stop();
});

test("fonte do dashboard acompanha confirmação elegível e regressão na mesma data", async () => {
  const storage = new Storage();
  const second = session("2026-11-04T13:00:00Z");
  const confirmedAt = second.blocks[0].confirmedAt!;
  assert.ok((await appendActivities(storage, [session(), second], new Locks())).ok);
  const source = dashboardBrowser(storage, confirmedAt - 2_000);
  assert.equal(source.current()?.weeklySeconds, 300);
  source.tick(confirmedAt - 1);
  assert.equal(source.snapshots.length, 1);
  source.tick(confirmedAt);
  assert.equal(source.current()?.weeklySeconds, 600);
  assert.equal(source.current()?.streak?.currentStreak, 1);
  source.tick(confirmedAt + 2_000);
  source.tick(confirmedAt + 1_000);
  assert.equal(source.snapshots.length, 2);
  source.tick(confirmedAt - 1);
  assert.equal(source.current()?.weeklySeconds, 300);
  assert.equal(source.current()?.streak?.currentStreak, 0);
  source.stop();
});

test("fonte do dashboard preserva histórico parcial e responde às falhas de leitura e à restauração", async () => {
  const storage = new Storage();
  assert.ok((await appendActivities(storage, [session()], new Locks())).ok);
  const source = dashboardBrowser(storage);
  assert.equal(source.current()?.weeklySeconds, 300);

  const valid = storage.getItem(ACTIVITY_STORAGE_KEY)!;
  const partial = JSON.parse(valid);
  partial.evidence.push(null);
  storage.data.set(ACTIVITY_STORAGE_KEY, JSON.stringify(partial));
  source.storageEvent(ACTIVITY_STORAGE_KEY);
  assert.deepEqual(source.current(), { historyAvailability: "partial", weeklySeconds: null, streak: null });

  storage.failRead = DAILY_GOAL_STORAGE_KEY;
  source.browser.dispatchEvent(new Event("focus"));
  assert.deepEqual(source.current(), { historyAvailability: "unavailable", weeklySeconds: null, streak: null });

  storage.data.set(ACTIVITY_STORAGE_KEY, valid);
  storage.failRead = REST_STORAGE_KEY;
  source.browser.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(source.current(), { historyAvailability: "valid", weeklySeconds: 300, streak: null });

  storage.failRead = undefined;
  source.tick(NOW + 15_000);
  assert.deepEqual(source.current()?.streak, { currentStreak: 0, longestStreak: 0 });
  source.stop();
});

test("fonte do dashboard usa a releitura de 15 segundos para observar a recuperação feita em Estudos", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const confirmation = session();
  const { sessionId, timeZone } = confirmation;
  const block = confirmation.blocks[0];
  const startedAt = block.completedAt - 5 * 60_000;
  const lockedAt = startedAt - 1_000;
  const { date } = block;
  storage.data.set(DAILY_GOAL_STORAGE_KEY, JSON.stringify({ version: 1, goals: { [date]: { blockMinutes: 5, lockedAt } } }));
  assert.ok(insertPendingConfirmation(storage, {
    evidenceVersion: 1, sessionId: sessionId!, timeZone,
    block: { ...block, startedAt, blockMinutes: 5, blockId: block.blockId!, confirmedAt: block.confirmedAt! },
    goal: { date, lockedAt, blockMinutes: 5 },
  }).ok);

  const writesBefore = [...storage.writes];
  const source = dashboardBrowser(storage);
  assert.equal(source.current()?.weeklySeconds, 0);
  assert.deepEqual(storage.writes, writesBefore);
  assert.equal(storage.getItem(ACTIVITY_STORAGE_KEY), null);

  assert.deepEqual(await recoverPendingConfirmation(storage, block.blockId!, locks), { ok: true, status: "persisted" });
  const writesAfter = [...storage.writes];
  source.tick(NOW + 14_999);
  assert.equal(source.current()?.weeklySeconds, 0);
  source.tick(NOW + 15_000);
  assert.equal(source.current()?.weeklySeconds, 300);
  assert.deepEqual(storage.writes, writesAfter);
  source.stop();
});

test("fonte do dashboard relê sem revalidar dias quando os dados e a elegibilidade permanecem estáveis", async t => {
  const storage = new Storage();
  assert.ok((await appendActivities(storage, [session(), session("2026-11-03T12:00:00Z")], new Locks())).ok);
  const source = dashboardBrowser(storage);
  const initial = source.current();
  // Cada validação diária cria um formatador. A releitura oficial tem seu próprio custo.
  const formatter = t.mock.method(Intl, "DateTimeFormat");
  const getItem = t.mock.method(storage, "getItem");
  readCalendar(storage, NOW);
  const readCost = formatter.mock.callCount();
  const storageReads = getItem.mock.callCount();
  assert.ok(readCost > 0);

  function assertOnlyRead(refresh: () => void) {
    formatter.mock.resetCalls();
    getItem.mock.resetCalls();
    refresh();
    assert.equal(getItem.mock.callCount(), storageReads);
    assert.equal(formatter.mock.callCount(), readCost);
    assert.equal(source.snapshots.length, 1);
    assert.strictEqual(source.current(), initial);
  }
  assertOnlyRead(() => source.tick(NOW + 15_000));
  assertOnlyRead(() => source.browser.dispatchEvent(new Event("pageshow")));
  assertOnlyRead(() => source.storageEvent(ACTIVITY_STORAGE_KEY));
  assertOnlyRead(() => source.tick(NOW + 14_000));

  formatter.mock.resetCalls();
  getItem.mock.resetCalls();
  source.tick(NOW + 14_999);
  assert.equal(getItem.mock.callCount(), 0);
  assert.equal(formatter.mock.callCount(), 0);
  assert.equal(source.snapshots.length, 1);
  source.stop();
});

test("fonte do dashboard reprojeta meta e descanso oficiais quando a elegibilidade muda", async () => {
  const storage = new Storage();
  const locks = new Locks();
  const start = Date.parse("2026-11-05T15:00:00Z");
  const date = "2026-11-04";
  assert.ok((await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")], locks)).ok);
  const source = dashboardBrowser(storage, start);
  assert.equal(source.current()?.weeklySeconds, 600);

  storage.data.set(DAILY_GOAL_STORAGE_KEY, JSON.stringify({ version: 1, goals: { [date]: { blockMinutes: 10, lockedAt: NOW } } }));
  source.storageEvent(DAILY_GOAL_STORAGE_KEY);
  assert.equal(source.current()?.weeklySeconds, 0);
  storage.data.delete(DAILY_GOAL_STORAGE_KEY);
  source.storageEvent(DAILY_GOAL_STORAGE_KEY);
  assert.equal(source.current()?.streak?.currentStreak, 1);

  const restAt = start + 2_000;
  assert.ok((await changeRestPlan(storage, "2026-11-05", "plan", () => restAt, locks)).ok);
  source.storageEvent(REST_STORAGE_KEY);
  assert.equal(source.snapshots.length, 3);
  source.tick(start + 15_000);
  assert.equal(source.snapshots.length, 4);
  source.tick(restAt - 1);
  assert.equal(source.snapshots.length, 5);

  const friday = Date.parse("2026-11-06T03:00:00Z");
  source.tick(friday);
  assert.equal(source.current()?.streak?.currentStreak, 1);
  source.tick(restAt - 1);
  storage.data.delete(REST_STORAGE_KEY);
  source.storageEvent(REST_STORAGE_KEY);
  source.tick(friday);
  assert.equal(source.current()?.streak?.currentStreak, 0);
  source.stop();
});
