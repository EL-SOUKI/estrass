import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreakInput, StreakResult } from "./calculate-streak";

// Caminho dinâmico permite executar TypeScript nativo sem alterar o tsconfig.
const modulePath = "./calculate-streak.ts";
const { calculateStreak }: typeof import("./calculate-streak") = await import(modulePath);

const cases: [string, readonly string[], readonly string[], string, number, number][] = [
  ["sem registros", [], [], "2026-11-04", 0, 0],
  ["estudo hoje", ["2026-11-04"], [], "2026-11-04", 1, 1],
  ["hoje aberto preserva ontem", ["2026-11-03"], [], "2026-11-04", 1, 1],
  ["dia passado sem evidência encerra", ["2026-11-02"], [], "2026-11-04", 0, 1],
  ["estudos consecutivos", ["2026-11-02", "2026-11-03", "2026-11-04"], [], "2026-11-04", 3, 3],
  ["descanso preserva sem somar", ["2026-11-02", "2026-11-04"], ["2026-11-03"], "2026-11-04", 2, 2],
  ["descanso ontem e hoje aberto", ["2026-11-02"], ["2026-11-03"], "2026-11-04", 1, 1],
  ["descanso hoje preserva", ["2026-11-03"], ["2026-11-04"], "2026-11-04", 1, 1],
  ["descansos isolados não criam streak", [], ["2026-11-03", "2026-11-04"], "2026-11-04", 0, 0],
  ["segundo descanso semanal interrompe", ["2026-11-02", "2026-11-04", "2026-11-06"], ["2026-11-03", "2026-11-05"], "2026-11-06", 1, 2],
  ["domingo e segunda permitem dois descansos", ["2026-11-07", "2026-11-10"], ["2026-11-08", "2026-11-09"], "2026-11-10", 2, 2],
  ["domingo pertence à semana anterior", ["2026-11-04", "2026-11-06", "2026-11-07"], ["2026-11-05", "2026-11-08"], "2026-11-08", 0, 3],
  ["ano novo não reinicia cota ISO", ["2020-12-30", "2021-01-01", "2021-01-03"], ["2020-12-31", "2021-01-02"], "2021-01-03", 1, 2],
  ["virada do mês", ["2026-04-30", "2026-05-01"], [], "2026-05-01", 2, 2],
  ["virada do ano", ["2025-12-31", "2026-01-01"], [], "2026-01-01", 2, 2],
  ["ano bissexto", ["2024-02-28", "2024-02-29", "2024-03-01"], [], "2024-03-01", 3, 3],
  ["século não bissexto", ["1900-02-28", "1900-02-29", "1900-03-01"], [], "1900-03-01", 2, 2],
  ["século divisível por 400", ["2000-02-28", "2000-02-29", "2000-03-01"], [], "2000-03-01", 3, 3],
  ["duplicatas e ordem", ["2026-11-04", "2026-11-02", "2026-11-04"], ["2026-11-03", "2026-11-03"], "2026-11-04", 2, 2],
  ["estudo tem prioridade e não consome descanso", ["2026-11-02", "2026-11-03", "2026-11-05"], ["2026-11-03", "2026-11-04"], "2026-11-05", 3, 3],
  ["futuro não conta", ["2026-11-03", "2026-11-05", "2026-11-06"], ["2026-11-04", "2026-11-07"], "2026-11-03", 1, 1],
  ["maior histórico independente do atual", ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-05"], [], "2026-11-05", 1, 3],
  ["maior histórico após sequência encerrada", ["2026-11-01", "2026-11-02"], [], "2026-11-05", 0, 2],
  ["datas inválidas ignoradas", ["", "2026-2-01", "2026-02-30", "0000-01-01", "2026-13-01", "2026-11-04T00:00:00Z", "2026-11-03"], ["2026-11-32"], "2026-11-04", 1, 1],
  ["horário de verão não muda dias", ["2026-03-07", "2026-03-08", "2026-03-09"], [], "2026-03-09", 3, 3],
  ["descanso antes de estudo não cria crédito", ["2026-11-03", "2026-11-05"], ["2026-11-02", "2026-11-04"], "2026-11-05", 1, 1],
];

for (const [name, validatedStudyDates, plannedRestDates, today, currentStreak, longestStreak] of cases) {
  test(name, () => {
    const expected: StreakResult = { currentStreak, longestStreak };
    assert.deepEqual(calculateStreak({ validatedStudyDates, plannedRestDates, today }), expected);
  });
}

test("data atual inválida é rejeitada", () => {
  for (const today of ["", "2026-02-29", "2026-11-04T00:00:00-03:00", "0000-01-01"]) {
    assert.throws(() => calculateStreak({ validatedStudyDates: [], plannedRestDates: [], today }), RangeError);
  }
});

test("não altera entradas e produz resultado determinístico", () => {
  const input: StreakInput = Object.freeze({
    validatedStudyDates: Object.freeze(["2026-11-04", "2026-11-02"]),
    plannedRestDates: Object.freeze(["2026-11-03"]),
    today: "2026-11-04",
  });
  assert.deepEqual(calculateStreak(input), { currentStreak: 2, longestStreak: 2 });
  assert.deepEqual(calculateStreak(input), calculateStreak(input));
});

test("registros manuais legados não concedem streak", () => {
  const legacyRecords = { "2026-11-03": "estudou", "2026-11-04": "estudou" };
  assert.deepEqual(calculateStreak({
    validatedStudyDates: [], plannedRestDates: [], today: "2026-11-04", ...legacyRecords,
  }), { currentStreak: 0, longestStreak: 0 });
});
