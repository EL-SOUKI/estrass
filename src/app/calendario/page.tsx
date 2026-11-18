import type { Metadata } from "next";
import { Sidebar } from "@/components/sidebar";
import { StudyCalendar } from "@/features/calendario/study-calendar";

export const metadata: Metadata = {
  title: "Calendário de Estudos | Estrass",
  description: "Acompanhe estudos validados automaticamente e planeje descansos no calendário do Estrass.",
};

export default function CalendarPage() {
  return (
    <div className="dashboard-shell">
      <a className="skip-link" href="#conteudo">Pular para o conteúdo</a>
      <Sidebar active="calendario" />
      <div className="min-w-0">
        <header className="topbar">
          <span className="text-sm text-stone-500">Meu espaço <span className="mx-3 text-stone-300" aria-hidden="true">/</span><span className="font-medium text-stone-800">Calendário</span></span>
          <span className="demo-pill"><span className="status-dot" /> Armazenamento local</span>
        </header>
        <main id="conteudo" tabIndex={-1} className="main-content">
          <p className="eyebrow mb-3">UM DIA DE CADA VEZ</p>
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Calendário de Estudos</h1>
          <p className="mb-8 mt-3 text-sm leading-6 text-stone-600">Acompanhe sua rotina e encontre espaço para estudar e descansar.</p>
          <StudyCalendar />
        </main>
      </div>
    </div>
  );
}
