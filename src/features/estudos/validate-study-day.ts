// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { DAILY_GOAL_BLOCKS, DAILY_GOAL_TIME_ZONE, DEFAULT_BLOCK_MINUTES, isBlockMinutes, type BlockMinutes, type DailyGoal } from "./daily-goal.ts";
import type { FocusBlock, FocusSession } from "./focus-session";
import type { StudyHistoryAvailability } from "./activity-store";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { CONFIRMATION_MS } from "./focus-session.ts";

export interface StudyDayInput {
  date: string;
  sessions: readonly FocusSession[];
  /** Instante de referência injetado, em milissegundos; nunca lê o relógio global. */
  now: number;
  timeZone: string;
  goal?: Pick<DailyGoal, "date" | "blockMinutes">;
}

export interface StudyDayResult {
  date: string;
  confirmedBlocks: number;
  confirmedSeconds: number;
  validated: boolean;
}

export function projectStudyDay(input: StudyDayInput, availability: StudyHistoryAvailability): StudyDayResult {
  if (availability === "unavailable") {
    return { date: input.date, confirmedBlocks: 0, confirmedSeconds: 0, validated: false };
  }
  const result = validateStudyDay(input);
  if (availability === "partial") result.validated = false;
  return result;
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
  blockMinutes: BlockMinutes;
  startedAt?: number;
  conflicted: boolean;
}

/**
 * Consome somente blocos do motor, nunca activeMs ou registros do calendário.
 * O bloco precisa ter a duração da meta e ser confirmado em até 60s.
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
export function validateStudyDay({ date, sessions, now, timeZone, goal }: StudyDayInput): StudyDayResult {
  if (!validDate(date)) throw new RangeError("date deve ser uma data válida em YYYY-MM-DD");
  if (!timestamp(now)) throw new RangeError("Instante de referência inválido");
  if (goal !== undefined && (goal?.date !== date || !isBlockMinutes(goal.blockMinutes)
    || timeZone !== DAILY_GOAL_TIME_ZONE)) throw new RangeError("Meta diária inválida para a data ou fuso.");
  const targetMinutes = goal?.blockMinutes ?? DEFAULT_BLOCK_MINUTES;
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
        const blockMinutes = block?.blockMinutes === undefined ? DEFAULT_BLOCK_MINUTES : block.blockMinutes;
        if (!block || !isBlockMinutes(blockMinutes)
          || (session.blockMinutes !== undefined && session.blockMinutes !== blockMinutes)
          || !Number.isSafeInteger(block.id) || block.id < 1
          || block.date !== date || !timestamp(block.completedAt)
          || !timestamp(block.deadline) || !timestamp(block.confirmedAt)
          || block.deadline !== block.completedAt + CONFIRMATION_MS
          || block.confirmedAt < block.completedAt || block.confirmedAt > block.deadline
          || block.confirmedAt > now || dateAt(block.completedAt) !== date
          || dateAt(block.confirmedAt) !== date || ids.has(block.id)) continue;
        if (block.blockMinutes !== undefined && (!timestamp(block.startedAt)
          || block.startedAt > block.completedAt || dateAt(block.startedAt) !== date)) continue;
        ids.add(block.id);
        if (session.sessionId === undefined && block.blockId === undefined) {
          if (block.blockMinutes === undefined && targetMinutes === DEFAULT_BLOCK_MINUTES) completions.add(block.completedAt);
          continue;
        }
        if (!validId(session.sessionId) || !validId(block.blockId)) continue;

        modernCompletions.add(block.completedAt);
        const fingerprint = JSON.stringify([block.date, block.completedAt, block.deadline, block.confirmedAt, blockMinutes]);
        const existing = modern.get(block.blockId);
        if (existing) {
          if (existing.sessionId !== session.sessionId || existing.fingerprint !== fingerprint
            || (existing.startedAt !== undefined && block.startedAt !== undefined && existing.startedAt !== block.startedAt)) {
            existing.conflicted = true;
          }
          existing.startedAt ??= block.startedAt;
        } else {
          modern.set(block.blockId, {
            sessionId: session.sessionId, fingerprint, blockMinutes, startedAt: block.startedAt, conflicted: false,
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

  const confirmedBlocks = [...modern.values()].filter(record => !record.conflicted && record.blockMinutes === targetMinutes).length
    + [...completions].filter(completedAt => !modernCompletions.has(completedAt)).length;
  return { date, confirmedBlocks, confirmedSeconds: confirmedBlocks * targetMinutes * 60, validated: confirmedBlocks >= DAILY_GOAL_BLOCKS };
}
