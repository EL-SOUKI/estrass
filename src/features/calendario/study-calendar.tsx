"use client";

import { useEffect, useState } from "react";
import { categories, dateKey, monthCounts, parseRecords, STORAGE_KEY, type StudyRecords, type StudyStatus } from "./records";

const weekdays = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
const fullDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "full" });
const monthFormat = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" });

type CalendarState = { month: Date; selected: Date; records: StudyRecords };

export function StudyCalendar() {
  const [state, setState] = useState<CalendarState | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    // Read browser-only state after hydration, without overwriting stored records on mount.
    const today = new Date();
    let records: StudyRecords = {};
    let message = "";
    try {
      const result = parseRecords(window.localStorage.getItem(STORAGE_KEY));
      records = result.records;
      if (result.invalid) message = "Alguns dados locais eram inválidos e foram ignorados.";
    } catch {
      message = "Não foi possível ler o armazenamento local. Seus registros podem não estar disponíveis.";
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Synchronize with browser storage only after hydration.
    setState({ month: new Date(today.getFullYear(), today.getMonth(), 1), selected: today, records });
    setNotice(message);
  }, []);

  if (!state) return <p className="panel p-6" role="status">Carregando seu calendário…</p>;

  const { month, selected, records } = state;
  const todayKey = dateKey(new Date());
  const selectedKey = dateKey(selected);
  const counts = monthCounts(records, month);
  const firstWeekday = month.getDay();
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cellCount = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;
  const selectedCategory = categories.find((category) => category.value === records[selectedKey]);

  function changeMonth(offset: number) {
    if (!state) return;
    const next = new Date(state.month.getFullYear(), state.month.getMonth() + offset, 1);
    setState({ ...state, month: next, selected: next });
  }

  function save(status?: StudyStatus) {
    if (!state) return;
    const nextRecords = { ...state.records };
    if (status) nextRecords[selectedKey] = status;
    else delete nextRecords[selectedKey];
    setState({ ...state, records: nextRecords });
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nextRecords));
      setNotice(status ? "Registro salvo neste navegador." : "Registro removido deste navegador.");
    } catch {
      setNotice("Não foi possível salvar no navegador. A alteração está apenas nesta página e será perdida ao atualizar.");
    }
  }

  return (
    <div>
      <p className="mb-5 text-sm leading-6 text-stone-600">Registros pessoais salvos apenas neste navegador. Não há sincronização entre dispositivos.</p>
      <div className="calendar-layout">
        <section className="panel min-w-0" aria-labelledby="month-title">
          <div className="calendar-toolbar">
            <h2 id="month-title" aria-live="polite" className="text-lg font-semibold capitalize">{monthFormat.format(month)}</h2>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="calendar-control" onClick={() => changeMonth(-1)} disabled={month.getFullYear() <= 1000 && month.getMonth() === 0} aria-label="Mês anterior">←</button>
              <button type="button" className="calendar-control" onClick={() => { const today = new Date(); setState({ ...state, month: new Date(today.getFullYear(), today.getMonth(), 1), selected: today }); }}>Hoje</button>
              <button type="button" className="calendar-control" onClick={() => changeMonth(1)} disabled={month.getFullYear() >= 9999 && month.getMonth() === 11} aria-label="Próximo mês">→</button>
            </div>
          </div>
          <div className="calendar-grid" aria-label="Dias da semana">
            {weekdays.map((day) => <span key={day} className="calendar-weekday"><abbr title={day}>{day.slice(0, 3)}</abbr></span>)}
          </div>
          <div className="calendar-grid calendar-days">
            {Array.from({ length: cellCount }, (_, index) => {
              const day = index - firstWeekday + 1;
              if (day < 1 || day > daysInMonth) return <span key={index} aria-hidden="true" />;
              const date = new Date(month.getFullYear(), month.getMonth(), day);
              const key = dateKey(date);
              const category = categories.find((item) => item.value === records[key]);
              return (
                <button key={key} type="button" className={`calendar-day ${category ? `status-${category.value}` : ""}`} aria-label={`${fullDate.format(date)}: ${category?.label ?? "Sem registro"}${key === todayKey ? ", hoje" : ""}`} aria-current={key === todayKey ? "date" : undefined} aria-pressed={key === selectedKey} onClick={() => setState({ ...state, selected: date })}>
                  <span className={key === todayKey ? "calendar-today" : ""}>{day}</span>
                  {category && <span className="calendar-day-status" aria-hidden="true"><span>{category.symbol}</span><span className="calendar-status-name">{category.label}</span></span>}
                </button>
              );
            })}
          </div>
          <ul className="calendar-legend" aria-label="Legenda dos registros">
            {categories.map((category) => <li key={category.value} className={`status-${category.value}`}><span aria-hidden="true">{category.symbol}</span> {category.label}</li>)}
          </ul>
          <p className="px-4 pb-5 text-xs leading-5 text-stone-600">Círculo escuro: hoje. Contorno: dia selecionado.</p>
        </section>

        <section className="panel self-start p-6" aria-labelledby="selected-day-title">
          <p className="eyebrow mb-3">REGISTRO DO DIA</p>
          <h2 id="selected-day-title" className="text-lg font-semibold capitalize">{fullDate.format(selected)}</h2>
          <p className="mt-3 text-sm text-stone-600">Estado atual: <strong>{selectedCategory?.label ?? "Sem registro"}</strong></p>
          <p className="mt-2 text-sm leading-6 text-stone-600">Como foi seu dia? Selecione uma opção para salvar ou atualizar o registro.</p>
          <div className="mt-5 grid gap-3" role="group" aria-label="Marcar o dia selecionado">
            {categories.map((category) => <button key={category.value} type="button" className={`calendar-choice status-${category.value}`} aria-pressed={records[selectedKey] === category.value} onClick={() => save(category.value)}><span aria-hidden="true">{category.symbol}</span> {category.label}</button>)}
            <button type="button" className="calendar-control" disabled={!selectedCategory} onClick={() => save()}>Remover registro</button>
          </div>
          <p className="mt-4 text-sm leading-6 text-stone-600" role="status">{notice}</p>
        </section>
      </div>

      <section className="mt-6" aria-labelledby="monthly-summary-title">
        <h2 id="monthly-summary-title" className="mb-4 text-base font-semibold">Resumo de {monthFormat.format(month)}</h2>
        <div className="grid gap-4 sm:grid-cols-3">{categories.map((category) => <article className="summary-card" key={category.value}><h3 className="text-sm font-medium"><span aria-hidden="true">{category.symbol}</span> {category.label}</h3><p className="mt-3 text-3xl font-semibold">{counts[category.value]} <span className="text-sm font-normal text-stone-600">{counts[category.value] === 1 ? "dia" : "dias"}</span></p></article>)}</div>
      </section>
    </div>
  );
}
