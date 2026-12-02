import { classifyCalendarResult, indexCalendarStudy, studyDate } from "./calendar-day";
import type { CalendarData } from "./calendar-source";

export function createCalendarProjection(data: CalendarData, committedStudyDates: readonly string[] = []) {
  const today = studyDate(data.now);
  const { validate } = indexCalendarStudy(data.now, data.activities);
  const rests = new Set(data.rest.dates);
  const commitments = new Set(committedStudyDates);

  function projectMonth(month: string) {
    const monthDate = new Date(`${month}T12:00:00Z`);
    const daysInMonth = new Date(Date.UTC(monthDate.getUTCFullYear(), monthDate.getUTCMonth() + 1, 0)).getUTCDate();
    const firstWeekday = monthDate.getUTCDay();
    const summary = { estudou: 0, descanso: 0, andamento: 0 };
    const days = Array.from({ length: daysInMonth }, (_, index) => {
      const date = `${month.slice(0, 7)}-${String(index + 1).padStart(2, "0")}`;
      const day = classifyCalendarResult(validate(date), {
        today, historyAvailability: data.activities.availability, restAvailable: data.rest.ok,
        plannedRest: rests.has(date), committed: commitments.has(date), legacy: data.legacy.records[date],
      });
      if (day.status === "estudou" || day.status === "descanso" || day.status === "andamento") summary[day.status]++;
      return day;
    });
    return { monthDate, firstWeekday, days, summary };
  }

  return { today, projectMonth };
}
