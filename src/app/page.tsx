import { Icon, type IconName } from "@/components/icon";
import { Sidebar } from "@/components/sidebar";

const summaries: { label: string; value: string; unit: string; description: string; icon: IconName; color: string }[] = [
  { label: "Tempo de estudo", value: "0", unit: "h", description: "Sua dedicação nesta semana", icon: "clock", color: "bg-emerald-50 text-emerald-800" },
  { label: "Streak de estudos", value: "0", unit: "dias", description: "Dias consecutivos de estudo", icon: "flame", color: "bg-orange-50 text-orange-800" },
  { label: "Questões respondidas", value: "0", unit: "", description: "Cada questão é um novo passo", icon: "questions", color: "bg-blue-50 text-blue-800" },
  { label: "Disciplinas", value: "0", unit: "", description: "Áreas do Direito em estudo", icon: "book", color: "bg-violet-50 text-violet-800" },
];

function SoonBadge() {
  return <span className="soon-badge">Em breve</span>;
}

export default function Home() {
  return (
    <div className="dashboard-shell">
      <a className="skip-link" href="#conteudo">Pular para o conteúdo</a>
      <Sidebar active="inicio" />

      <div className="min-w-0">
        <header className="topbar"><span className="text-sm text-stone-500">Meu espaço <span className="mx-3 text-stone-300" aria-hidden="true">/</span> <span className="font-medium text-stone-800">Início</span></span><span className="demo-pill"><span className="status-dot" /> Ambiente de demonstração</span></header>
        <main id="conteudo" tabIndex={-1} className="main-content">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4"><div><p className="eyebrow mb-3">SEU FUTURO COMEÇA COM CONSTÂNCIA</p><h1 className="text-3xl font-semibold tracking-tight text-stone-900 sm:text-4xl">Boas-vindas ao Estrass<span className="text-emerald-700">.</span></h1><p className="mt-3 max-w-xl text-sm leading-6 text-stone-600">Um lugar para organizar seus estudos jurídicos, praticar e acompanhar cada conquista da sua jornada.</p></div><span className="rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-600">Visão geral</span></div>

          <section aria-labelledby="summary-title"><div className="mb-4 flex flex-wrap items-center justify-between gap-2"><h2 id="summary-title" className="text-base font-semibold">Seu estudo em números</h2><span className="text-xs text-stone-500">Dados simulados · demonstração</span></div><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{summaries.map((item) => <article className="summary-card" key={item.label}><div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium text-stone-600">{item.label}</h3><span className={`rounded-xl p-2.5 ${item.color}`}><Icon name={item.icon} /></span></div><p className="my-4 flex items-baseline gap-2"><span className="text-4xl font-semibold tracking-tight">{item.value}</span><span className="text-sm text-stone-500">{item.unit}</span></p><p className="text-xs leading-5 text-stone-500">{item.description}</p></article>)}</div></section>

          <div className="mt-8 grid gap-6 xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
            <section className="panel" aria-labelledby="journey-title"><div className="panel-heading"><h2 id="journey-title">Acompanhe sua jornada</h2><span className="text-xs font-medium text-stone-500">Estado inicial</span></div><div className="empty-state"><div className="empty-illustration" aria-hidden="true"><span className="illustration-orbit" /><Icon name="book" className="relative h-12 w-12" /><span className="illustration-spark">✦</span></div><h3 className="mt-6 text-xl font-semibold tracking-tight">Toda conquista tem um começo</h3><p className="mx-auto mt-3 max-w-sm text-sm leading-6 text-stone-500">Ainda não há estudos registrados nesta demonstração. Em breve, este espaço vai mostrar sua evolução e ajudar a manter o ritmo.</p><div className="mt-6 inline-flex items-center gap-2 rounded-lg bg-stone-100 px-4 py-2.5 text-xs font-medium text-stone-600"><Icon name="calendar" className="h-4 w-4" /> Acompanhamento dos estudos <SoonBadge /></div></div></section>

            <section className="panel" aria-labelledby="steps-title"><div className="panel-heading"><h2 id="steps-title">Um passo de cada vez</h2><Icon name="sparkles" className="h-4 w-4 text-emerald-700" /></div><p className="px-6 pt-5 text-sm leading-6 text-stone-500">Sua rotina de estudos, com mais direção.</p><ol className="space-y-6 p-6">{[{ title: "Organize sua rotina", text: "Reserve um espaço para aprender todos os dias." }, { title: "Pratique o que aprendeu", text: "Transforme conhecimento em confiança." }, { title: "Veja sua evolução", text: "Reconheça cada avanço no seu caminho." }].map((step, index) => <li key={step.title} className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-xs font-semibold text-emerald-800">0{index + 1}</span><div><h3 className="text-sm font-semibold">{step.title}</h3><p className="mt-1 text-xs leading-5 text-stone-500">{step.text}</p></div></li>)}</ol><p className="mx-6 mb-6 border-t border-stone-100 pt-4 text-xs leading-5 text-stone-500">Planejamento, prática e acompanhamento: funcionalidades em breve.</p></section>
          </div>

          <section className="tutor-card mt-6" aria-labelledby="tutor-title"><span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/10 text-emerald-200"><Icon name="sparkles" /></span><div className="flex-1"><div className="flex flex-wrap items-center gap-3"><h2 id="tutor-title" className="text-base font-semibold">Uma nova forma de aprender Direito</h2><SoonBadge /></div><p className="mt-2 text-sm leading-6 text-emerald-50/75">O Tutor IA está nos planos do Estrass para apoiar seus estudos. Vamos construir essa jornada juntos.</p></div><Icon name="arrow" className="hidden text-emerald-200 sm:block" /></section>
          <footer className="mt-8 flex flex-wrap justify-between gap-2 text-xs leading-5 text-stone-500"><p>Estrass · Seu próximo passo no Direito.</p><p>Prévia visual · Sem dados pessoais ou registros reais.</p></footer>
        </main>
      </div>
    </div>
  );
}
