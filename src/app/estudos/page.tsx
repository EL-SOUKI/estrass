import type { Metadata } from "next";
import { Sidebar } from "@/components/sidebar";
import { FocusTimer } from "@/features/estudos/focus-timer";

export const metadata: Metadata = {
  title: "Estudos | Estrass",
  description: "Estude em blocos de foco e acompanhe suas evidências diárias no Estrass.",
};

export default function StudyPage() {
  return (
    <div className="dashboard-shell">
      <a className="skip-link" href="#conteudo">Pular para o conteúdo</a>
      <Sidebar active="estudos" />
      <div className="min-w-0">
        <header className="topbar">
          <span className="text-sm text-stone-500">Meu espaço <span className="mx-3 text-stone-300" aria-hidden="true">/</span><span className="font-medium text-stone-800">Estudos</span></span>
          <span className="demo-pill"><span className="status-dot" /> Evidências neste navegador</span>
        </header>
        <main id="conteudo" tabIndex={-1} className="main-content">
          <p className="eyebrow mb-3">PRESENÇA, UM BLOCO DE CADA VEZ</p>
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Seu tempo de estudo</h1>
          <p className="mb-8 mt-3 max-w-2xl text-sm leading-6 text-stone-600">Escolha a duração de cada bloco para se concentrar. Confirme sua presença ao concluir cada bloco e construa sua constância.</p>
          <FocusTimer />
        </main>
      </div>
    </div>
  );
}
