import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockMinutes } from "./daily-goal";
import type { FocusAction, FocusSession, IdGenerator } from "./focus-session";

const modulePath = "./focus-session.ts";
const { createFocusSession, transitionFocusSession, getDailyFocusResults }:
  typeof import("./focus-session") = await import(modulePath);

function setup(start = "2026-11-04T12:00:00Z", timeZone = "America/Sao_Paulo", createId?: IdGenerator, minutes?: BlockMinutes) {
  let now = Date.parse(start);
  const clock = () => now;
  let state = createFocusSession(clock, timeZone, createId, minutes);
  return {
    get state() { return state; },
    advance(ms: number) { now += ms; },
    act(action: FocusAction) { state = transitionFocusSession(state, action, clock, createId); return state; },
    block() {
      for (let i = 0; i < (minutes ?? 5) * 2; i++) {
        now += 30_000;
        state = transitionFocusSession(state, { type: "tick" }, clock, createId);
      }
    },
  };
}

test("iniciar, pausar, retomar e encerrar contam apenas atividade", () => {
  const s = setup();
  s.advance(100_000);
  s.act({ type: "start" });
  s.advance(20_000);
  s.act({ type: "pause" });
  s.advance(500_000);
  s.act({ type: "resume" });
  s.advance(10_000);
  s.act({ type: "end" });
  assert.equal(s.state.activeMs, 30_000);
  assert.equal(s.state.status, "ended");
  const ended = s.state;
  for (const type of ["start", "resume", "tick", "pause"] as const) s.act({ type });
  assert.strictEqual(s.state, ended);
});

test("dois blocos confirmados preparam o resultado diário sem calendário", () => {
  const s = setup();
  s.act({ type: "start" });
  s.block();
  assert.equal(s.state.status, "confirming");
  assert.deepEqual(getDailyFocusResults(s.state), []);
  s.advance(45_000);
  s.act({ type: "confirm", blockId: 1 });
  assert.equal(s.state.activeMs, 300_000);
  assert.equal(getDailyFocusResults(s.state)[0].meetsTwoBlockRequirement, false);
  s.act({ type: "resume" });
  s.block();
  s.act({ type: "confirm", blockId: 2 });
  assert.equal(s.state.activeMs, 600_000);
  assert.deepEqual(getDailyFocusResults(s.state), [{
    date: "2026-11-04", confirmedBlocks: 2, confirmedSeconds: 600, meetsTwoBlockRequirement: true,
  }]);
});

test("confirmação aceita exatamente 60s e rejeita após o prazo", () => {
  for (const delay of [59_999, 60_000, 60_001]) {
    const s = setup();
    s.act({ type: "start" });
    s.block();
    s.advance(delay);
    s.act({ type: "confirm", blockId: 1 });
    assert.equal(getDailyFocusResults(s.state).length, delay <= 60_000 ? 1 : 0);
    assert.equal(s.state.activeMs, 300_000);
    assert.equal(s.state.status, "paused");
  }
});

test("confirmação bloqueia contagem, retomada e confirmação errada ou duplicada", () => {
  const s = setup();
  s.act({ type: "start" });
  s.block();
  s.advance(10_000);
  s.act({ type: "resume" });
  s.act({ type: "confirm", blockId: 42 });
  s.act({ type: "pause" });
  assert.equal(s.state.status, "confirming");
  s.act({ type: "confirm", blockId: 1 });
  const confirmedAt = s.state.blocks[0].confirmedAt;
  s.advance(1_000);
  s.act({ type: "confirm", blockId: 1 });
  s.act({ type: "resume" });
  s.block();
  s.act({ type: "confirm", blockId: 1 });
  assert.equal(s.state.status, "confirming");
  assert.equal(s.state.blocks[0].confirmedAt, confirmedAt);
  assert.equal(getDailyFocusResults(s.state)[0].confirmedBlocks, 1);
});

