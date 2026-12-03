import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { presentDashboard } from "./dashboard-presentation.ts";

test("dashboard começa carregando, sem publicar zeros antes da leitura", () => {
  const { journey, weeklyTime, streak } = presentDashboard(null);
  assert.equal(journey.status, "Carregando…");
  assert.equal(weeklyTime.value, "—");
  assert.equal(streak.value, "—");
});

test("histórico vazio exibe zeros reais e direciona ao primeiro estudo", () => {
  const { journey, weeklyTime, streak } = presentDashboard({
    historyAvailability: "empty",
    weeklySeconds: 0,
    streak: { currentStreak: 0, longestStreak: 0 },
  });
  assert.equal(journey.status, "Histórico vazio");
  assert.equal(journey.action?.href, "/estudos");
  assert.equal(weeklyTime.value, "0");
  assert.equal(streak.value, "0");
});

test("histórico válido exibe o tempo sem arredondamento e o streak atual", () => {
  const { journey, weeklyTime, streak } = presentDashboard({
    historyAvailability: "valid",
    weeklySeconds: 3900,
    streak: { currentStreak: 1, longestStreak: 4 },
  });
  assert.equal(journey.action?.href, "/calendario");
  assert.deepEqual([weeklyTime.value, weeklyTime.unit], ["1", "h 5 min"]);
  assert.deepEqual([streak.value, streak.unit], ["1", "dia"]);
});

test("sem crédito nesta semana, histórico válido continua registrado na jornada", () => {
  const { journey, weeklyTime } = presentDashboard({
    historyAvailability: "valid",
    weeklySeconds: 0,
    streak: { currentStreak: 0, longestStreak: 3 },
  });
  assert.equal(journey.status, "Histórico registrado");
  assert.equal(weeklyTime.value, "0");
});

for (const [availability, status] of [
  ["partial", "Histórico parcial"],
  ["unavailable", "Histórico indisponível"],
] as const) {
  test(`dashboard distingue ${status.toLowerCase()} e omite os dois totais`, () => {
    const { journey, weeklyTime, streak } = presentDashboard({
      historyAvailability: availability,
      weeklySeconds: null,
      streak: null,
    });
    assert.equal(journey.status, status);
    assert.equal(weeklyTime.value, "—");
    assert.equal(streak.value, "—");
  });
}

for (const [historyAvailability, seconds, expected] of [
  ["empty", 0, "0"],
  ["valid", 300, "5"],
] as const) {
  test(`falha nos descansos preserva o painel e o tempo do histórico ${historyAvailability}`, () => {
    const { journey, weeklyTime, streak } = presentDashboard({
      historyAvailability,
      weeklySeconds: seconds,
      streak: null,
    });
    assert.equal(journey.action?.href, historyAvailability === "empty" ? "/estudos" : "/calendario");
    assert.deepEqual([weeklyTime.value, weeklyTime.unit], [expected, "min"]);
    assert.equal(streak.value, "—");
    assert.match(streak.description, /descansos/i);
  });
}
