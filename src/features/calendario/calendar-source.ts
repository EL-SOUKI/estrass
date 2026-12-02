import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, type ActivityStorage } from "../estudos/activity-store";
import { DAILY_GOAL_STORAGE_KEY } from "../estudos/daily-goal-reader";
import { readCalendarActivities, studyDate } from "./calendar-day";
import { parseRecords, STORAGE_KEY } from "./records";
import { readRestPlans, REST_STORAGE_KEY } from "./rest-store";

export function isCalendarStorageChange(key: string | null): boolean {
  return key === null || [STORAGE_KEY, ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY,
    DAILY_GOAL_STORAGE_KEY, REST_STORAGE_KEY].includes(key);
}

export function readCalendar(storage: ActivityStorage, now: number) {
  let legacy: ReturnType<typeof parseRecords> = { records: {}, invalid: false };
  let legacyError = "";
  try {
    legacy = parseRecords(storage.getItem(STORAGE_KEY));
    if (legacy.invalid) legacyError = "O histórico manual contém dados inválidos. O conteúdo original foi mantido intacto.";
  } catch { legacyError = "Não foi possível ler o histórico manual. Nenhum registro antigo foi alterado."; }
  return { now, activities: readCalendarActivities(storage), rest: readRestPlans(storage, now), legacy, legacyError };
}
export type CalendarData = ReturnType<typeof readCalendar>;

export interface CalendarSourceEnvironment {
  clock(): number;
  onChange(callback: () => void): () => void;
  onClock(callback: () => void): () => void;
}

export function createBrowserCalendarEnvironment(
  browser: Pick<Window, "addEventListener" | "removeEventListener" | "setInterval" | "clearInterval"> = window,
  page: Pick<Document, "addEventListener" | "removeEventListener"> = document,
): CalendarSourceEnvironment {
  return {
    clock: Date.now,
    onChange(callback) {
      const listener = (event: StorageEvent) => {
        if (isCalendarStorageChange(event.key)) callback();
      };
      browser.addEventListener("storage", listener);
      browser.addEventListener("focus", callback);
      browser.addEventListener("pageshow", callback);
      page.addEventListener("visibilitychange", callback);
      return () => {
        browser.removeEventListener("storage", listener);
        browser.removeEventListener("focus", callback);
        browser.removeEventListener("pageshow", callback);
        page.removeEventListener("visibilitychange", callback);
      };
    },
    onClock(callback) {
      const timer = browser.setInterval(callback, 1000);
      return () => browser.clearInterval(timer);
    },
  };
}

/** Montagem e reentrada leem o armazenamento. Eventos e relógio (inclusive virada
 * da data) compartilham a mesma releitura. Ambiente injetável para testes sem DOM. */
export function connectCalendarSource(storage: ActivityStorage, publish: (data: CalendarData) => void,
  environment: CalendarSourceEnvironment) {
  let active = true;
  let lastRead: number;
  let lastObserved: number;
  let lastDate: string;
  let nextConfirmation: number;
  function refresh(now: number) {
    if (!active) return;
    const data = readCalendar(storage, now);
    lastRead = lastObserved = now;
    lastDate = studyDate(now);
    nextConfirmation = Infinity;
    for (const { block } of data.activities.evidence) {
      if (block.confirmedAt > now) nextConfirmation = Math.min(nextConfirmation, block.confirmedAt);
    }
    publish(data);
  }
  const stopChanges = environment.onChange(() => {
    if (active) refresh(environment.clock());
  });
  const stopClock = environment.onClock(() => {
    if (!active) return;
    const now = environment.clock();
    // A sondagem cobre gravações tardias na própria aba, que não emitem storage.
    if (now < lastObserved || now >= nextConfirmation || now - lastRead >= 15_000 || studyDate(now) !== lastDate) {
      refresh(now);
    } else {
      lastObserved = now;
    }
  });
  refresh(environment.clock());
  return () => {
    if (!active) return;
    active = false;
    stopChanges();
    stopClock();
  };
}
