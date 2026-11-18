export const BLOCK_MINUTES = [5, 10, 15, 20, 25, 30, 40, 45, 50, 60] as const;
export type BlockMinutes = (typeof BLOCK_MINUTES)[number];
export const DEFAULT_BLOCK_MINUTES = BLOCK_MINUTES[0];
export const DAILY_GOAL_BLOCKS = 2;
export const DAILY_GOAL_TIME_ZONE = "America/Sao_Paulo";

interface DailyGoalBase {
  readonly date: string;
  readonly blockMinutes: BlockMinutes;
}

export type DailyGoal = DailyGoalBase & (
  | { readonly locked: false; readonly lockedAt: null }
  | { readonly locked: true; readonly lockedAt: number }
);

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: DAILY_GOAL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

export function isBlockMinutes(value: unknown): value is BlockMinutes {
  return BLOCK_MINUTES.some(minutes => minutes === value);
}

export function isDailyGoalDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1000-01-01") return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function dailyGoalDateAt(instant: number): string {
  if (!Number.isSafeInteger(instant) || Math.abs(instant) > 8.64e15) {
    throw new RangeError("Instante inválido para a meta diária.");
  }
  const utcYear = new Date(instant).getUTCFullYear();
  if (utcYear < 1000 || utcYear > 10000) throw new RangeError("Data fora do intervalo das metas diárias.");
  const date = dateFormatter.format(instant);
  if (!isDailyGoalDate(date)) throw new RangeError("Data fora do intervalo das metas diárias.");
  return date;
}

export function dailyGoalTotalMinutes(blockMinutes: BlockMinutes): number {
  if (!isBlockMinutes(blockMinutes)) throw new RangeError("Duração de bloco inválida.");
  return DAILY_GOAL_BLOCKS * blockMinutes;
}

export function defaultDailyGoal(date: string): DailyGoal {
  if (!isDailyGoalDate(date)) throw new RangeError("Data inválida para a meta diária.");
  return { date, blockMinutes: DEFAULT_BLOCK_MINUTES, locked: false, lockedAt: null };
}
