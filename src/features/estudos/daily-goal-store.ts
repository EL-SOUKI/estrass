import { ACTIVITY_LOCK_NAME, readActivities, resolveGoalForActivities, type ActivityLockCoordinator, type ActivityStorage } from "./activity-store";
import {
  DAILY_GOAL_TIME_ZONE, DEFAULT_BLOCK_MINUTES, dailyGoalDateAt, defaultDailyGoal, isBlockMinutes, isDailyGoalDate, type BlockMinutes, type DailyGoal,
} from "./daily-goal";

import { DAILY_GOAL_STORAGE_KEY, readGoalHistory, toDailyGoal, type ReadError } from "./daily-goal-reader";

export { DAILY_GOAL_STORAGE_KEY, readDailyGoal, type DailyGoalReadResult } from "./daily-goal-reader";

type WriteError = ReadError | "invalid-duration" | "invalid-clock" | "past-date" | "future-date"
  | "clock-reversed" | "locked" | "conflict" | "incompatible-evidence" | "activities-unavailable" | "write-failed" | "lock-unavailable" | "lock-failed";

type Failure<ErrorCode> = { readonly ok: false; readonly error: ErrorCode };
export type DailyGoalWriteResult = Failure<WriteError>
  | { readonly ok: true; readonly goal: DailyGoal };

export interface DailyGoalWriteOptions {
  clock?: () => number;
  coordinator?: ActivityLockCoordinator | null;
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

      const result = readGoalHistory(storage);
      if (!result.ok) return result;
      const { envelope, goals } = result.history;
      // Uma data posterior já gravada impede reabrir um dia por regressão do relógio.
      if (Object.keys(goals).some(savedDate => savedDate > today)) return { ok: false, error: "clock-reversed" };

      const record = goals[date];
      const current = record ? toDailyGoal(date, record) : defaultDailyGoal(date);
      if (action === "select" && current.locked) return { ok: false, error: "locked" };

      const history = readActivities(storage);
      if (!history.ok) return { ok: false, error: "activities-unavailable" };
      const effective = resolveGoalForActivities(current, history.evidence);
      if (action === "lock" && blockMinutes !== effective.blockMinutes) return { ok: false, error: "conflict" };
      if (history.evidence.some(({ timeZone, block }) => timeZone === DAILY_GOAL_TIME_ZONE
        && block.date === date && (block.blockMinutes ?? DEFAULT_BLOCK_MINUTES) !== blockMinutes)) {
        return { ok: false, error: "incompatible-evidence" };
      }
      if (current.locked || (action === "select" && record && blockMinutes === current.blockMinutes)) {
        return { ok: true, goal: current };
      }

      // Na primeira gravação compatível, uma seleção antiga desbloqueada pode
      // ser substituída pela duração v1. Leituras preservam o registro bruto.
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
