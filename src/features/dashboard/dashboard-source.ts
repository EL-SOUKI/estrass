import { CALENDAR_TIME_ZONE, studyDate } from "../calendario/calendar-day";
import { connectCalendarSource, createBrowserCalendarEnvironment, type CalendarData, type CalendarSourceEnvironment } from "../calendario/calendar-source";
import { isStudyHistoryComplete, type ActivityStorage } from "../estudos/activity-store";
import { projectDashboard, type DashboardProjection } from "./dashboard-projection";

type DashboardInput = Pick<CalendarData, "now" | "activities" | "rest"> & { today: string };

function sameDashboardInput(previous: DashboardInput, current: DashboardInput): boolean {
  const { activities, rest } = current;
  if (previous.today !== current.today || previous.activities.availability !== activities.availability) return false;
  if (!isStudyHistoryComplete(activities.availability)) return true;
  if (previous.rest.ok !== rest.ok || previous.rest.dates.length !== rest.dates.length
    || rest.dates.some((date, index) => date !== previous.rest.dates[index])) return false;
  if (previous.activities.evidence.length !== activities.evidence.length) return false;

  // Os snapshots são decodificados a cada releitura. Compare os campos usados na projeção,
  // inclusive o cruzamento de confirmedAt nos dois sentidos, sem serializar todo o histórico.
  return activities.evidence.every(({ block, sessionId, timeZone }, index) => {
    const { block: before, sessionId: beforeSessionId, timeZone: beforeTimeZone } = previous.activities.evidence[index];
    if (sessionId !== beforeSessionId || timeZone !== beforeTimeZone || block.id !== before.id
      || block.blockId !== before.blockId || block.date !== before.date || block.blockMinutes !== before.blockMinutes
      || block.startedAt !== before.startedAt || block.completedAt !== before.completedAt
      || block.deadline !== before.deadline || block.confirmedAt !== before.confirmedAt) return false;
    if (timeZone === CALENDAR_TIME_ZONE
      && (block.confirmedAt <= current.now) !== (before.confirmedAt <= previous.now)) return false;
    const goal = activities.goals?.[block.date];
    const previousGoal = previous.activities.goals?.[block.date];
    return goal?.blockMinutes === previousGoal?.blockMinutes && goal?.lockedAt === previousGoal?.lockedAt;
  });
}

/** O consumidor pode manter `null` enquanto aguarda o primeiro snapshot, publicado na montagem. */
export function connectDashboardSource(
  storage: ActivityStorage,
  publish: (projection: DashboardProjection) => void,
  environment: CalendarSourceEnvironment = createBrowserCalendarEnvironment(),
) {
  let previous: DashboardInput | undefined;
  return connectCalendarSource(storage, ({ now, activities, rest }) => {
    const current = { now, activities, rest, today: studyDate(now) };
    if (previous && sameDashboardInput(previous, current)) return;
    previous = current;
    publish(projectDashboard(current));
  }, environment);
}
