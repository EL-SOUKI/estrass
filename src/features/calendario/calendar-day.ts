import { activitiesToFocusSessions, readActivities, resolveGoalForActivities, type ActivityStorage, type ActivityResult, type ActivityEvidence } from "../estudos/activity-store";
import { DAILY_GOAL_STORAGE_KEY, toDailyGoal, readGoalHistory } from "../estudos/daily-goal-reader";
import { validateStudyDay } from "../estudos/validate-study-day";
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
export type CalendarActivities = ActivityResult & { goals?: Extract<ReturnType<typeof readGoalHistory>, { ok: true }>["history"]["goals"] };

export function readCalendarActivities(storage: ActivityStorage): CalendarActivities {
  // A leitura das evidências precede a captura da meta. A classificação
  // reutiliza a mesma versão da meta que verificou os registros v2.
  let raw: string | null | undefined;
  const snapshot: ActivityStorage = {
    getItem(key) {
      if (key !== DAILY_GOAL_STORAGE_KEY) return storage.getItem(key);
      if (raw === undefined) raw = storage.getItem(key);
      return raw;
    },
    setItem: (key, value) => storage.setItem(key, value),
  };
  const activities = readActivities(snapshot);
  const goals = readGoalHistory(snapshot);
  if (!goals.ok) return { ok: false, error: goals.error === "invalid-date" ? "invalid-data" : goals.error,
    evidence: [], rejectedRecords: 0 };
  return { ...activities, goals: goals.history.goals };
}

export function validateCalendarStudy(date: string, now: number, activities: CalendarActivities) {
  const record = activities.goals?.[date];
  return validateStudyDay({ date, now, timeZone: CALENDAR_TIME_ZONE,
    sessions: activitiesToFocusSessions(activities.evidence), goal: record && resolveGoalForActivities(toDailyGoal(date, record), activities.evidence) });
}

export function indexCalendarStudy(now: number, activities: CalendarActivities) {
  const byDate = new Map<string, { evidence: ActivityEvidence[]; sessions: ReturnType<typeof activitiesToFocusSessions> }>();
  const evidenceRecords = activities.evidence;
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
  return (date: string) => {
    const day = byDate.get(date);
    const record = activities.goals?.[date];
    return validateStudyDay({ date, now, timeZone: CALENDAR_TIME_ZONE, sessions: day?.sessions ?? [],
      goal: record && resolveGoalForActivities(toDailyGoal(date, record), day?.evidence ?? []) });
  };
}

export const dayCategories = [
  { value: "estudou", label: "Estudou", symbol: "✓", color: "status-estudou" },
  { value: "descanso", label: "Descanso planejado", symbol: "☾", color: "status-descansou" },
  { value: "andamento", label: "Em andamento", symbol: "◷", color: "bg-stone-100 text-stone-700" },
  { value: "sem-registro", label: "Sem registro", symbol: "—", color: "bg-white text-stone-600" },
  { value: "procrastinou", label: "Procrastinou", symbol: "!", color: "status-procrastinou" },
  { value: "indisponivel", label: "Dados indisponíveis", symbol: "?", color: "bg-stone-100 text-stone-600" },
] as const;

/** Só recebe evidências persistidas de readActivities. Compromisso é uma entrada
 * explícita para integração futura: ausência de atividade não cria compromisso.
 * Descansos legados não entram em plannedRestDates nem concedem sequência.
 * O motor de streak permanece responsável pela cota de um descanso/semana ISO. */
type CalendarDayInput = {
  date: string; now: number; activities: CalendarActivities; plannedRestDates?: readonly string[];
  restAvailable?: boolean; committedStudyDates?: readonly string[]; legacy?: StudyStatus;
};

export function classifyCalendarDay({ date, now, activities, plannedRestDates = [], restAvailable = true,
  committedStudyDates = [], legacy }: CalendarDayInput) {
  return classifyCalendarResult(validateCalendarStudy(date, now, activities), {
    today: studyDate(now), activitiesAvailable: activities.ok, restAvailable,
    plannedRest: plannedRestDates.includes(date), committed: committedStudyDates.includes(date), legacy,
  });
}

export function classifyCalendarResult(result: ReturnType<typeof validateCalendarStudy>, {
  today, activitiesAvailable, restAvailable, plannedRest, committed, legacy,
}: {
  today: string; activitiesAvailable: boolean; restAvailable: boolean; plannedRest: boolean;
  committed: boolean; legacy?: StudyStatus;
}) {
  const { date } = result;
  const rest = restAvailable && plannedRest;
  const status = result.validated ? "estudou"
    : !activitiesAvailable || !restAvailable ? "indisponivel"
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
    indisponivel: "Não foi possível verificar todo o histórico. Nenhuma ausência de dados será tratada como procrastinação.",
  }[status];
  return { ...result, status, category: dayCategories.find(item => item.value === status)!,
    explanation, plannedRest: rest, legacy, canPlan: activitiesAvailable && restAvailable && date >= today && !result.validated && !rest,
    canCancel: restAvailable && date >= today && rest };
}
