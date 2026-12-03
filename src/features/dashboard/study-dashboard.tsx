"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Icon, type IconName } from "@/components/icon";
import type { ActivityStorage } from "../estudos/activity-store";
import { presentDashboard } from "./dashboard-presentation";
import type { DashboardProjection } from "./dashboard-projection";
import { connectDashboardSource } from "./dashboard-source";

const storage: ActivityStorage = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

type SummaryCardProps = {
  label: string;
  icon: IconName;
  color: string;
  description: string;
  value?: string;
  unit?: string;
};

function SummaryCard({ label, icon, color, description, value, unit }: SummaryCardProps) {
  return (
    <article className="summary-card">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-stone-600">{label}</h3>
        <span className={`rounded-xl p-2.5 ${color}`}><Icon name={icon} /></span>
      </div>
      {value === undefined
        ? <p className="my-4 flex min-h-10 items-center"><span className="soon-badge text-stone-600">Em breve</span></p>
        : (
          <p className="my-4 flex flex-wrap items-baseline gap-x-2" aria-hidden={unit === undefined ? true : undefined}>
            <span className="text-4xl font-semibold tracking-tight">{value}</span>
            {unit && <span className="text-sm text-stone-500">{unit}</span>}
          </p>
        )}
      <p className="text-xs leading-5 text-stone-500">{description}</p>
    </article>
  );
}

export function StudyDashboard({ children }: { children: React.ReactNode }) {
  const [projection, setProjection] = useState<DashboardProjection | null>(null);
  useEffect(() => connectDashboardSource(storage, setProjection), []);

  const { weeklyTime, streak, journey } = presentDashboard(projection);
  return (
    <>
      <section aria-labelledby="summary-title">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 id="summary-title" className="text-base font-semibold">Seu estudo em números</h2>
          <span className="text-xs text-stone-500">Registros deste navegador</span>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <SummaryCard label="Tempo de estudo" icon="clock" color="bg-emerald-50 text-emerald-800" {...weeklyTime} />
          <SummaryCard label="Streak de estudos" icon="flame" color="bg-orange-50 text-orange-800" {...streak} />
          <SummaryCard label="Questões respondidas" icon="questions" color="bg-blue-50 text-blue-800" description="Prática com questões jurídicas" />
          <SummaryCard label="Disciplinas" icon="book" color="bg-violet-50 text-violet-800" description="Organização dos estudos por disciplina" />
        </div>
      </section>

      <div className="mt-8 grid gap-6 xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <section className="panel" aria-labelledby="journey-title">
          <div className="panel-heading">
            <h2 id="journey-title">Acompanhe sua jornada</h2>
            <span className="text-xs font-medium text-stone-500">{journey.status}</span>
          </div>
          <div className="empty-state">
            <div className="empty-illustration" aria-hidden="true">
              <span className="illustration-orbit" />
              <Icon name="book" className="relative h-12 w-12" />
              <span className="illustration-spark">✦</span>
            </div>
            <div role="status">
              <h3 className="mt-6 text-xl font-semibold tracking-tight">{journey.title}</h3>
              <p className="mx-auto mt-3 max-w-sm text-sm leading-6 text-stone-500">{journey.description}</p>
            </div>
            {journey.action && (
              <Link href={journey.action.href} className="mt-6 inline-flex items-center gap-2 rounded-lg bg-stone-100 px-4 py-2.5 text-xs font-medium text-stone-600 hover:bg-stone-200">
                <Icon name={journey.action.icon} className="h-4 w-4" /> {journey.action.label}
              </Link>
            )}
          </div>
        </section>
        {children}
      </div>
    </>
  );
}
