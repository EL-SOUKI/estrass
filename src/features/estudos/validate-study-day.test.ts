import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockMinutes } from "./daily-goal";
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

let nextIdentity = 0;

function session(start = "2026-11-04T12:00:00Z", count = 2, minutes?: BlockMinutes): FocusSession {
  let time = Date.parse(start);
  const createId = () => `validator-${++nextIdentity}`;
  let state = createFocusSession(() => time, timeZone, createId, minutes);
  state = transitionFocusSession(state, { type: "start" }, () => time, createId);
  for (let block = 1; block <= count; block++) {
    if (block > 1) state = transitionFocusSession(state, { type: "resume" }, () => time, createId);
    for (let tick = 0; tick < (minutes ?? 5) * 2; tick++) {
      time += 30_000;
      state = transitionFocusSession(state, { type: "tick" }, () => time, createId);
    }
    state = transitionFocusSession(state, { type: "confirm", blockId: block }, () => time, createId);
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

function legacy(source: FocusSession): FocusSession {
  const { sessionId: omittedSessionId, ...rest } = source;
  void omittedSessionId;
  return { ...rest, blocks: source.blocks.map(block => {
    const { blockId: omittedBlockId, ...rest } = block;
    void omittedBlockId;
    return rest;
  }) };
}

test("sessões modernas distintas contam blocos concluídos no mesmo milissegundo", () => {
  const a = session(undefined, 1);
  const b = session(undefined, 1);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.notEqual(a.blocks[0].blockId, b.blocks[0].blockId);
  assert.equal(a.blocks[0].completedAt, b.blocks[0].completedAt);
  assert.deepEqual(validate([a, b]), { date, confirmedBlocks: 2, confirmedSeconds: 600, validated: true });
});

test("identidades distintas na mesma sessão não colidem pelo timestamp", () => {
  const source = session();
  const first = source.blocks[0];
  const blocks = [first, { ...first, id: 2, blockId: source.blocks[1].blockId }];
  assert.equal(validate([{ ...source, blocks }]).confirmedBlocks, 2);
});

test("repetições e snapshots progressivos modernos concedem crédito uma vez", () => {
  const full = session();
  const partial = { ...full, blocks: full.blocks.slice(0, 1) };
  const copy = { ...full, blocks: full.blocks.map(block => ({ ...block })) };
  assert.equal(validate([partial, full, copy, partial]).confirmedBlocks, 2);
  assert.equal(validate([copy, full, partial]).confirmedBlocks, 2);
});

test("legados mantêm deduplicação conservadora por conclusão e IDs locais", () => {
  const a = legacy(session(undefined, 1));
  const b = legacy(session(undefined, 1));
  assert.equal(validate([a, b, { ...a, blocks: a.blocks.map(b => ({ ...b, id: 99 })) }]).confirmedBlocks, 1);
  assert.equal(validate([legacy(session())]).validated, true);
  assert.equal(validate([a, legacy(session("2026-11-04T13:00:00Z", 1))]).confirmedBlocks, 2);
});

test("mistura não duplica cópia legada e preserva modernos coincidentes", () => {
  const a = session(undefined, 1);
  const b = session(undefined, 1);
  const old = legacy(a);
  const separate = legacy(session("2026-11-04T13:00:00Z", 1));
  assert.equal(validate([old, a, old]).confirmedBlocks, 1);
  assert.equal(validate([a, b, old, separate]).confirmedBlocks, 3);
  assert.deepEqual(validate([old, a, b, separate]), validate([separate, b, a, old]));
});

test("IDs incompletos ou malformados não recebem fallback legado", () => {
  const source = session(undefined, 1);
  const block = source.blocks[0];
  for (const invalid of [undefined, null, "", " ", " bad", "bad ", "bad\n", "a\u0000b", 1, {}, "x".repeat(201)]) {
    const badSession = { ...source, sessionId: invalid } as FocusSession;
    const badBlock = { ...source, blocks: [{ ...block, blockId: invalid }] } as FocusSession;
    assert.equal(validate([badSession]).confirmedBlocks, 0);
    assert.equal(validate([badBlock]).confirmedBlocks, 0);
    assert.equal(validate([source, badSession, badBlock]).confirmedBlocks, 1);
  }
  assert.equal(validate([legacy(source)]).confirmedBlocks, 1);
});

test("mesmo bloco com dados temporais conflitantes perde crédito em qualquer ordem", () => {
  const source = session(undefined, 1);
  const block = source.blocks[0];
  const conflicts = [
    { ...block, confirmedAt: block.confirmedAt! + 1 },
    { ...block, completedAt: block.completedAt + 1, deadline: block.deadline + 1,
      confirmedAt: block.confirmedAt! + 1 },
  ];
  for (const changed of conflicts) {
    const conflict = { ...source, blocks: [changed] };
    assert.equal(validate([source, conflict]).confirmedBlocks, 0);
    assert.equal(validate([conflict, source]).confirmedBlocks, 0);
    assert.equal(validate([legacy(source), source, conflict]).confirmedBlocks, 0);
  }
});

test("blockId global repetido em outra sessão é contraditório", () => {
  const source = session(undefined, 1);
  const conflict = { ...source, sessionId: "another-session" };
  assert.equal(validate([source, conflict]).confirmedBlocks, 0);
  assert.equal(validate([conflict, source]).confirmedBlocks, 0);
});

test("slot local não pode receber identidades globais diferentes entre snapshots", () => {
  const source = session(undefined, 1);
  const conflict = { ...source, blocks: [{ ...source.blocks[0], blockId: "another-block" }] };
  assert.equal(validate([source, conflict]).confirmedBlocks, 0);
  assert.equal(validate([conflict, source]).confirmedBlocks, 0);
});

test("evidências inválidas não criam crédito nem anulam moderno válido", () => {
  const source = session(undefined, 1);
  const block = source.blocks[0];
  for (const patch of [{ confirmedAt: null }, { confirmedAt: block.deadline + 1 },
    { confirmedAt: block.completedAt - 1 }, { deadline: block.deadline - 1 }]) {
    const invalid = { ...source, blocks: [{ ...block, ...patch }] };
    assert.equal(validate([invalid]).confirmedSeconds, 0);
    assert.equal(validate([invalid, source]).confirmedSeconds, 300);
  }
  assert.equal(validate([legacy(session())]).confirmedSeconds, 600);
});

test("conjunto misto congelado não é alterado ao resolver conflitos e duplicatas", () => {
  const source = session();
  const old = legacy(source);
  const conflict = { ...source, blocks: [{ ...source.blocks[0], confirmedAt: source.blocks[0].confirmedAt! + 1 }] };
  const input = [source, old, conflict, source];
  const before = JSON.stringify(input);
  for (const item of input) {
    item.blocks.forEach(Object.freeze);
    Object.freeze(item.blocks);
    Object.freeze(item);
  }
  Object.freeze(input);
  assert.equal(validate(input).confirmedBlocks, 1);
  assert.equal(JSON.stringify(input), before);
});


test("meta explícita só recebe crédito de blocos completos e confirmados da mesma duração", () => {
  const complete = session(undefined, 2, 25);
  const v1 = session();
  const goal = { date, blockMinutes: 25 } as const;
  const block = complete.blocks[0];
  assert.equal(validate([complete]).confirmedBlocks, 0);
  assert.equal(validateStudyDay({ date, sessions: [v1], now, timeZone, goal }).confirmedBlocks, 0);
  const invalid = { ...complete, activeMs: 3_000_000, blocks: [{ ...block, confirmedAt: null }] };
  assert.equal(validateStudyDay({ date, sessions: [invalid], now, timeZone, goal }).validated, false);
  assert.deepEqual(validateStudyDay({ date, sessions: [complete, v1], now, timeZone, goal }),
    { date, confirmedBlocks: 2, confirmedSeconds: 3000, validated: true });
});

test("durações válidas mas contraditórias anulam a identidade global em qualquer ordem", () => {
  const first = session(undefined, 1, 10);
  const second: FocusSession = { ...first, blockMinutes: 20,
    blocks: first.blocks.map(block => ({ ...block, blockMinutes: 20 })) };
  const goal = { date, blockMinutes: 10 } as const;
  for (const sessions of [[first, second], [second, first]]) {
    assert.equal(validateStudyDay({ date, sessions, now, timeZone, goal }).confirmedBlocks, 0);
  }
});

test("valida data, fuso e duração da meta recebida", () => {
  const goal = { date, blockMinutes: 10 } as const;
  assert.throws(() => validateStudyDay({ date, sessions: [], now, timeZone: "UTC", goal }), RangeError);
  for (const invalid of [{ ...goal, date: "2026-11-05" }, { ...goal, blockMinutes: 35 as BlockMinutes }]) {
    assert.throws(() => validateStudyDay({ date, sessions: [], now, timeZone, goal: invalid }), RangeError);
  }
});
