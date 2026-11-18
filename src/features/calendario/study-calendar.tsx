"use client";

import { useEffect, useRef, useState } from "react";
import { ACTIVITY_STORAGE_KEY, type ActivityStorage } from "../estudos/activity-store";
import { categories, STORAGE_KEY } from "./records";
import { classifyCalendarDay, dayCategories, studyDate } from "./calendar-day";
import { connectCalendarSource, readCalendar, type CalendarData } from "./calendar-source";
import { changeRestPlan, REST_STORAGE_KEY } from "./rest-store";

const weekdays = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
// Datas do grid são datas civis, representadas em UTC somente para apresentação.
const fullDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "full", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });
const civilDate = (key: string) => new Date(`${key}T12:00:00Z`);
const storage: ActivityStorage = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};
type CalendarState = { month: string; selected: string; data: CalendarData };
const errorMessages: Record<string, string> = {
  "past-date": "Não é permitido planejar ou cancelar descanso em uma data passada.",
  studied: "Este dia já tem estudo validado. Não é possível planejar descanso.",
  "activities-unavailable": "Não foi possível verificar as evidências. O descanso não foi gravado.",
  "lock-unavailable": "O navegador não oferece Web Locks. O planejamento exige HTTPS ou localhost e navegador compatível.",
};

export function StudyCalendar() {
  const [state, setState] = useState<CalendarState | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    alive.current = true;
    ++generation.current;
    const disconnect = connectCalendarSource(storage, data => {
      const today = studyDate(data.now);
      setState(previous => previous ? { ...previous, data }
        : { month: `${today.slice(0, 7)}-01`, selected: today, data });
    }, {
      clock: Date.now,
      onChange(callback) {
        const listener = (event: StorageEvent) => {
          if (event.key === null || [STORAGE_KEY, ACTIVITY_STORAGE_KEY, REST_STORAGE_KEY].includes(event.key)) callback();
        };
        window.addEventListener("storage", listener);
        window.addEventListener("focus", callback);
        window.addEventListener("pageshow", callback);
        document.addEventListener("visibilitychange", callback);
        return () => {
          window.removeEventListener("storage", listener);
          window.removeEventListener("focus", callback);
          window.removeEventListener("pageshow", callback);
          document.removeEventListener("visibilitychange", callback);
        };
      },
      onClock(callback) {
        let lastRead = Date.now();
        let previousDate = studyDate(lastRead);
        const timer = window.setInterval(() => {
          const now = Date.now();
          const nextDate = studyDate(now);
          // storage não é emitido na própria aba: cobre também uma gravação
          // tardia iniciada na rota de estudos antes de navegar ao calendário.
          if (nextDate !== previousDate || now - lastRead >= 15_000 || now < lastRead) {
            previousDate = nextDate; lastRead = now; callback();
          }
        }, 1000);
        return () => window.clearInterval(timer);
      },
    });
    return () => { alive.current = false; disconnect(); };
  }, []);

  if (!state) return <p className="panel p-6" role="status">Carregando seu calendário…</p>;
  const { month, selected, data } = state;
  const monthDate = civilDate(month);
  const today = studyDate(data.now);
  const day = (date: string) => classifyCalendarDay({ date, now: data.now, activities: data.activities,
    plannedRestDates: data.rest.dates, restAvailable: data.rest.ok, legacy: data.legacy.records[date] });
  const selectedDay = day(selected);
  const daysInMonth = new Date(Date.UTC(monthDate.getUTCFullYear(), monthDate.getUTCMonth() + 1, 0)).getUTCDate();
  const firstWeekday = monthDate.getUTCDay();
  const cellCount = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;
  const monthDays = Array.from({ length: daysInMonth }, (_, i) => day(`${month.slice(0, 7)}-${String(i + 1).padStart(2, "0")}`));
  const legacyLabel = categories.find(item => item.value === selectedDay.legacy)?.label;

  function changeMonth(offset: number) {
    const date = new Date(Date.UTC(monthDate.getUTCFullYear(), monthDate.getUTCMonth() + offset, 1, 12));
    const next = date.toISOString().slice(0, 10);
    setState(previous => previous ? { ...previous, month: next, selected: next } : previous);
  }
  async function save(action: "plan" | "cancel") {
    if (!state || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    const token = generation.current;
    try {
      const result = await changeRestPlan(storage, selected, action);
      if (!alive.current || generation.current !== token) return;
      const next = readCalendar(storage, Date.now());
      setState(previous => previous ? { ...previous, data: next } : previous);
      setNotice(result.ok ? action === "plan" ? "Descanso planejado e salvo neste navegador." : "Planejamento de descanso cancelado."
        : errorMessages[result.error!] ?? `Não foi possível alterar o planejamento (${result.error}). O histórico foi preservado.`);
    } finally {
      inFlight.current = false;
      if (alive.current && generation.current === token) setSaving(false);
    }
  }

  return (
    <div>
      <p className="mb-5 text-sm leading-6 text-stone-600">Estudos classificados pelas evidências salvas do cronômetro. Datas seguem America/Sao_Paulo. Você pode apenas planejar descansos; não há sincronização entre dispositivos.</p>
      {(!data.activities.ok || !data.rest.ok || data.legacyError) && <div role="alert" className="mb-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">
        {!data.activities.ok && <p>Histórico de estudos indisponível ou parcialmente inválido ({data.activities.error}). Somente evidências válidas podem contar; nada foi apagado.</p>}
        {!data.rest.ok && <p>Planejamento de descanso indisponível ({data.rest.error}). Novas alterações estão bloqueadas.</p>}
        {data.legacyError && <p>{data.legacyError}</p>}
      </div>}
      <div className="calendar-layout">
        <section className="panel min-w-0" aria-labelledby="month-title">
          <div className="calendar-toolbar">
            <h2 id="month-title" aria-live="polite" className="text-lg font-semibold capitalize">{monthFormat.format(monthDate)}</h2>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="calendar-control" onClick={() => changeMonth(-1)} disabled={month <= "1000-01-01"} aria-label="Mês anterior">←</button>
              <button type="button" className="calendar-control" onClick={() => setState(previous => previous ? { ...previous, month: `${today.slice(0, 7)}-01`, selected: today } : previous)}>Hoje</button>
              <button type="button" className="calendar-control" onClick={() => changeMonth(1)} disabled={month >= "9999-12-01"} aria-label="Próximo mês">→</button>
            </div>
          </div>
          <div className="calendar-grid" aria-label="Dias da semana">{weekdays.map(value => <span key={value} className="calendar-weekday"><abbr title={value}>{value.slice(0, 3)}</abbr></span>)}</div>
          <div className="calendar-grid calendar-days">
            {Array.from({ length: cellCount }, (_, index) => {
              const number = index - firstWeekday + 1;
              if (number < 1 || number > daysInMonth) return <span key={index} aria-hidden="true" />;
              const key = `${month.slice(0, 7)}-${String(number).padStart(2, "0")}`;
              const record = monthDays[number - 1];
              const category = record.category;
              return <button key={key} type="button" className={`calendar-day ${category.color}`} aria-label={`${fullDate.format(civilDate(key))}: ${category.label}${key === today ? ", hoje" : ""}`} aria-current={key === today ? "date" : undefined} aria-pressed={key === selected} onClick={() => setState(previous => previous ? { ...previous, selected: key } : previous)}>
                <span className={key === today ? "calendar-today" : ""}>{number}</span>
                <span className="calendar-day-status" aria-hidden="true"><span>{category.symbol}</span><span className="calendar-status-name">{category.label}</span></span>
              </button>;
            })}
          </div>
          <ul className="calendar-legend" aria-label="Legenda das classificações">{dayCategories.filter(item => item.value !== "procrastinou" && item.value !== "indisponivel").map(item => <li key={item.value} className={item.color}><span aria-hidden="true">{item.symbol}</span> {item.label}</li>)}</ul>
          <p className="px-4 pb-5 text-xs leading-5 text-stone-600">Círculo escuro: hoje. Contorno: dia selecionado. ✓: estudo validado por evidências.</p>
        </section>
        <section className="panel self-start p-6" aria-labelledby="selected-day-title">
          <p className="eyebrow mb-3">INFORMAÇÕES DO DIA</p>
          <h2 id="selected-day-title" className="text-lg font-semibold capitalize">{fullDate.format(civilDate(selected))}</h2>
          <p className="mt-3 text-sm text-stone-600">Classificação: <strong>{selectedDay.category.symbol} {selectedDay.category.label}</strong></p>
          <p className="mt-3 text-sm leading-6 text-stone-600">{selectedDay.explanation}</p>
          <p className="mt-4 text-sm">Blocos válidos confirmados e salvos: <strong>{selectedDay.confirmedBlocks}</strong></p>
          <p className="mt-2 text-sm">Tempo confirmado: <strong>{selectedDay.confirmedSeconds / 60} minutos</strong></p>
          <progress className="mt-4 h-2 w-full accent-emerald-800" max={2} value={Math.min(selectedDay.confirmedBlocks, 2)} aria-label="Progresso da meta de dois blocos" />
          <p className="mt-2 text-xs text-stone-600">Meta: {Math.min(selectedDay.confirmedBlocks, 2)} de 2 blocos. Evidências não podem ser editadas pelo calendário.</p>
          <p className="mt-4 text-sm leading-6 text-stone-600">{selectedDay.plannedRest ? "Há descanso planejado para esta data. Se houver estudo validado, o estudo prevalece." : "Não há descanso planejado nesta versão para esta data."}</p>
          <div className="mt-5 grid gap-3" role="group" aria-label="Planejamento de descanso">
            {selectedDay.plannedRest ? <button type="button" className="calendar-control" disabled={saving || !selectedDay.canCancel} onClick={() => void save("cancel")}>Cancelar descanso</button>
              : <button type="button" className="calendar-control" disabled={saving || !selectedDay.canPlan} onClick={() => void save("plan")}>Planejar descanso</button>}
          </div>
          {selected < today && <p className="mt-3 text-xs leading-5 text-stone-600">Datas passadas não permitem alterações de descanso.</p>}
          <p className="mt-4 text-sm leading-6 text-stone-600" role="status">{saving ? "Salvando planejamento…" : notice}</p>
          {legacyLabel && <p className="mt-4 rounded-lg bg-stone-100 p-3 text-xs leading-5 text-stone-600">Histórico manual antigo: <strong>{legacyLabel}</strong>. Preservado sem comprovação automática. Não concede estudo ou streak; descansos antigos não comprovam planejamento prévio.</p>}
        </section>
      </div>
      <section className="mt-6" aria-labelledby="monthly-summary-title">
        <h2 id="monthly-summary-title" className="mb-4 text-base font-semibold">Resumo de {monthFormat.format(monthDate)}</h2>
        <div className="grid gap-4 sm:grid-cols-3">{dayCategories.filter(item => ["estudou", "descanso", "andamento"].includes(item.value)).map(item => <article className="summary-card" key={item.value}><h3 className="text-sm font-medium">{item.symbol} {item.label}</h3><p className="mt-3 text-3xl font-semibold">{monthDays.filter(day => day.status === item.value).length} <span className="text-sm font-normal text-stone-600">dias</span></p></article>)}</div>
        <p className="mt-4 text-xs leading-6 text-stone-600">Procrastinação depende de compromissos explícitos de estudo, ainda não disponíveis. Dias vazios não recebem essa classificação. Vários descansos podem ser planejados, mas apenas um por semana ISO pode preservar a sequência, sem aumentá-la. O dashboard e o motor de streak não foram alterados.</p>
      </section>
    </div>
  );
}
