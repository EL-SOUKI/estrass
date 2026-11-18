import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityLockCoordinator, ActivityStorage } from "../estudos/activity-store";
import type { FocusSession } from "../estudos/focus-session";

// Resolução somente nos novos módulos para testes nativos com Node 24.
const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const hooks = registerHooks({ resolve(specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => unknown) {
  if (/\/(calendar-day|rest-store|calendar-source)\.ts$/.test(context.parentURL ?? "") && specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(`${specifier}.ts`, context);
  return next(specifier, context);
} });
const dayPath = "./calendar-day.ts";
const restPath = "./rest-store.ts";
const sourcePath = "./calendar-source.ts";
const activityPath = "../estudos/activity-store.ts";
const motorPath = "../estudos/focus-session.ts";
const streakPath = "../streak/calculate-streak.ts";
const { classifyCalendarDay, studyDate }: typeof import("./calendar-day") = await import(dayPath);
const { changeRestPlan, readRestPlans, REST_STORAGE_KEY }: typeof import("./rest-store") = await import(restPath);
const { readCalendar, connectCalendarSource }: typeof import("./calendar-source") = await import(sourcePath);
const { appendActivities, readActivities, ACTIVITY_STORAGE_KEY, ACTIVITY_LOCK_NAME }: typeof import("../estudos/activity-store") = await import(activityPath);
const { createFocusSession, transitionFocusSession }: typeof import("../estudos/focus-session") = await import(motorPath);
const { calculateStreak }: typeof import("../streak/calculate-streak") = await import(streakPath);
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
function session(start = "2026-11-04T12:00:00Z"): FocusSession {
  let now = Date.parse(start);
  let state = createFocusSession(() => now);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  for (let i = 0; i < 10; i++) { now += 30_000; state = transitionFocusSession(state, { type: "tick" }, () => now); }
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