test("bloco expirado não impede novo bloco nem ganha evidência tardia", () => {
  const s = setup();
  s.act({ type: "start" });
  s.block();
  s.advance(60_001);
  s.act({ type: "tick" });
  s.act({ type: "resume" });
  s.block();
  s.act({ type: "confirm", blockId: 2 });
  assert.equal(s.state.blocks[0].confirmedAt, null);
  assert.equal(getDailyFocusResults(s.state)[0].confirmedBlocks, 1);
});

test("lacuna superior a 30s suspende e descarta somente o intervalo incerto", () => {
  const s = setup();
  s.act({ type: "start" });
  s.advance(30_000);
  s.act({ type: "tick" });
  s.advance(30_001);
  s.act({ type: "resume" });
  assert.equal(s.state.status, "paused");
  assert.equal(s.state.partialMs, 30_000);
  s.advance(500_000);
  s.act({ type: "resume" });
  s.advance(1_000);
  s.act({ type: "tick" });
  assert.equal(s.state.activeMs, 31_000);
});

test("perda de visibilidade pausa imediatamente e preserva o parcial", () => {
  const s = setup();
  s.act({ type: "start" });
  s.advance(5_000);
  s.act({ type: "visibility-lost" });
  assert.equal(s.state.status, "paused");
  s.advance(20_000);
  s.act({ type: "tick" });
  assert.equal(s.state.activeMs, 5_000);
  assert.equal(s.state.partialMs, 5_000);
});

test("excedente do tick que conclui bloco não entra na contagem", () => {
  const s = setup();
  s.act({ type: "start" });
  for (let i = 0; i < 11; i++) { s.advance(27_000); s.act({ type: "tick" }); }
  s.advance(20_000);
  s.act({ type: "tick" });
  assert.equal(s.state.activeMs, 300_000);
  assert.equal(s.state.blocks[0].deadline - s.state.blocks[0].completedAt, 60_000);
  assert.equal(s.state.blocks[0].completedAt, Date.parse("2026-11-04T12:05:00Z"));
});

test("virada do dia no fuso da sessão descarta parcial sem transferir crédito", () => {
  for (const start of ["2026-12-01T02:59:40Z", "2027-01-01T02:59:40Z"]) {
    const s = setup(start);
    s.act({ type: "start" });
    s.advance(10_000);
    s.act({ type: "tick" });
    const oldDate = s.state.date;
    s.advance(20_000);
    s.act({ type: "tick" });
    assert.notEqual(s.state.date, oldDate);
    assert.equal(s.state.status, "paused");
    assert.equal(s.state.partialMs, 0);
    assert.equal(s.state.activeMs, 10_000);
    s.act({ type: "resume" });
    s.block();
    s.act({ type: "confirm", blockId: 1 });
    assert.equal(getDailyFocusResults(s.state)[0].date, s.state.date);
  }
});

test("blocos anteriores preservam data e confirmação pendente não cruza meia-noite", () => {
  const s = setup("2026-11-05T02:49:50Z");
  s.act({ type: "start" });
  s.block();
  s.act({ type: "confirm", blockId: 1 });
  s.act({ type: "resume" });
  s.block();
  s.advance(10_000);
  s.act({ type: "confirm", blockId: 2 });
  assert.equal(s.state.blocks[1].confirmedAt, null);
  assert.equal(getDailyFocusResults(s.state)[0].date, "2026-11-04");
  assert.equal(getDailyFocusResults(s.state)[0].confirmedBlocks, 1);
});

test("relógio regressivo suspende sem subtrair tempo; valores inválidos são rejeitados", () => {
  const s = setup();
  s.act({ type: "start" });
  s.advance(10_000);
  s.act({ type: "tick" });
  s.advance(-1_000);
  s.act({ type: "tick" });
  assert.equal(s.state.status, "paused");
  assert.equal(s.state.activeMs, 10_000);
  for (const invalid of [NaN, Infinity, -Infinity, 9e15]) {
    assert.throws(() => createFocusSession(() => invalid), RangeError);
    assert.throws(() => transitionFocusSession(s.state, { type: "tick" }, () => invalid), RangeError);
  }
  assert.throws(() => createFocusSession(() => 0, "fuso-inválido"), RangeError);
});

