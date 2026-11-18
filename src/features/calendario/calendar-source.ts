import { readActivities, type ActivityStorage } from "../estudos/activity-store";
import { parseRecords, STORAGE_KEY } from "./records";
import { readRestPlans } from "./rest-store";

export function readCalendar(storage: ActivityStorage, now: number) {
  let legacy: ReturnType<typeof parseRecords> = { records: {}, invalid: false };
  let legacyError = "";
  try {
    legacy = parseRecords(storage.getItem(STORAGE_KEY));
    if (legacy.invalid) legacyError = "O histórico manual contém dados inválidos. O conteúdo original foi mantido intacto.";
  } catch { legacyError = "Não foi possível ler o histórico manual. Nenhum registro antigo foi alterado."; }
  return { now, activities: readActivities(storage), rest: readRestPlans(storage, now), legacy, legacyError };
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
