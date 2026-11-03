export const STORAGE_KEY = "juh:calendario:v1";

export const categories = [
  { value: "estudou", label: "Estudou", symbol: "✓" },
  { value: "procrastinou", label: "Procrastinou", symbol: "!" },
  { value: "descansou", label: "Descansou", symbol: "☾" },
] as const;

export type StudyStatus = (typeof categories)[number]["value"];
export type StudyRecords = Record<string, StudyStatus>;

export function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function isValidDateKey(key: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const [year, month, day] = key.split("-").map(Number);
  if (year < 1000 || year > 9999) return false;
  return dateKey(new Date(year, month - 1, day)) === key;
}

export function parseRecords(raw: string | null): { records: StudyRecords; invalid: boolean } {
  if (raw === null) return { records: {}, invalid: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { records: {}, invalid: true };
    }
    const records: StudyRecords = {};
    let invalid = false;
    for (const [key, value] of Object.entries(parsed)) {
      if (isValidDateKey(key) && categories.some((category) => category.value === value)) {
        records[key] = value as StudyStatus;
      } else {
        invalid = true;
      }
    }
    return { records, invalid };
  } catch {
    return { records: {}, invalid: true };
  }
}

export function monthCounts(records: StudyRecords, month: Date): Record<StudyStatus, number> {
  const prefix = dateKey(month).slice(0, 7);
  const counts = { estudou: 0, procrastinou: 0, descansou: 0 };
  for (const [key, status] of Object.entries(records)) {
    if (key.startsWith(`${prefix}-`)) counts[status]++;
  }
  return counts;
}
