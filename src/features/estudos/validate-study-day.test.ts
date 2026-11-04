import assert from "node:assert/strict";
import { test } from "node:test";
import type { FocusBlock, FocusSession } from "./focus-session";

const validatorPath = "./validate-study-day.ts";
const motorPath = "./focus-session.ts";
const streakPath = "../streak/calculate-streak.ts";
const { validateStudyDay }: typeof import("./validate-study-day") = await import(validatorPath);
const { createFocusSession, transitionFocusSession }: typeof import("./focus-session") = await import(motorPath);
const { calculateStreak }: typeof import("../streak/calculate-streak") = await import(streakPath);

const date = "2026-11-04";
const timeZone = "America/Sao_Paulo";
const now = Date.parse("2026-11-04T20:00:00Z");

function session(start = "2026-11-04T12:00:00Z", count = 2): FocusSession {
  let time = Date.parse(start);
  let state = createFocusSession(() => time, timeZone);
  state = transitionFocusSession(state, { type: "start" }, () => time);
  for (let block = 1; block <= count; block++) {
    if (block > 1) state = transitionFocusSession(state, { type: "resume" }, () => time);
    for (let tick = 0; tick < 10; tick++) {
      time += 30_000;
      state = transitionFocusSession(state, { type: "tick" }, () => time);
    }
    state = transitionFocusSession(state, { type: "confirm", blockId: block }, () => time);
  }
  return state;
}

function validate(sessions: readonly FocusSession[]) {
  return validateStudyDay({ date, sessions, now, timeZone });
}

test("aprova dois blocos reais do motor e fornece data para calculateStreak", () => {
  const result = validate([session()]);
  assert.deepEqual(result, { date, confirmedBlocks: 2, confirmedSeconds: 600, validated: true });
  assert.equal(calculateStreak({ today: date, plannedRestDates: [],
    validatedStudyDates: result.validated ? [result.date] : [], }).currentStreak, 1);
});

test("zero ou um bloco não validam; activeMs isolado não é evidência", () => {
  assert.equal(validate([]).validated, false);
  assert.equal(validate([session(undefined, 1)]).validated, false);
  assert.equal(validate([{ ...session(), blocks: [], activeMs: 600_000 }]).confirmedSeconds, 0);
});

test("agrega sessões distintas mesmo quando os IDs locais coincidem", () => {
  assert.equal(validate([session(undefined, 1), session("2026-11-04T13:00:00Z", 1)]).validated, true);
});

test("deduplica blocos, snapshots e cópias em outras sessões mesmo com ID alterado", () => {
  const source = session(undefined, 1);
  const block = source.blocks[0];
  const copy = { ...source, blocks: [{ ...block, id: 2 }] };
  assert.equal(validate([source, source, copy, { ...source, blocks: [block, block] }]).confirmedBlocks, 1);
  assert.equal(validate([{ ...session(), blocks: session().blocks.map(b => ({ ...b, id: 1 })) }]).confirmedBlocks, 1);
});

test("rejeita confirmação ausente, tardia, anterior e prazo adulterado", () => {
  const source = session(undefined, 1);
  const block = source.blocks[0];
  for (const patch of [
    { confirmedAt: null }, { confirmedAt: block.deadline + 1 },
    { confirmedAt: block.completedAt - 1 }, { deadline: block.deadline + 1 },
  ]) assert.equal(validate([{ ...source, blocks: [{ ...block, ...patch }] }]).confirmedBlocks, 0);
  assert.equal(validate([{ ...source, blocks: [{ ...block, confirmedAt: block.deadline }] }]).confirmedBlocks, 1);
});

test("rejeita campos inválidos sem lançar e não conta registros manuais", () => {
  const source = session(undefined, 1);
  for (const patch of [
    { id: 0 }, { id: 1.5 }, { completedAt: NaN }, { completedAt: Infinity },
    { confirmedAt: NaN }, { confirmedAt: "2026-11-04" }, { deadline: Infinity },
    { date: "2026-02-30" }, { date: "2026-11-03" },
  ]) {
    const block = { ...source.blocks[0], ...patch } as FocusBlock;
    assert.equal(validate([{ ...source, blocks: [block] }]).confirmedBlocks, 0);
  }
  const malformed = [null, {}, { date, studied: true }, { ...source, blocks: null },
    { ...source, blocks: [null, {}] }] as unknown as FocusSession[];
  assert.equal(validate(malformed).confirmedBlocks, 0);
});

test("não conta datas futuras nem confirmação posterior ao instante de referência", () => {
  assert.equal(validateStudyDay({ date: "2026-11-05", sessions: [session("2026-11-05T12:00:00Z")],
    now, timeZone }).validated, false);
  const source = session(undefined, 1);
  assert.equal(validateStudyDay({ date, sessions: [source], now: source.blocks[0].completedAt - 1,
    timeZone }).confirmedBlocks, 0);
});

test("atribui data pelo fuso e preserva evidências anteriores à virada", () => {
  const source = session("2026-11-05T02:40:00Z");
  assert.equal(validateStudyDay({ date, sessions: [source], now: Date.parse("2026-11-05T04:00:00Z"),
    timeZone }).validated, true);
  assert.equal(validateStudyDay({ date: "2026-11-05", sessions: [source],
    now: Date.parse("2026-11-05T04:00:00Z"), timeZone }).confirmedBlocks, 0);
  assert.equal(validate([{ ...source, timeZone: "UTC" }]).confirmedBlocks, 0);
});

test("rejeita data atribuída incorretamente e confirmação que cruza meia-noite", () => {
  const source = session("2026-11-05T02:54:50Z", 1);
  const block = source.blocks[0];
  const later = Date.parse("2026-11-05T04:00:00Z");
  for (const invalid of [{ ...block, confirmedAt: Date.parse("2026-11-05T03:00:00Z") },
    { ...block, date: "2026-11-05" }]) {
    assert.equal(validateStudyDay({ date: invalid.date, sessions: [{ ...source, blocks: [invalid] }],
      now: later, timeZone }).confirmedBlocks, 0);
  }
});

test("argumentos de referência inválidos geram RangeError", () => {
  for (const invalid of ["2026-02-30", "0000-01-01", "04/11/2026", ""])
    assert.throws(() => validateStudyDay({ date: invalid, sessions: [], now, timeZone }), RangeError);
  for (const invalid of [NaN, Infinity, 9e15])
    assert.throws(() => validateStudyDay({ date, sessions: [], now: invalid, timeZone }), RangeError);
  assert.throws(() => validateStudyDay({ date, sessions: [], now, timeZone: "inválido" }), RangeError);
});

test("é determinístico, preserva entradas congeladas e mantém evidências expiradas já confirmadas", () => {
  const source = session();
  source.blocks.forEach(Object.freeze);
  Object.freeze(source.blocks);
  Object.freeze(source);
  const sessions = Object.freeze([source]);
  assert.deepEqual(validate(sessions), validate(sessions));
  assert.equal(validate(sessions).validated, true);
});
