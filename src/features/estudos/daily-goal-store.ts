import { ACTIVITY_LOCK_NAME, type ActivityLockCoordinator, type ActivityStorage } from "./activity-store";
import {
  dailyGoalDateAt, defaultDailyGoal, isBlockMinutes, isDailyGoalDate, type BlockMinutes, type DailyGoal,
} from "./daily-goal";

export const DAILY_GOAL_STORAGE_KEY = "juh:metas-diarias:v1";

type ReadError = "invalid-date" | "read-failed" | "invalid-data" | "unsupported-version";
type WriteError = ReadError | "invalid-duration" | "invalid-clock" | "past-date" | "future-date"
  | "clock-reversed" | "locked" | "conflict" | "write-failed" | "lock-unavailable" | "lock-failed";

type Failure<ErrorCode> = { readonly ok: false; readonly error: ErrorCode };
export type DailyGoalReadResult = Failure<ReadError>
  | { readonly ok: true; readonly source: "default" | "stored"; readonly goal: DailyGoal };
export type DailyGoalWriteResult = Failure<WriteError>
  | { readonly ok: true; readonly goal: DailyGoal };

export interface DailyGoalWriteOptions {
  clock?: () => number;
  coordinator?: ActivityLockCoordinator | null;
}

type StoredGoal = Record<string, unknown> & { blockMinutes: BlockMinutes; lockedAt: number | null };

interface GoalHistory {
  envelope: Record<string, unknown>;
  goals: Record<string, StoredGoal>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readHistory(storage: Pick<ActivityStorage, "getItem">): Failure<ReadError> | { ok: true; history: GoalHistory } {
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

function toDailyGoal(date: string, record: StoredGoal): DailyGoal {
  const { blockMinutes, lockedAt } = record;
  return lockedAt === null
    ? { date, blockMinutes, locked: false, lockedAt }
    : { date, blockMinutes, locked: true, lockedAt };
}

/** Uma ausência confirmada retorna o padrão sem gravá-lo. Erros de leitura são explícitos. */
export function readDailyGoal(storage: Pick<ActivityStorage, "getItem">, date: string): DailyGoalReadResult {
  if (!isDailyGoalDate(date)) return { ok: false, error: "invalid-date" };
  const result = readHistory(storage);
  if (!result.ok) return result;
  const record = result.history.goals[date];
  return record
    ? { ok: true, source: "stored", goal: toDailyGoal(date, record) }
    : { ok: true, source: "default", goal: defaultDailyGoal(date) };
}

async function writeDailyGoal(
  storage: ActivityStorage, date: string, blockMinutes: BlockMinutes, action: "select" | "lock",
  { clock = Date.now, coordinator }: DailyGoalWriteOptions,
): Promise<DailyGoalWriteResult> {
  try {
    const locks = coordinator === undefined
      ? (typeof navigator === "undefined" ? undefined : navigator.locks)
      : coordinator;
    if (!locks) return { ok: false, error: "lock-unavailable" };

    return await locks.request<DailyGoalWriteResult>(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => {
      if (!isDailyGoalDate(date)) return { ok: false, error: "invalid-date" };
      if (!isBlockMinutes(blockMinutes)) return { ok: false, error: "invalid-duration" };
      let now: number;
      let today: string;
      try {
        now = clock();
        today = dailyGoalDateAt(now);
      } catch {
        return { ok: false, error: "invalid-clock" };
      }
      if (date < today) return { ok: false, error: "past-date" };
      if (date > today) return { ok: false, error: "future-date" };

      const result = readHistory(storage);
      if (!result.ok) return result;
      const { envelope, goals } = result.history;
      // Uma data posterior já gravada impede reabrir um dia por regressão do relógio.
      if (Object.keys(goals).some(savedDate => savedDate > today)) return { ok: false, error: "clock-reversed" };

      const record = goals[date];
      const current = record ? toDailyGoal(date, record) : defaultDailyGoal(date);
      if (action === "lock" && blockMinutes !== current.blockMinutes) return { ok: false, error: "conflict" };
      if (current.locked) {
        return action === "lock" ? { ok: true, goal: current } : { ok: false, error: "locked" };
      }
      if (action === "select" && record && blockMinutes === current.blockMinutes) return { ok: true, goal: current };

      const next = { ...record, blockMinutes, lockedAt: action === "lock" ? now : null };
      try {
        storage.setItem(DAILY_GOAL_STORAGE_KEY, JSON.stringify({ ...envelope, goals: { ...goals, [date]: next } }));
      } catch {
        return { ok: false, error: "write-failed" };
      }
      return { ok: true, goal: toDailyGoal(date, next) };
    });
  } catch {
    return { ok: false, error: "lock-failed" };
  }
}

export function selectDailyGoal(
  storage: ActivityStorage, date: string, blockMinutes: BlockMinutes, options: DailyGoalWriteOptions = {},
): Promise<DailyGoalWriteResult> {
  return writeDailyGoal(storage, date, blockMinutes, "select", options);
}

/** Bloqueia a seleção esperada, ou o padrão quando a data ainda não tem registro. */
export function lockDailyGoal(
  storage: ActivityStorage, date: string, blockMinutes: BlockMinutes, options: DailyGoalWriteOptions = {},
): Promise<DailyGoalWriteResult> {
  return writeDailyGoal(storage, date, blockMinutes, "lock", options);
}
