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

// Aceita UUIDs e geradores injetados, sem normalizar identidades diferentes.
function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\s\p{Cc}]/u.test(value);
}

interface ModernEvidence {
  sessionId: string;
  fingerprint: string;
  completedAt: number;
  conflicted: boolean;
}

/**
 * Consome somente blocos do motor, nunca activeMs ou registros do calendário.
 * O contrato atual garante 300s por bloco e prazo de 60s para confirmação.
 * Modernos usam sessionId/blockId; ambos ausentes mantêm a regra por completedAt.
 * Identificadores incompletos/malformados não viram evidência legada.
 * Entre candidatos temporalmente válidos, um blockId com sessão ou dados diferentes
 * é contraditório e perde todo crédito, independentemente da ordem dos snapshots.
 * O ID numérico continua local; alterá-lo não cria outra identidade global.
 * Legados no instante de um moderno não somam crédito, inclusive em conflitos.
 * Sem identidade histórica, é impossível distinguir cópia de outro bloco nesse
 * instante: prefere-se subcontagem a conceder crédito duplicado.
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
  const modern = new Map<string, ModernEvidence>();
  const modernCompletions = new Set<number>();
  const localIdentities = new Map<string, string>();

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
        if (session.sessionId === undefined && block.blockId === undefined) {
          completions.add(block.completedAt);
          continue;
        }
        if (!validId(session.sessionId) || !validId(block.blockId)) continue;

        modernCompletions.add(block.completedAt);
        const fingerprint = JSON.stringify([block.date, block.completedAt, block.deadline, block.confirmedAt]);
        const existing = modern.get(block.blockId);
        if (existing) {
          if (existing.sessionId !== session.sessionId || existing.fingerprint !== fingerprint) {
            existing.conflicted = true;
          }
        } else {
          modern.set(block.blockId, {
            sessionId: session.sessionId, fingerprint, completedAt: block.completedAt, conflicted: false,
          });
        }
        // Um mesmo slot local de uma sessão não pode virar dois blocos globais
        // em snapshots diferentes. Cópias com id local alterado não somam crédito.
        const localKey = JSON.stringify([session.sessionId, block.id]);
        const previousBlockId = localIdentities.get(localKey);
        if (previousBlockId !== undefined && previousBlockId !== block.blockId) {
          modern.get(previousBlockId)!.conflicted = true;
          modern.get(block.blockId)!.conflicted = true;
        } else {
          localIdentities.set(localKey, block.blockId);
        }
      }
    }
  }

  const confirmedBlocks = [...modern.values()].filter(record => !record.conflicted).length
    + [...completions].filter(completedAt => !modernCompletions.has(completedAt)).length;
  return { date, confirmedBlocks, confirmedSeconds: confirmedBlocks * 300, validated: confirmedBlocks >= 2 };
}
