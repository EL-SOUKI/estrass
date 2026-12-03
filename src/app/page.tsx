import { Icon } from "@/components/icon";
import { Sidebar } from "@/components/sidebar";
import { StudyDashboard } from "@/features/dashboard/study-dashboard";

function SoonBadge() {
  return <span className="soon-badge">Em breve</span>;
}

export default function Home() {
  return (
    <div className="dashboard-shell">
      <a className="skip-link" href="#conteudo">Pular para o conteúdo</a>
      <Sidebar active="inicio" />

      <div className="min-w-0">
        <header className="topbar"><span className="text-sm text-stone-500">Meu espaço <span className="mx-3 text-stone-300" aria-hidden="true">/</span> <span className="font-medium text-stone-800">Início</span></span><span className="demo-pill"><span className="status-dot" /> Armazenamento local</span></header>
        <main id="conteudo" tabIndex={-1} className="main-content">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4"><div><p className="eyebrow mb-3">SEU FUTURO COMEÇA COM CONSTÂNCIA</p><h1 className="text-3xl font-semibold tracking-tight text-stone-900 sm:text-4xl">Boas-vindas ao Estrass<span className="text-emerald-700">.</span></h1><p className="mt-3 max-w-xl text-sm leading-6 text-stone-600">Um lugar para organizar seus estudos jurídicos, praticar e acompanhar cada conquista da sua jornada.</p></div><span className="rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-600">Visão geral</span></div>

          <StudyDashboard>
            <section className="panel" aria-labelledby="steps-title"><div className="panel-heading"><h2 id="steps-title">Um passo de cada vez</h2><Icon name="sparkles" className="h-4 w-4 text-emerald-700" /></div><p className="px-6 pt-5 text-sm leading-6 text-stone-500">Sua rotina de estudos, com mais direção.</p><ol className="space-y-6 p-6">{[{ title: "Organize sua rotina", text: "Reserve um espaço para aprender todos os dias." }, { title: "Pratique o que aprendeu", text: "Transforme conhecimento em confiança." }, { title: "Veja sua evolução", text: "Reconheça cada avanço no seu caminho." }].map((step, index) => <li key={step.title} className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-xs font-semibold text-emerald-800">0{index + 1}</span><div><h3 className="text-sm font-semibold">{step.title}</h3><p className="mt-1 text-xs leading-5 text-stone-500">{step.text}</p></div></li>)}</ol><p className="mx-6 mb-6 border-t border-stone-100 pt-4 text-xs leading-5 text-stone-500">A prática com questões jurídicas estará disponível em breve.</p></section>
          </StudyDashboard>

          <section className="tutor-card mt-6" aria-labelledby="tutor-title"><span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/10 text-emerald-200"><Icon name="sparkles" /></span><div className="flex-1"><div className="flex flex-wrap items-center gap-3"><h2 id="tutor-title" className="text-base font-semibold">Uma nova forma de aprender Direito</h2><SoonBadge /></div><p className="mt-2 text-sm leading-6 text-emerald-50/75">O Tutor IA está nos planos do Estrass para apoiar seus estudos. Vamos construir essa jornada juntos.</p></div><Icon name="arrow" className="hidden text-emerald-200 sm:block" /></section>
          <footer className="mt-8 flex flex-wrap justify-between gap-2 text-xs leading-5 text-stone-500"><p>Estrass · Seu próximo passo no Direito.</p><p>Os registros ficam neste navegador.</p></footer>
        </main>
      </div>
    </div>
  );
}
