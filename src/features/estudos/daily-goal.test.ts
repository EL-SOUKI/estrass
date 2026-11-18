import assert from "node:assert/strict";
import { test } from "node:test";

const path = "./daily-goal.ts";
const { BLOCK_MINUTES, isBlockMinutes, dailyGoalTotalMinutes, defaultDailyGoal, dailyGoalDateAt, isDailyGoalDate }:
  typeof import("./daily-goal") = await import(path);

test("aceita as dez durações e calcula o total de dois blocos", () => {
  assert.deepEqual(BLOCK_MINUTES, [5, 10, 15, 20, 25, 30, 40, 45, 50, 60]);
  for (const minutes of BLOCK_MINUTES) {
    assert.equal(isBlockMinutes(minutes), true);
    assert.equal(dailyGoalTotalMinutes(minutes), minutes * 2);
  }
});

test("rejeita durações não autorizadas em tempo de execução", () => {
  for (const minutes of [35, 55, 0, -5, 65, 5.5, "5", NaN, Infinity, null]) {
    assert.equal(isBlockMinutes(minutes), false);
  }
  // @ts-expect-error Simula uma chamada JavaScript com duração inválida.
  assert.throws(() => dailyGoalTotalMinutes(35), RangeError);
});

test("a meta padrão começa desbloqueada com blocos de cinco minutos", () => {
  assert.deepEqual(defaultDailyGoal("2026-11-18"), {
    date: "2026-11-18", blockMinutes: 5, locked: false, lockedAt: null,
  });
});

test("valida a data civil e usa a meia-noite de São Paulo", () => {
  assert.equal(isDailyGoalDate("2024-02-29"), true);
  for (const date of ["2026-02-29", "2026-11-31", "0000-01-01", "2026-1-01", null]) {
    assert.equal(isDailyGoalDate(date), false);
  }
  assert.equal(dailyGoalDateAt(Date.parse("2026-11-19T02:59:59.999Z")), "2026-11-18");
  assert.equal(dailyGoalDateAt(Date.parse("2026-11-19T03:00:00Z")), "2026-11-19");
  assert.throws(() => dailyGoalDateAt(NaN), RangeError);
  assert.throws(() => defaultDailyGoal("2026-02-29"), RangeError);
});
