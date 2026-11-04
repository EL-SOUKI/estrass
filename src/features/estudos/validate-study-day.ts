import type { FocusBlock, FocusSession } from "./focus-session";

export interface StudyDayInput {
  date: string;
  sessions: readonly FocusSession[];
  /** Instante de referência injetado, em milissegundos; nunca lê o relógio global. */
  now: number;
  timeZone: string;
}

export interface StudyDayResult {
  date: string;
  confirmedBlocks: number;
  confirmedSeconds: number;
  validated: boolean;
}

function validDate(date: string): boolean {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && !date.startsWith("0000-")
    && Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

/**
 * Consome somente blocos do motor, nunca activeMs ou registros do calendário.
 * O contrato atual garante 300s por bloco e prazo de 60s para confirmação.
 * Sem ID global, conclusões no mesmo instante contam uma vez, mesmo com outro ID.
 * Tipos estruturais não autenticam origem: o chamador deve fornecer sessões confiáveis.
 * Sessões de outros fusos são ignoradas para não reinterpretar suas datas civis.
 */
export function validateStudyDay({ date, sessions, now, timeZone }: StudyDayInput): StudyDayResult {
  if (!validDate(date)) throw new RangeError("date deve ser uma data válida em YYYY-MM-DD");
  if (!timestamp(now)) throw new RangeError("Instante de referência inválido");
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const dateAt = (instant: number) => formatter.format(instant);
  const completions = new Set<number>();

  if (date <= dateAt(now) && Array.isArray(sessions)) {
    for (const session of sessions) {
      if (!session || session.timeZone !== timeZone || !Array.isArray(session.blocks)) continue;
      const ids = new Set<number>();
      for (const block of session.blocks as readonly FocusBlock[]) {
        if (!block || !Number.isSafeInteger(block.id) || block.id < 1
          || block.date !== date || !timestamp(block.completedAt)
          || !timestamp(block.deadline) || !timestamp(block.confirmedAt)
          || block.deadline !== block.completedAt + 60_000
          || block.confirmedAt < block.completedAt || block.confirmedAt > block.deadline
          || block.confirmedAt > now || dateAt(block.completedAt) !== date
          || dateAt(block.confirmedAt) !== date || ids.has(block.id)) continue;
        ids.add(block.id);
        completions.add(block.completedAt);
      }
    }
  }

  const confirmedBlocks = completions.size;
  return { date, confirmedBlocks, confirmedSeconds: confirmedBlocks * 300, validated: confirmedBlocks >= 2 };
}
