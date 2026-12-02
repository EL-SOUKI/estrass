import { activitiesToFocusSessions, isStudyHistoryComplete, resolveGoalForActivities, type ActivityEvidence, type StudyHistory, type StudyHistoryAvailability } from "../estudos/activity-store";
import { toDailyGoal } from "../estudos/daily-goal-reader";
import { projectStudyDay, type StudyDayResult } from "../estudos/validate-study-day";
import type { StudyStatus } from "./records";

export const CALENDAR_TIME_ZONE = "America/Sao_Paulo";
const studyDateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: CALENDAR_TIME_ZONE,
  year: "numeric", month: "2-digit", day: "2-digit" });
export function studyDate(now: number): string {
  return studyDateFormat.format(now);
}
export function validCivilDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < "1000-01-01") return false;
  const value = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(value) && new Date(value).toISOString().slice(0, 10) === date;
}
export { readStudyHistory as readCalendarActivities } from "../estudos/activity-store";

export function validateCalendarStudy(date: string, now: number, activities: StudyHistory) {
  const record = activities.goals?.[date];
  const evidence = activities.availability === "unavailable" ? [] : activities.evidence;
  return projectStudyDay({ date, now, timeZone: CALENDAR_TIME_ZONE,
    sessions: activitiesToFocusSessions(evidence), goal: record && resolveGoalForActivities(toDailyGoal(date, record), evidence),
  }, activities.availability);
}

export function indexCalendarStudy(now: number, activities: StudyHistory) {
  const byDate = new Map<string, { evidence: ActivityEvidence[]; sessions: ReturnType<typeof activitiesToFocusSessions> }>();
  const evidenceRecords = activities.availability === "unavailable" ? [] : activities.evidence;
  const sessions = activitiesToFocusSessions(evidenceRecords);
  for (const [index, evidence] of evidenceRecords.entries()) {
    const date = evidence.block.date;
    let day = byDate.get(date);
    if (!day) {
      day = { evidence: [], sessions: [] };
      byDate.set(date, day);
    }
    day.evidence.push(evidence);
    day.sessions.push(sessions[index]);
  }
  function validate(date: string) {
    const day = byDate.get(date);
    const record = activities.goals?.[date];
    return projectStudyDay({ date, now, timeZone: CALENDAR_TIME_ZONE, sessions: day?.sessions ?? [],
      goal: record && resolveGoalForActivities(toDailyGoal(date, record), day?.evidence ?? []) }, activities.availability);
  }
  return { dates: () => byDate.keys(), validate };
}

export const dayCategories = [
  { value: "estudou", label: "Estudou", symbol: "✓", color: "status-estudou" },
  { value: "descanso", label: "Descanso planejado", symbol: "☾", color: "status-descansou" },
  { value: "andamento", label: "Em andamento", symbol: "◷", color: "bg-stone-100 text-stone-700" },
  { value: "sem-registro", label: "Sem registro", symbol: "—", color: "bg-white text-stone-600" },
  { value: "procrastinou", label: "Procrastinou", symbol: "!", color: "status-procrastinou" },
  { value: "parcial", label: "Histórico parcial", symbol: "?", color: "bg-stone-100 text-stone-600" },
  { value: "indisponivel", label: "Dados indisponíveis", symbol: "?", color: "bg-stone-100 text-stone-600" },
] as const;

/** Só recebe evidências persistidas de readActivities. Compromisso é uma entrada
 * explícita para integração futura: ausência de atividade não cria compromisso.
 * Descansos legados não entram em plannedRestDates nem concedem sequência.
 * O motor de streak permanece responsável pela cota de um descanso/semana ISO. */
type CalendarDayInput = {
  date: string; now: number; activities: StudyHistory; plannedRestDates?: readonly string[];
  restAvailable?: boolean; committedStudyDates?: readonly string[]; legacy?: StudyStatus;
};

export function classifyCalendarDay({ date, now, activities, plannedRestDates = [], restAvailable = true,
  committedStudyDates = [], legacy }: CalendarDayInput) {
  return classifyCalendarResult(validateCalendarStudy(date, now, activities), {
    today: studyDate(now), historyAvailability: activities.availability, restAvailable,
    plannedRest: plannedRestDates.includes(date), committed: committedStudyDates.includes(date), legacy,
  });
}

export function classifyCalendarResult(result: StudyDayResult, {
  today, historyAvailability, restAvailable, plannedRest, committed, legacy,
}: {
  today: string; historyAvailability: StudyHistoryAvailability; restAvailable: boolean; plannedRest: boolean;
  committed: boolean; legacy?: StudyStatus;
}) {
  const { date } = result;
  const rest = restAvailable && plannedRest;
  const activitiesAvailable = isStudyHistoryComplete(historyAvailability);
  const status = historyAvailability === "partial" ? "parcial"
    : !activitiesAvailable ? "indisponivel"
    : result.validated ? "estudou"
    : !restAvailable ? "indisponivel"
    : rest ? "descanso"
    : date < today && committed ? "procrastinou"
    : date === today ? "andamento" : "sem-registro";
  const explanation = {
    estudou: `O histórico persistido contém ${result.confirmedBlocks} blocos válidos e confirmados, totalizando ${result.confirmedSeconds / 60} minutos. O estudo prevalece sobre descanso.`,
    descanso: "Há um descanso planejado nesta versão antes do encerramento da data. Planejar descanso não soma estudo; somente um por semana ISO pode preservar a sequência.",
    andamento: "O dia ainda está aberto. A meta de dois blocos válidos e salvos ainda não foi atingida.",
    "sem-registro": result.confirmedBlocks ? "Há estudo parcial registrado, mas a meta não foi atingida. Sem compromisso de estudo conhecido, não há classificação de procrastinação."
      : "Não há estudo validado, descanso planejado ou compromisso de estudo conhecido para esta data.",
    procrastinou: "A data terminou, havia compromisso explícito de estudo, a meta não foi atingida e não havia descanso planejado válido.",
    parcial: "O histórico está incompleto. Os blocos reconhecidos são exibidos sem validar a meta.",
    indisponivel: "Não foi possível consultar todos os dados do dia.",
  }[status];
  return { ...result, status, historyAvailability, category: dayCategories.find(item => item.value === status)!,
    explanation, plannedRest: rest, legacy, canPlan: activitiesAvailable && restAvailable && date >= today && !result.validated && !rest,
    canCancel: restAvailable && date >= today && rest };
}