test("transições são determinísticas e não alteram o estado recebido", () => {
  const initial: FocusSession = Object.freeze({
    ...createFocusSession(() => 0, "UTC"), blocks: Object.freeze([]),
  });
  const active = transitionFocusSession(initial, { type: "start" }, () => 0);
  Object.freeze(active);
  const action = { type: "tick" } as const;
  assert.deepEqual(transitionFocusSession(active, action, () => 1_000), transitionFocusSession(active, action, () => 1_000));
  assert.equal(initial.status, "idle");
  assert.equal(active.activeMs, 0);
});

function sequentialIds(): IdGenerator {
  let next = 0;
  return () => `test-id-${++next}`;
}

test("geração padrão usa UUID criptográfico sem depender do relógio", (t) => {
  const sessionUuid = "12345678-1234-4234-8234-123456789abc";
  const blockUuid = "12345678-1234-4234-8234-123456789abd";
  let calls = 0;
  const randomUUID = t.mock.method(globalThis.crypto, "randomUUID",
    () => calls++ === 0 ? sessionUuid : blockUuid);
  const s = setup();
  assert.equal(s.state.sessionId, sessionUuid);
  s.act({ type: "start" });
  s.block();
  assert.equal(s.state.blocks[0].blockId, blockUuid);
  assert.equal(randomUUID.mock.callCount(), 2);
});

test("sessões no mesmo instante recebem identidades distintas por injeção", () => {
  const createId = sequentialIds();
  const first = setup(undefined, undefined, createId);
  const second = setup(undefined, undefined, createId);
  assert.equal(first.state.sessionId, "test-id-1");
  assert.equal(second.state.sessionId, "test-id-2");
  assert.equal(first.state.lastObservedAt, second.state.lastObservedAt);
});

test("blocos de sessões distintas no mesmo instante mantêm identidades distintas", () => {
  const createId = sequentialIds();
  const first = setup(undefined, undefined, createId);
  const second = setup(undefined, undefined, createId);
  for (const s of [first, second]) { s.act({ type: "start" }); s.block(); }
  assert.equal(first.state.blocks[0].completedAt, second.state.blocks[0].completedAt);
  assert.equal(first.state.blocks[0].id, second.state.blocks[0].id);
  assert.equal(first.state.blocks[0].blockId, "test-id-3");
  assert.equal(second.state.blocks[0].blockId, "test-id-4");
});

test("identidades são estáveis e geradas somente ao criar sessões e blocos", () => {
  let calls = 0;
  const s = setup(undefined, undefined, () => `identity-${++calls}`);
  const sessionId = s.state.sessionId;
  const act = (action: FocusAction) => {
    s.act(action);
    assert.equal(s.state.sessionId, sessionId);
  };
  act({ type: "start" });
  act({ type: "pause" });
  act({ type: "resume" });
  s.block();
  const blockId = s.state.blocks[0].blockId;
  assert.equal(calls, 2);
  act({ type: "confirm", blockId: 1 });
  act({ type: "resume" });
  s.block();
  assert.equal(s.state.sessionId, sessionId);
  assert.notEqual(s.state.blocks[1].blockId, blockId);
  assert.deepEqual(s.state.blocks.map(b => b.id), [1, 2]);
  act({ type: "confirm", blockId: 2 });
  act({ type: "visibility-lost" });
  act({ type: "end" });
  act({ type: "tick" });
  assert.equal(s.state.blocks[0].blockId, blockId);
  assert.deepEqual(s.state.blocks.map(b => b.blockId), ["identity-2", "identity-3"]);
  assert.equal(calls, 3);
});

test("injeção reproduz deterministicamente inclusive a conclusão de blocos", () => {
  const run = () => {
    const s = setup(undefined, undefined, sequentialIds());
    s.act({ type: "start" });
    s.block();
    s.act({ type: "confirm", blockId: 1 });
    return s.state;
  };
  assert.deepEqual(run(), run());
});

