import type { DashboardProjection } from "./dashboard-projection";

type HistoryStatus = DashboardProjection["historyAvailability"] | "loading";
type Journey = {
  status: string;
  title: string;
  description: string;
  action?: { href: string; label: string; icon: "clock" | "calendar" };
};

const journeys: Record<HistoryStatus, Journey> = {
  loading: {
    status: "Carregando…",
    title: "Carregando seu histórico",
    description: "Consultando os registros de estudo neste navegador.",
  },
  empty: {
    status: "Histórico vazio",
    title: "Toda conquista tem um começo",
    description: "Ainda não há blocos de estudo registrados. Inicie uma sessão e confirme seu primeiro bloco para acompanhar sua evolução.",
    action: { href: "/estudos", label: "Ir para Estudos", icon: "clock" },
  },
  valid: {
    status: "Histórico registrado",
    title: "Sua jornada está em andamento",
    description: "O tempo semanal reflete os blocos confirmados. No calendário, você pode consultar os registros de cada dia.",
    action: { href: "/calendario", label: "Ver calendário", icon: "calendar" },
  },
  partial: {
    status: "Histórico parcial",
    title: "Parte do histórico pôde ser lida",
    description: "Os indicadores precisam de um histórico completo para mostrar totais confiáveis.",
  },
  unavailable: {
    status: "Histórico indisponível",
    title: "Não foi possível consultar seu histórico",
    description: "Os indicadores voltam a aparecer quando os registros de estudo puderem ser lidos.",
  },
};

export function presentDashboard(projection: DashboardProjection | null) {
  const availability = projection?.historyAvailability ?? "loading";
  const journey = journeys[availability];
  const historyNotice = availability === "valid" || availability === "empty" ? undefined : journey.status;
  const weeklySeconds = projection?.weeklySeconds ?? null;
  const currentStreak = projection?.streak?.currentStreak ?? null;

  // A projeção soma blocos confirmados com duração em minutos inteiros.
  const minutes = (weeklySeconds ?? 0) / 60;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  const weeklyTime = weeklySeconds === null
    ? { value: "—", description: historyNotice ?? "Tempo indisponível" }
    : {
      value: String(hours || minutes),
      unit: hours === 0 ? "min" : remainingMinutes === 0 ? "h" : `h ${remainingMinutes} min`,
      description: "Tempo confirmado nesta semana",
    };

  const streak = currentStreak === null
    ? { value: "—", description: historyNotice ?? "Sequência indisponível por falha na leitura dos descansos." }
    : {
      value: String(currentStreak),
      unit: currentStreak === 1 ? "dia" : "dias",
      description: "Dias de estudo validados na sequência atual",
    };

  return { journey, weeklyTime, streak };
}
