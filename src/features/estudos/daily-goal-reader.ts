// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { dailyGoalDateAt, defaultDailyGoal, isBlockMinutes, isDailyGoalDate, type BlockMinutes, type DailyGoal } from "./daily-goal.ts";

export const DAILY_GOAL_STORAGE_KEY = "juh:metas-diarias:v1";
export type ReadError = "invalid-date" | "read-failed" | "invalid-data" | "unsupported-version";
type Failure<ErrorCode> = { readonly ok: false; readonly error: ErrorCode };
export type DailyGoalReadResult = Failure<ReadError>
  | { readonly ok: true; readonly source: "default" | "stored"; readonly goal: DailyGoal };

type StoredGoal = Record<string, unknown> & { blockMinutes: BlockMinutes; lockedAt: number | null };
export type DailyGoalRecords = Record<string, StoredGoal>;

interface GoalHistory {
  envelope: Record<string, unknown>;
  goals: DailyGoalRecords;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readGoalHistory(storage: { getItem(key: string): string | null }): Failure<ReadError> | { ok: true; history: GoalHistory } {
  let raw: string | null;
  try { raw = storage.getItem(DAILY_GOAL_STORAGE_KEY); }
  catch { return { ok: false, error: "read-failed" }; }
  if (raw === null) return { ok: true, history: { envelope: { version: 1 }, goals: {} } };

  try {
    const envelope: unknown = JSON.parse(raw);
    if (!isObject(envelope) || !Number.isSafeInteger(envelope.version)) return { ok: false, error: "invalid-data" };
    if (envelope.version !== 1) return { ok: false, error: "unsupported-version" };
    if (!isObject(envelope.goals)) return { ok: false, error: "invalid-data" };

    const goals: GoalHistory["goals"] = {};
    for (const [date, record] of Object.entries(envelope.goals)) {
      if (!isDailyGoalDate(date) || !isObject(record) || !isBlockMinutes(record.blockMinutes)) {
        return { ok: false, error: "invalid-data" };
      }
      const { blockMinutes, lockedAt } = record;
      if (lockedAt !== null && (typeof lockedAt !== "number" || dailyGoalDateAt(lockedAt) !== date)) {
        return { ok: false, error: "invalid-data" };
      }
      goals[date] = { ...record, blockMinutes, lockedAt };
    }
    return { ok: true, history: { envelope, goals } };
  } catch {
    return { ok: false, error: "invalid-data" };
  }
}

export function toDailyGoal(date: string, record: StoredGoal): DailyGoal {
  const { blockMinutes, lockedAt } = record;
  return lockedAt === null
    ? { date, blockMinutes, locked: false, lockedAt }
    : { date, blockMinutes, locked: true, lockedAt };
}

export function projectDailyGoalRecord(date: string, record?: StoredGoal): Extract<DailyGoalReadResult, { ok: true }> {
  return record ? { ok: true, source: "stored", goal: toDailyGoal(date, record) }
    : { ok: true, source: "default", goal: defaultDailyGoal(date) };
}

/** A consulta por data e o mapa de metas usam a mesma leitura da operação. */
export function createDailyGoalSnapshot(storage: { getItem(key: string): string | null }) {
  let history: ReturnType<typeof readGoalHistory> | undefined;
  const read = () => history ??= readGoalHistory(storage);
  const goals = new Map<string, DailyGoalReadResult>();
  function lookup(date: string): DailyGoalReadResult {
    const cached = goals.get(date);
    if (cached) return cached;
    if (!isDailyGoalDate(date)) return { ok: false, error: "invalid-date" };
    const snapshot = read();
    if (!snapshot.ok) return snapshot;
    const result = projectDailyGoalRecord(date, snapshot.history.goals[date]);
    goals.set(date, result);
    return result;
  }
  return { read, lookup };
}

/** Cada operação cria sua própria consulta e lê o envelope na primeira data válida. */
export function createDailyGoalLookup(storage: { getItem(key: string): string | null }) {
  return createDailyGoalSnapshot(storage).lookup;
}

/** Uma ausência confirmada retorna o padrão sem gravá-lo. Erros de leitura são explícitos. */
export function readDailyGoal(storage: { getItem(key: string): string | null }, date: string): DailyGoalReadResult {
  return createDailyGoalLookup(storage)(date);
}