test("identidades sobrevivem à virada do dia e à regressão do relógio", () => {
  const s = setup("2026-11-05T02:50:00Z", undefined, sequentialIds());
  s.act({ type: "start" });
  s.block();
  s.act({ type: "confirm", blockId: 1 });
  const sessionId = s.state.sessionId;
  const blockId = s.state.blocks[0].blockId;
  s.advance(600_000);
  s.act({ type: "tick" });
  s.act({ type: "resume" });
  s.advance(-1_000);
  s.act({ type: "tick" });
  assert.equal(s.state.sessionId, sessionId);
  assert.equal(s.state.blocks[0].blockId, blockId);
  assert.equal(s.state.status, "paused");
});


for (const minutes of [5, 10, 15, 20, 25, 30, 40, 45, 50, 60] as const) {
  test(`conclui dois blocos de ${minutes} minutos no milissegundo exato`, () => {
    let id = 0;
    const s = setup(undefined, undefined, () => `custom-${++id}`, minutes);
    const start = s.state.lastObservedAt;
    for (const blockId of [1, 2]) {
      s.act({ type: blockId === 1 ? "start" : "resume" });
      for (let tick = 0; tick < minutes * 2 - 1; tick++) {
        s.advance(30_000);
        s.act({ type: "tick" });
      }
      s.advance(29_999);
      assert.equal(s.act({ type: "tick" }).status, "active");
      assert.equal(s.state.partialMs, minutes * 60_000 - 1);
      s.advance(1);
      assert.equal(s.act({ type: "tick" }).status, "confirming");
      const block = s.state.blocks[blockId - 1];
      assert.equal(block.completedAt, start + blockId * minutes * 60_000 + (blockId - 1) * 60_000);
      assert.equal(block.blockMinutes, minutes);
      assert.equal(block.blockId, `custom-${blockId + 1}`);
      s.advance(60_000);
      s.act({ type: "confirm", blockId });
      assert.equal(s.state.blocks[blockId - 1].confirmedAt, block.deadline);
    }
    assert.equal(s.state.activeMs, 2 * minutes * 60_000);
    assert.deepEqual(getDailyFocusResults(s.state), [{ date: "2026-11-04", confirmedBlocks: 2,
      confirmedSeconds: 120 * minutes, meetsTwoBlockRequirement: true }]);
  });
}

test("duração padrão e durações inválidas na criação", () => {
  const s = setup();
  s.act({ type: "start" });
  s.block();
  assert.equal(s.state.activeMs, 300_000);
  assert.equal(s.state.blocks[0].blockMinutes, undefined);
  for (const invalid of [0, 6, 35, 55, 61, -5, 5.5, NaN, Infinity, "5", null]) {
    assert.throws(() => createFocusSession(() => 0, undefined, undefined, invalid as BlockMinutes), RangeError);
  }
});

test("bloco configurado preserva suspensão, pausa, visibilidade e expiração da confirmação", () => {
  const s = setup(undefined, undefined, undefined, 10);
  s.act({ type: "start" });
  s.advance(20_000);
  s.act({ type: "visibility-lost" });
  s.advance(90_000);
  s.act({ type: "resume" });
  s.advance(30_001);
  assert.equal(s.act({ type: "tick" }).status, "paused");
  s.act({ type: "resume" });
  s.advance(-1);
  assert.equal(s.act({ type: "tick" }).status, "paused");
  assert.equal(s.state.partialMs, 20_000);
  assert.equal(s.act({ type: "resume" }).status, "paused");
  s.advance(1);
  assert.equal(s.act({ type: "resume" }).status, "active");
  for (let tick = 0; tick < 19; tick++) {
    s.advance(30_000);
    s.act({ type: "tick" });
  }
  s.advance(10_000);
  assert.equal(s.act({ type: "tick" }).status, "confirming");
  s.advance(60_001);
  s.act({ type: "confirm", blockId: 1 });
  assert.equal(s.state.blocks[0].confirmedAt, null);
});

