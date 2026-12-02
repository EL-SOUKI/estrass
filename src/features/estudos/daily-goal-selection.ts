import { readStudyHistory, resolveGoalForActivities, type ActivityResult, type ActivityStorage } from "./activity-store";
import { dailyGoalDateAt, type BlockMinutes, type DailyGoal } from "./daily-goal";
import { selectDailyGoal, type DailyGoalReadResult, type DailyGoalWriteOptions } from "./daily-goal-store";
import { projectDailyGoalRecord } from "./daily-goal-reader";

export type DailyGoalSelection =
  | { goal: DailyGoal; source: "default" | "stored" | "history" }
  | { goal: null; error: string };

export function readGoalSelection(storage: ActivityStorage, now: number): DailyGoalSelection {
  let date: string;
  try {
    date = dailyGoalDateAt(now);
  } catch {
    return { goal: null, error: "Não foi possível identificar a data de hoje. Confira o relógio do dispositivo." };
  }
  const history = readStudyHistory(storage);
  const official = history.goals && projectDailyGoalRecord(date, history.goals[date]);
  return projectGoalSelection(official, history);
}

export function projectGoalSelection(official: DailyGoalReadResult | undefined, history: ActivityResult): DailyGoalSelection {
  if (!official?.ok) return { goal: null, error: "Não foi possível consultar a meta diária. Tente reler os registros." };
  if (!history.ok) return { goal: null, error: "Não foi possível consultar os blocos salvos. Tente reler os registros." };
  const goal = resolveGoalForActivities(official.goal, history.evidence);
  return { goal, source: goal === official.goal ? official.source : "history" };
}

export async function saveGoalSelection(
  storage: ActivityStorage, date: string, minutes: BlockMinutes, options: DailyGoalWriteOptions = {},
) {
  const { clock = Date.now } = options;
  const result = await selectDailyGoal(storage, date, minutes, options);
  try {
    if (dailyGoalDateAt(clock()) !== date) return "A data mudou. Confira a meta de hoje.";
  } catch {
    return "Não foi possível identificar a data de hoje. Confira o relógio do dispositivo.";
  }
  if (result.ok) return "";
  switch (result.error) {
    case "locked":
      return "A meta de hoje está bloqueada. A duração já foi definida para este dia.";
    case "incompatible-evidence":
      return "Essa duração é incompatível com os blocos já salvos para hoje.";
    case "clock-reversed":
      return "Confira a data e o horário do dispositivo antes de alterar a meta.";
    case "lock-unavailable":
      return "Este navegador não oferece o controle necessário para salvar a meta com segurança.";
    default:
      return "Não foi possível salvar a meta diária. Confira os registros e tente novamente.";
  }
}
