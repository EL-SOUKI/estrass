import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, type ActivityStorage } from "../estudos/activity-store";
import { DAILY_GOAL_STORAGE_KEY } from "../estudos/daily-goal-reader";
import { readCalendarActivities } from "./calendar-day";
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

/** Montagem e reentrada leem o armazenamento. Eventos e relógio (inclusive virada
 * da data) compartilham a mesma releitura. Ambiente injetável para testes sem DOM. */
export function connectCalendarSource(storage: ActivityStorage, publish: (data: CalendarData) => void, environment: {
  clock(): number;
  onChange(callback: () => void): () => void;
  onClock(callback: () => void): () => void;
}) {
  let active = true;
  const refresh = () => { if (active) publish(readCalendar(storage, environment.clock())); };
  const stopChanges = environment.onChange(refresh);
  const stopClock = environment.onClock(refresh);
  refresh();
  return () => {
    if (!active) return;
    active = false;
    stopChanges();
    stopClock();
  };
}