test("virada do dia descarta o parcial e preserva a duração configurada", () => {
  const s = setup("2026-11-05T02:59:40Z", undefined, undefined, 15);
  s.act({ type: "start" });
  s.advance(19_999);
  s.act({ type: "tick" });
  s.advance(1);
  assert.equal(s.act({ type: "tick" }).status, "paused");
  assert.equal(s.state.partialMs, 0);
  s.act({ type: "resume" });
  s.block();
  assert.equal(s.state.blocks[0].blockMinutes, 15);
  assert.equal(s.state.blocks[0].date, "2026-11-05");
  assert.equal(s.state.blocks[0].startedAt, Date.parse("2026-11-05T03:00:00Z"));
  assert.equal(s.state.activeMs, 919_999);
});

test("prazo monotônico expira durante recuos repetidos e não é reaberto pela recuperação civil", () => {
  const s = setup(undefined, undefined, undefined, 10);
  s.act({ type: "start" });
  for (let i = 0; i < 19; i++) { s.advance(30_000); s.act({ type: "tick" }); }
  const completedAt = s.state.lastObservedAt + 30_000;
  const completed = transitionFocusSession(s.state, { type: "tick" }, () => completedAt, undefined, 600_000);
  const initial = Object.freeze({ ...completed, blocks: Object.freeze(completed.blocks.map(block => Object.freeze(block))) });
  const tick = (state: FocusSession, now: number, monotonic: number) =>
    transitionFocusSession(state, { type: "tick" }, () => now, undefined, monotonic);
  let state = tick(initial, completedAt - 1_000, 610_000);
  assert.deepEqual(state, tick(initial, completedAt - 1_000, 610_000));
  assert.equal(state.status, "confirming");
  assert.equal(initial.clockRecoveryAt, undefined);
  state = tick(state, completedAt - 2_000, 650_000);
  assert.equal(state.confirmationTiming?.deadline, 660_000);
  assert.strictEqual(state.blocks, initial.blocks);
  state = tick(state, completedAt - 2_000, 660_001);
  assert.equal(state.status, "paused");
  state = transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => completedAt + 1_000, undefined, 661_000);
  assert.equal(state.blocks[0].confirmedAt, null);
  assert.deepEqual(getDailyFocusResults(state), []);

  const late = transitionFocusSession(initial, { type: "confirm", blockId: 1 },
    () => completedAt + 60_001, undefined, 610_000);
  assert.equal(late.status, "paused");
  assert.equal(late.blocks[0].confirmedAt, null);
});

test("regressão sem relógio monotônico confiável não autoriza confirmar", () => {
  const s = setup();
  s.act({ type: "start" });
  s.block();
  const completedAt = s.state.blocks[0].completedAt;
  s.advance(-1_000);
  s.act({ type: "tick" });
  s.advance(2_000);
  s.act({ type: "confirm", blockId: 1 });
  assert.equal(s.state.lastObservedAt, completedAt + 1_000);
  assert.equal(s.state.blocks[0].confirmedAt, null);
  assert.deepEqual(getDailyFocusResults(s.state), []);
});

test("virada legítima encerra confirmação suspensa e o recuo posterior não a reabre", () => {
  const s = setup("2026-11-05T02:49:59Z", undefined, undefined, 10);
  s.act({ type: "start" });
  for (let i = 0; i < 19; i++) { s.advance(30_000); s.act({ type: "tick" }); }
  const completedAt = s.state.lastObservedAt + 30_000;
  let state = transitionFocusSession(s.state, { type: "tick" }, () => completedAt, undefined, 600_000);
  state = transitionFocusSession(state, { type: "tick" }, () => completedAt - 1_000, undefined, 600_500);
  assert.equal(state.status, "confirming");
  state = transitionFocusSession(state, { type: "tick" }, () => completedAt + 1_000, undefined, 601_000);
  assert.equal(state.date, "2026-11-05");
  assert.equal(state.status, "paused");
  state = transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => completedAt, undefined, 601_500);
  assert.equal(state.date, "2026-11-05");
  assert.equal(state.blocks[0].date, "2026-11-04");
  assert.equal(state.blocks[0].confirmedAt, null);
});
