import Link from "next/link";
import { Icon, type IconName } from "./icon";

const navigation: { label: string; icon: IconName }[] = [
  { label: "Questões", icon: "questions" },
  { label: "Vade Mecum", icon: "book" },
  { label: "Tutor IA", icon: "sparkles" },
  { label: "Configurações", icon: "settings" },
];

export function Sidebar({ active }: { active: "inicio" | "calendario" | "estudos" }) {
  return (
      <aside className="sidebar" aria-label="Menu lateral">
        <div className="brand"><span className="brand-mark" aria-hidden="true">E</span><div><span className="text-2xl font-bold tracking-tight">Estrass</span><p className="text-xs text-white/65">Seu próximo passo no Direito.</p></div></div>
        <p className="nav-caption">SEU ESPAÇO DE ESTUDOS</p>
        <nav aria-label="Navegação principal">
          <ul className="nav-list">
            <li><Link className={`nav-item ${active === "inicio" ? "nav-active" : ""}`} href="/" aria-current={active === "inicio" ? "page" : undefined}><Icon name="home" /><span>Início</span>{active === "inicio" && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-emerald-300" />}</Link></li>
            <li><Link className={`nav-item ${active === "calendario" ? "nav-active" : ""}`} href="/calendario" aria-current={active === "calendario" ? "page" : undefined}><Icon name="calendar" /><span>Calendário</span></Link></li>
            <li><Link className={`nav-item ${active === "estudos" ? "nav-active" : ""}`} href="/estudos" aria-current={active === "estudos" ? "page" : undefined}><Icon name="clock" /><span>Estudos</span></Link></li>
            {navigation.map((item) => <li key={item.label}><button className="nav-item" disabled><Icon name={item.icon} /><span>{item.label}</span><span className="soon-badge">Em breve</span></button></li>)}
          </ul>
        </nav>
        <div className="sidebar-note"><Icon name="book" /><p>Conhecimento que abre caminhos.</p><span>Um dia de estudo por vez.</span></div>
        <div className="sidebar-footer"><span className="status-dot" /> Estrass · Versão inicial</div>
      </aside>
  );
}
