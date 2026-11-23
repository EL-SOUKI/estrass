import { ACTIVITY_LOCK_NAME, type ActivityLockCoordinator, type ActivityStorage } from "../estudos/activity-store";
import { CALENDAR_TIME_ZONE, readCalendarActivities, studyDate, validCivilDate, validateCalendarStudy } from "./calendar-day";

/** Nova chave: nunca migra nem reescreve juh:calendario:v1. */
export const REST_STORAGE_KEY = "juh:descansos-planejados:v1";
interface RestEvent { readonly date: string; readonly at: number; readonly type: "plan" | "cancel" }
export interface RestResult {
  readonly ok: boolean;
  readonly dates: readonly string[];
  readonly error?: "read-failed" | "invalid-data" | "unsupported-version" | "invalid-input"
    | "past-date" | "studied" | "activities-unavailable" | "clock-reversed" | "write-failed"
    | "conflict" | "lock-unavailable" | "lock-failed";
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function decode(raw: string | null, now: number): { result: RestResult; envelope?: Record<string, unknown>; events?: RestEvent[] } {
  if (raw === null) return { result: { ok: true, dates: [] }, envelope: { version: 1, events: [] }, events: [] };
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return { result: { ok: false, dates: [], error: "invalid-data" } }; }
  if (!object(data)) return { result: { ok: false, dates: [], error: "invalid-data" } };
  if (data.version !== 1) return { result: { ok: false, dates: [], error: "unsupported-version" } };
  if (!Array.isArray(data.events)) return { result: { ok: false, dates: [], error: "invalid-data" } };
  const dates = new Set<string>();
  let last = -Infinity;
  for (const event of data.events) {
    if (!object(event) || typeof event.date !== "string" || !validCivilDate(event.date)
      || typeof event.at !== "number" || !Number.isFinite(event.at) || Math.abs(event.at) > 8.64e15
      || event.at < last || (event.type !== "plan" && event.type !== "cancel") || studyDate(event.at) > event.date) {
      return { result: { ok: false, dates: [], error: "invalid-data" } };
    }
    last = event.at;
    if (event.at <= now) {
      if (event.type === "plan") dates.add(event.date);
      else dates.delete(event.date);
    }
  }
  return { result: { ok: true, dates: [...dates].sort() }, envelope: data, events: data.events as RestEvent[] };
}
export function readRestPlans(storage: ActivityStorage, now: number): RestResult {
  try { return decode(storage.getItem(REST_STORAGE_KEY), now).result; }
  catch { return { ok: false, dates: [], error: "read-failed" }; }
}

/** Journal append-only de solicitações, sem comprovação externa do relógio local.
 * Sem Web Locks a escrita falha explicitamente. Compartilha o lock das evidências
 * para revalidar estudo e descanso dentro da mesma seção crítica. Versões antigas
 * e escritores que ignorem o lock não estão protegidos. Nenhuma API na importação.
 * Não limita quantos descansos podem ser planejados: a preservação da sequência
 * continua limitada pelo motor de streak, que não é alterado por este módulo. */
export async function changeRestPlan(storage: ActivityStorage, date: string, action: "plan" | "cancel",
  clock: () => number = Date.now, coordinator?: ActivityLockCoordinator | null): Promise<RestResult> {
  try {
    const locks = coordinator === undefined ? (typeof navigator !== "undefined" ? navigator.locks : undefined) : coordinator;
    if (!locks) return { ok: false, dates: [], error: "lock-unavailable" };
    return await locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => {
      const now = clock(); // Data verificada DEPOIS de adquirir: pode ter virado o dia na fila.
      if (!Number.isFinite(now) || Math.abs(now) > 8.64e15 || !validCivilDate(date)
        || (action !== "plan" && action !== "cancel")) return { ok: false, dates: [], error: "invalid-input" };
      let raw: string | null;
      try { raw = storage.getItem(REST_STORAGE_KEY); } catch { return { ok: false, dates: [], error: "read-failed" }; }
      const decoded = decode(raw, now);
      const current = decoded.result;
      if (!current.ok) return current;
      const fail = (error: NonNullable<RestResult["error"]>): RestResult => ({ ...current, ok: false, error });
      if (date < studyDate(now)) return fail("past-date");
      if ((decoded.events!.at(-1)?.at ?? -Infinity) > now) return fail("clock-reversed");
      if (action === "plan") {
        const activities = readCalendarActivities(storage);
        if (!activities.ok) return fail("activities-unavailable");
        if (activities.evidence.some(({ timeZone, block }) => timeZone === CALENDAR_TIME_ZONE
          && block.date === date && block.confirmedAt > now)) return fail("clock-reversed");
        const day = validateCalendarStudy(date, now, activities);
        if (day.validated) return fail("studied");
      }
      if (current.dates.includes(date) === (action === "plan")) return current;
      try {
        if (storage.getItem(REST_STORAGE_KEY) !== raw) return fail("conflict");
      } catch { return fail("read-failed"); }
      const events = [...decoded.events!, { date, at: now, type: action }];
      try { storage.setItem(REST_STORAGE_KEY, JSON.stringify({ ...decoded.envelope, events })); }
      catch { return fail("write-failed"); }
      return decode(JSON.stringify({ version: 1, events }), now).result;
    });
  } catch { return { ok: false, dates: [], error: "lock-failed" }; }
}
