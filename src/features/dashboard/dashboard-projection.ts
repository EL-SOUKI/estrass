import { indexCalendarStudy, studyDate } from "../calendario/calendar-day";
import type { CalendarData } from "../calendario/calendar-source";
import { isStudyHistoryComplete, type StudyHistoryAvailability } from "../estudos/activity-store";
import { calculateStreak, isoWeekStart, type StreakResult } from "../streak/calculate-streak";

export interface DashboardProjection {
  readonly historyAvailability: StudyHistoryAvailability;
  readonly weeklySeconds: number | null;
  readonly streak: StreakResult | null;
}

/** Projeta somente os dados oficiais já lidos no snapshot. */
export function projectDashboard({ now, activities, rest }: Pick<CalendarData, "now" | "activities" | "rest">): DashboardProjection {
  const historyAvailability = activities.availability;
  if (!isStudyHistoryComplete(historyAvailability)) {
    return { historyAvailability, weeklySeconds: null, streak: null };
  }

  const today = studyDate(now);
  const weekStart = isoWeekStart(today);
  const { dates, validate } = indexCalendarStudy(now, activities);
  const validatedStudyDates: string[] = [];
  let weeklySeconds = 0;
  for (const date of dates()) {
    if (date > today) continue;
    const day = validate(date);
    if (date >= weekStart) weeklySeconds += day.confirmedSeconds;
    if (day.validated) validatedStudyDates.push(date);
  }
  const streak = rest.ok ? calculateStreak({ validatedStudyDates, plannedRestDates: rest.dates, today }) : null;
  return { historyAvailability, weeklySeconds, streak };
}
