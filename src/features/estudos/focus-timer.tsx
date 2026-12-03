"use client";

import { DAILY_GOAL_BLOCKS, DAILY_GOAL_TIME_ZONE, DEFAULT_BLOCK_MINUTES } from "./daily-goal";
import { DailyGoalSelector } from "./daily-goal-selector";
import { useFocusSession } from "./use-focus-session";
import type { ConfirmationStatus } from "./focus-controller";
import { isStudyHistoryComplete } from "./activity-store";

const statusNames = {
  idle: "Pronto para começar", active: "Em foco", paused: "Sessão pausada",
  confirming: "Confirme sua presença", ended: "Sessão encerrada",
};
const confirmationMessages: Record<ConfirmationStatus["state"], { title: string; detail: string }> = {
  saving: { title: "Salvando confirmação", detail: "A proteção ainda está sendo verificada. Aguarde antes de sair." },
  protected: { title: "Confirmação protegida localmente", detail: "A confirmação está guardada neste navegador e ainda aguarda a gravação no histórico." },
  "at-risk": { title: "Confirmação em risco", detail: "A confirmação está apenas na memória desta página. Fechar ou atualizar pode causar perda." },
  saved: { title: "Estudo salvo", detail: "A confirmação foi comprovada no histórico de estudos." },
  "cleanup-pending": { title: "Estudo salvo, limpeza pendente", detail: "O estudo já está no histórico. Uma cópia ainda aguarda remoção da fila, sem gerar novo crédito." },
};
const recoveryMessages: Record<NonNullable<ConfirmationStatus["failure"]>, string> = {
  lock: "O navegador não conseguiu obter acesso para gravar a confirmação.",
  queue: "Não foi possível verificar a confirmação guardada.",
  history: "Não foi possível comprovar a gravação no histórico.",
  goal: "Não foi possível conferir a meta original do bloco.",
  cleanup: "Não foi possível retirar da fila a confirmação já salva.",
};
function time(milliseconds: number) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export function FocusTimer() {
  const { snapshot, savingGoal, goalError, selectGoal, start, pause, resume, confirm, end, retry, refresh } = useFocusSession();
  if (!snapshot) return <p className="panel p-6" role="status">Preparando seu espaço de foco…</p>;
  const { view, selection } = snapshot;
  const { session, daily, pending, saving, acquiring, ending, confirmations, queueIssue, historyAvailability } = view;
  const historyComplete = isStudyHistoryComplete(historyAvailability);
  const canRetry = queueIssue === "read-failed" || (queueIssue === null && confirmations.some(({ state }) =>
    state === "protected" || state === "at-risk" || state === "cleanup-pending"));
  const recoveryFailures = new Set(confirmations.flatMap(({ state, failure }) =>
    failure && state === "protected" ? [failure] : []));
  const status = session?.status ?? "idle";
  const last = session?.blocks.at(-1);
  const confirming = status === "confirming";
  const waitingForClock = session?.clockRecoveryAt !== undefined && view.now < session.clockRecoveryAt;
  const timing = session?.confirmationTiming;
  const remainingConfirmationMs = Math.min((last?.deadline ?? view.now) - view.now,
    timing ? timing.deadline - timing.observedAt : Infinity);
  const currentSession = status === "ended" ? null : session;
  const minutes = currentSession ? currentSession.blockMinutes ?? DEFAULT_BLOCK_MINUTES : selection.goal?.blockMinutes;
  const blockMs = (minutes ?? 0) * 60_000;
  const progress = confirming ? blockMs : currentSession?.partialMs ?? 0;
  const canStart = !!selection.goal && !savingGoal && !view.releaseFailed && !acquiring && !ending && !saving && !pending
    && (status === "idle" || status === "ended");
  return (
    <div>
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1.5fr)_minmax(280px,1fr)]">
        <section className="panel overflow-hidden" aria-labelledby="focus-title">
          <div className="panel-heading">
            <h2 id="focus-title">Bloco de foco{minutes !== undefined && ` · ${minutes} minutos`}</h2>
            <span className="demo-pill" role="status">{acquiring ? "Obtendo controle…" : ending ? "Encerrando…" : statusNames[status]}</span>
          </div>
          <div className="px-5 py-10 text-center sm:px-10">
            <p className="text-xs font-medium uppercase tracking-widest text-stone-500">{confirming ? "Bloco concluído" : "Tempo restante no bloco"}</p>
            <p className="my-6 font-mono text-7xl font-medium tracking-tighter text-emerald-950 sm:text-8xl" role="timer" aria-label="Tempo restante no bloco">{minutes === undefined ? "—" : time(blockMs - progress)}</p>
            {minutes !== undefined && <progress className="h-2 w-full max-w-sm accent-emerald-800" max={blockMs} value={progress} aria-label={`Progresso do bloco de ${minutes} minutos`} />}
            <p className="mt-3 text-xs leading-5 text-stone-500">Somente o tempo reconhecido durante o foco entra neste bloco.</p>
            {confirming && last && (
              <div className="mt-7 rounded-xl border border-emerald-200 bg-emerald-50 p-5" aria-labelledby="confirmation-title">
                <h3 id="confirmation-title" className="font-semibold text-emerald-950" role="status">Você concluiu um bloco. Está presente?</h3>
                {waitingForClock
                  ? <p className="mt-2 text-sm text-emerald-900" role="status">O relógio voltou. A confirmação fica suspensa até ele se recuperar. O prazo original continua correndo.</p>
                  : <p className="mt-2 text-sm text-emerald-900">Confirme em até <span role="timer" aria-label="Tempo restante para confirmar">{time(remainingConfirmationMs)}</span>. Sem confirmação no prazo, este bloco não conta.</p>}
                <button type="button" className="mt-4 min-h-11 rounded-lg bg-emerald-900 px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50" disabled={ending || waitingForClock} onClick={confirm}>Confirmar bloco</button>
              </div>
            )}
            {status === "paused" && <p className="mt-5 text-sm leading-6 text-stone-600" role="status">{last?.confirmedAt === null ? "O último bloco não foi confirmado no prazo ou mudou de data e não recebe crédito. " : ""}{waitingForClock ? "O relógio voltou. Aguarde até que ele alcance o último horário válido para retomar." : "Retome quando estiver pronto. O tempo em pausa não é contado."}</p>}
            <div className="mt-7 flex flex-wrap justify-center gap-3" role="group" aria-label="Controles da sessão">
              {(status === "idle" || status === "ended") && <button type="button" className="min-h-11 rounded-lg bg-emerald-900 px-6 py-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50" disabled={!canStart} onClick={() => void start()}>{acquiring ? "Obtendo controle…" : status === "ended" ? "Iniciar nova sessão" : "Iniciar sessão"}</button>}
              {status === "active" && <button type="button" className="calendar-control" onClick={pause} disabled={ending}>Pausar</button>}
              {status === "paused" && <button type="button" className="calendar-control" onClick={resume} disabled={ending || acquiring || savingGoal || !selection.goal || waitingForClock}>Retomar</button>}
              {(acquiring || (session && status !== "ended")) && <button type="button" className="calendar-control" onClick={() => void end()} disabled={ending}>{acquiring ? "Cancelar início" : "Encerrar sessão"}</button>}
            </div>
          </div>
        </section>
        <aside className="space-y-5" aria-label="Progresso e armazenamento">
          <section className="panel p-6" aria-labelledby="daily-title">
            <p className="eyebrow mb-3">SUA CONSTÂNCIA</p>
            <h2 id="daily-title" className="text-lg font-semibold">Meta diária</h2>
            <p className="mt-2 text-xs text-stone-500">{selection.goal?.date ?? "Data indisponível"} · {DAILY_GOAL_TIME_ZONE}</p>
            <DailyGoalSelector selection={selection} saving={savingGoal} error={goalError}
              disabled={savingGoal || acquiring || ending} onSelect={minutes => void selectGoal(minutes)} />
            {daily && <>
              <p className="mt-6 text-4xl font-semibold tracking-tight">{daily.confirmedBlocks}<span className="text-base font-normal text-stone-500">{historyComplete ? ` / ${DAILY_GOAL_BLOCKS} blocos salvos` : " blocos reconhecidos"}</span></p>
              <p className="mt-4 text-sm text-stone-600">{historyComplete ? "Tempo confirmado e salvo hoje" : "Tempo reconhecido hoje"}: <strong>{time(daily.confirmedSeconds * 1000)}</strong></p>
              {historyComplete && <>
                <progress className="mt-4 h-2 w-full accent-emerald-800" value={Math.min(daily.confirmedBlocks, DAILY_GOAL_BLOCKS)} max={DAILY_GOAL_BLOCKS} aria-label="Blocos salvos para a meta diária" />
                <p className="mt-3 text-sm leading-6 text-stone-600" role="status">{daily.validated ? "Meta diária atingida! Seu estudo de hoje foi validado." : "Dois blocos confirmados e salvos validam o dia. O histórico deste navegador também conta."}</p>
              </>}
            </>}
          </section>
          <section className="panel p-6" aria-labelledby="save-title">
            <h2 id="save-title" className="text-sm font-semibold">Seus registros</h2>
            <div className="mt-3 space-y-2 text-sm leading-6 text-stone-600" role="status">
              {Object.entries(confirmationMessages).map(([state, { title, detail }]) => {
                const count = confirmations.filter(confirmation => confirmation.state === state).length;
                return count > 0 && <p key={state}><strong>{title}{count > 1 && ` (${count})`}</strong>. {detail}</p>;
              })}
              {saving && !confirmations.some(({ state }) => state === "saving") && <p>Processando confirmações…</p>}
              {[...recoveryFailures].map(stage => <p key={stage}><strong>Falha de recuperação.</strong> {recoveryMessages[stage]}</p>)}
              {queueIssue && <p><strong>Falha de recuperação.</strong> {queueIssue === "read-failed"
                ? "Não foi possível ler as confirmações guardadas neste navegador."
                : "A lista de confirmações tem dados inconsistentes ou usa um formato desconhecido. Os dados foram preservados."}</p>}
              {!confirmations.length && !queueIssue && !saving && <p>Nenhuma confirmação pendente neste navegador.</p>}
            </div>
            {canRetry && <button type="button" className="calendar-control mt-4" disabled={saving} onClick={() => void retry()}>Tentar salvar novamente</button>}
            <button type="button" className="calendar-control mt-4" onClick={refresh}>Reler meta e histórico</button>
          </section>
        </aside>
      </div>
      {(view.controlError || !historyComplete) && <div className="mt-6 space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm leading-6 text-amber-950" role="alert">
        {view.controlError && <p>{view.controlError}</p>}
        {historyAvailability === "partial" && <p>Histórico parcial. Os blocos reconhecidos são exibidos sem validar a meta.</p>}
        {historyAvailability === "unavailable" && <p>Progresso indisponível. Não foi possível consultar o histórico de estudos ou a meta diária.</p>}
      </div>}
      <section className="mt-6 max-w-3xl text-xs leading-6 text-stone-600" aria-label="Como funciona">
        <p>Mantenha esta página visível durante o foco. Ao trocar de aba, o foco é pausado; lacunas longas, mudanças de data e regressões do relógio também exigem retomada. A confirmação tem prazo de 60 segundos e nunca é automática.</p>
        <p className="mt-2">Ao sair ou atualizar, você pode perder o progresso parcial e as confirmações que ainda estão só na memória. Confirmações protegidas podem ser recuperadas ao abrir Estudos. Sessões em andamento são encerradas ao sair. Uma aba pausada mantém o controle até encerrar a sessão; abas congeladas podem reter esse controle.</p>
        <p className="mt-2">O controle exige Web Locks em contexto seguro e protege apenas instâncias cooperantes da mesma origem e partição do navegador. Não há sincronização entre dispositivos ou perfis. Os blocos confirmados e salvos alimentam o dashboard e o calendário.</p>
      </section>
    </div>
  );
}
