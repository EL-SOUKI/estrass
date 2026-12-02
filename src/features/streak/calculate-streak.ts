export interface StreakInput {
  /** Somente evidências já validadas; nunca converter registros manuais legados. */
  validatedStudyDates: readonly string[];
  plannedRestDates: readonly string[];
  today: string;
}

export interface StreakResult {
  currentStreak: number;
  longestStreak: number;
}

const DAY_MS = 86_400_000;

// Datas civis são representadas em UTC, sem conversão para o fuso do dispositivo.
function dayNumber(value: string): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  if (value.startsWith("0000-")) return null;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp)) return null;
  if (new Date(timestamp).toISOString().slice(0, 10) !== value) return null;
  return timestamp / DAY_MS;
}

function isoWeekMonday(day: number): number {
  const weekday = new Date(day * DAY_MS).getUTCDay();
  return day - ((weekday + 6) % 7);
}

/** Segunda-feira da semana ISO da data civil de referência. */
export function isoWeekStart(date: string): string {
  const day = dayNumber(date);
  if (day === null) throw new RangeError("date deve ser uma data válida em YYYY-MM-DD");
  return new Date(isoWeekMonday(day) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Conta apenas estudos validados. O primeiro descanso sem estudo de cada semana
 * ISO pode preservar a sequência, inclusive atravessando dezembro/janeiro.
 * Dias sem evidência encerram a sequência passada, sem classificá-los como
 * procrastinação. Hoje permanece aberto até receber estudo ou terminar.
 * Entradas inválidas/futuras são ignoradas; `today` inválido gera RangeError.
 * A validação da origem das evidências pertence ao chamador, não a este motor.
 */
export function calculateStreak({
  validatedStudyDates,
  plannedRestDates,
  today,
}: StreakInput): StreakResult {
  const currentDay = dayNumber(today);
  if (currentDay === null) throw new RangeError("today deve ser uma data válida em YYYY-MM-DD");

  const normalize = (dates: readonly string[]) => new Set(
    dates.map(dayNumber).filter((day): day is number => day !== null && day <= currentDay),
  );
  const studies = normalize(validatedStudyDates);
  const rests = normalize(plannedRestDates);
  const days = [...new Set([...studies, ...rests])].sort((a, b) => a - b);
  const usedRestWeeks = new Set<number>();
  let streak = 0;
  let longestStreak = 0;
  let previousDay: number | undefined;

  for (const day of days) {
    if (previousDay !== undefined && day !== previousDay + 1) streak = 0;
    if (studies.has(day)) {
      streak++;
      longestStreak = Math.max(longestStreak, streak);
    } else {
      const week = isoWeekMonday(day);
      if (usedRestWeeks.has(week)) streak = 0;
      else usedRestWeeks.add(week);
    }
    previousDay = day;
  }

  // Sem evidência hoje, a sequência de ontem ainda está em vigor.
  const currentStreak = previousDay !== undefined && previousDay >= currentDay - 1 ? streak : 0;
  return { currentStreak, longestStreak };
}
