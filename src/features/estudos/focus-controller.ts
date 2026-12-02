import { createFocusSession, transitionFocusSession, type Clock, type FocusAction, type FocusSession } from "./focus-session";
import { createFocusControl, type FocusControl } from "./focus-lock";
import { activitiesToFocusSessions, enqueuePendingConfirmation, hasOfficialConfirmation, isStudyHistoryComplete, readActivities, readStudyHistory, recoverPendingConfirmation, resolveGoalForActivities, type ActivityLockCoordinator, type ActivityResult, type ActivityStorage, type PendingConfirmationRecoveryResult, type StudyHistoryAvailability } from "./activity-store";
import { DAILY_GOAL_TIME_ZONE, dailyGoalDateAt, DEFAULT_BLOCK_MINUTES, type BlockMinutes } from "./daily-goal";
import { readPendingConfirmations, type PendingConfirmation } from "./pending-confirmations-store";
import { lockDailyGoal, readDailyGoal, selectDailyGoal } from "./daily-goal-store";
import { projectDailyGoalRecord } from "./daily-goal-reader";
import { projectGoalSelection, type DailyGoalSelection } from "./daily-goal-selection";
import { projectStudyDay, type StudyDayResult } from "./validate-study-day";

export const STUDY_TIME_ZONE = DAILY_GOAL_TIME_ZONE;
type RecoveryFailure = Extract<PendingConfirmationRecoveryResult, { ok: false }>;
type QueueIssue = Extract<ReturnType<typeof readPendingConfirmations>, { ok: false }>["error"];
export interface ConfirmationStatus {
  readonly id: string;
  readonly state: "saving" | "protected" | "at-risk" | "saved" | "cleanup-pending";
  readonly failure?: RecoveryFailure["stage"];
}
export interface FocusView {
  readonly session: FocusSession | null;
  readonly now: number;
  readonly acquiring: boolean;
  readonly ending: boolean;
  readonly saving: boolean;
  readonly pending: number;
  readonly confirmations: readonly ConfirmationStatus[];
  readonly queueIssue: QueueIssue | null;
  readonly historyUnavailable: boolean;
  readonly historyAvailability: StudyHistoryAvailability;
  readonly selection: DailyGoalSelection;
  readonly daily: StudyDayResult | null;
  readonly storageError: string;
  readonly controlError: string;
  readonly releaseFailed: boolean;
}
type ControllerAction = { type: "tick" | "pause" | "resume" | "visibility-lost" }
  | { type: "confirm"; blockId: number };

interface Options {
  storage: ActivityStorage;
  clock?: Clock;
  monotonicClock?: Clock;
  control?: FocusControl;
  coordinator?: ActivityLockCoordinator;
  canActivate?: () => boolean;
  /** Adaptador de testes. O histórico é relido pelo escritor oficial após a chamada. */
  persist?: (sessions: readonly FocusSession[]) => Promise<ActivityResult>;
}
const controlMessages: Record<string, string> = {
  busy: "Outra aba está usando uma sessão de estudos. Encerre-a antes de iniciar aqui.",
  "lock-unavailable": "Este navegador não oferece o controle exclusivo necessário. Use um navegador compatível com Web Locks em HTTPS ou localhost.",
  "release-failed": "Não foi possível confirmar a liberação da sessão. Atualize a página antes de iniciar novamente.",
};

// Recibos recentes para a interface: 12 blocos equivalem a uma hora na duração mínima.
const SAVED_CONFIRMATION_LIMIT = 12;

interface PendingEntry {
  readonly confirmation: PendingConfirmation;
  readonly session: FocusSession;
  staging?: ReturnType<typeof enqueuePendingConfirmation>;
  protection?: "writing" | "protected" | "failed";
}

/** Integração sem timers ou DOM. O motor autoriza e o histórico oficial comprova. */
export function createFocusController({ storage, clock = Date.now, control = createFocusControl(),
  monotonicClock = () => performance.now(), coordinator, canActivate = () => true, persist }: Options) {
  let disposed = false;
  let generation = 0;
  let sessionOrigin: { goal: PendingConfirmation["goal"]; startedAt: number } | undefined;
  let saveJob: Promise<void> | null = null;
  let protectionOnDispose: Promise<unknown> | undefined;
  let recoveryJob: Promise<void> | null = null;
  let recoveringId: string | undefined;
  let persistenceError = "";
  const pending = new Map<string, PendingEntry>();
  const observed = new Map<string, PendingConfirmation>();
  const proved = new Set<string>();
  const terminal = new Set<string>();
  const failures = new Map<string, RecoveryFailure["stage"]>();
  let queueIssue: QueueIssue | null = null;
  const queued = new Map<string, PendingConfirmation>();
  const listeners = new Set<() => void>();
  let dataDate: string | null | undefined;
  let projectDaily: ((now: number) => StudyDayResult) | undefined;
  let confirmationTimes: number[] = [];
  let lastCreditedAt = -Infinity;
  let nextCreditAt = Infinity;
  let view: FocusView = { session: null, now: clock(), acquiring: false, ending: false,
    saving: false, pending: 0, confirmations: [], queueIssue: null,
    historyUnavailable: true, historyAvailability: "unavailable",
    daily: null, selection: { goal: null, error: "" }, storageError: "", controlError: "", releaseFailed: false };

  function confirmationStatuses(): ConfirmationStatus[] {
    const statuses: ConfirmationStatus[] = [];
    for (const [id, confirmation] of observed) {
      const local = pending.get(id);
      const stored = queued.get(id);
      const inQueue = stored !== undefined && sameQueueEntry(stored, confirmation);
      const failure = failures.get(id);
      if (proved.has(id)) {
        const cleanupPending = inQueue || (queueIssue !== null && failure === "cleanup");
        statuses.push({ id, state: cleanupPending ? "cleanup-pending" : "saved" });
      } else if (inQueue) {
        statuses.push({ id, state: "protected", failure });
      } else if (local) {
        const state = queueIssue !== null && local.protection === "protected" ? "protected"
          : local.protection === "writing" ? "saving" : "at-risk";
        statuses.push({ id, state, failure });
      }
    }
    return statuses;
  }

  function sameQueueEntry(stored: PendingConfirmation, expected: PendingConfirmation) {
    const { block, goal } = stored;
    return stored.sessionId === expected.sessionId && stored.timeZone === expected.timeZone
      && stored.evidenceVersion === expected.evidenceVersion
      && goal.date === expected.goal.date && goal.blockMinutes === expected.goal.blockMinutes
      && goal.lockedAt === expected.goal.lockedAt
      && (Object.keys(block) as (keyof typeof block)[]).every(key => block[key] === expected.block[key]);
  }

  function forgetConfirmation(id: string) {
    terminal.delete(id);
    observed.delete(id);
    proved.delete(id);
    failures.delete(id);
  }

  function update(patch: Partial<FocusView>) {
    view = { ...view, ...patch, saving: saveJob !== null || recoveryJob !== null, pending: pending.size,
      confirmations: confirmationStatuses(), queueIssue };
    publish();
  }
  function publish() {
    if (!disposed) listeners.forEach(listener => listener());
  }
  function civilDate(now: number) {
    try { return dailyGoalDateAt(now); } catch { return null; }
  }
  function observedClock() {
    try { return clock(); } catch { return Number.NaN; }
  }
  function refresh() {
    if (!disposed) refreshData(observedClock());
  }
  function refreshData(now: number, session = view.session, date = civilDate(now)) {
    dataDate = date;
    projectDaily = undefined;
    confirmationTimes = [];
    lastCreditedAt = -Infinity;
    nextCreditAt = Infinity;
    let daily: StudyDayResult | null = null;
    const queue = readPendingConfirmations(storage);
    queueIssue = queue.ok ? null : queue.error;
    queued.clear();
    if (queue.ok) {
      for (const entry of queue.envelope.confirmations) {
        const id = entry.block.blockId;
        queued.set(id, entry);
        const previous = observed.get(id);
        if (!pending.has(id) && (!previous || !sameQueueEntry(entry, previous))) {
          observed.set(id, entry);
          proved.delete(id);
          failures.delete(id);
        }
        terminal.delete(id);
      }
    }
    const result = readStudyHistory(storage);
    for (const [id, entry] of observed) {
      if (result.ok) {
        if (hasOfficialConfirmation(result, entry)) proved.add(id);
        else proved.delete(id);
      }
      if (!proved.has(id)) terminal.delete(id);
      if (queue.ok && !queued.has(id)) {
        if (!saveJob && proved.has(id)) pending.delete(id);
        if (!pending.has(id) && id !== recoveringId) {
          if (proved.has(id)) {
            terminal.add(id);
            failures.delete(id);
          } else if (result.ok) forgetConfirmation(id);
        }
      }
    }
    // As entradas em andamento e as limpezas sem comprovação ficam fora do limite.
    for (const id of terminal) {
      if (terminal.size <= SAVED_CONFIRMATION_LIMIT) break;
      forgetConfirmation(id);
    }
    let selection: DailyGoalSelection = {
      goal: null, error: "Não foi possível identificar a data de hoje. Confira o relógio do dispositivo.",
    };
    const availability = date === null ? "unavailable" : result.availability;
    const error = date === null ? "invalid-clock" : result.error;
    if (date !== null) {
      const goal = result.goals && projectDailyGoalRecord(date, result.goals[date]);
      selection = projectGoalSelection(goal, result);
      if (goal && availability !== "unavailable") {
        const today = result.evidence.filter(({ block }) => block.date === date);
        const sessions = activitiesToFocusSessions(today);
        const effective = selection.goal ?? resolveGoalForActivities(goal.goal, today);
        projectDaily = instant => projectStudyDay({ date, now: instant, timeZone: STUDY_TIME_ZONE,
          sessions, goal: effective }, availability);
        // Um ajuste do relógio pode retirar ou restabelecer crédito no mesmo dia.
        confirmationTimes = today.map(({ block }) => block.confirmedAt);
        daily = projectAt(now);
      }
    }
    const historyUnavailable = !isStudyHistoryComplete(availability);
    const storageError = availability === "partial" ? "Histórico parcial. Apenas os blocos reconhecidos são exibidos."
      : error ? `Não foi possível carregar o histórico (${error}). O progresso diário está indisponível; nenhum dado foi apagado.`
      : persistenceError;
    update({ now, session, selection, daily, historyAvailability: availability, historyUnavailable, storageError });
  }
  function projectAt(now: number) {
    lastCreditedAt = -Infinity;
    nextCreditAt = Infinity;
    for (const time of confirmationTimes) {
      if (time <= now) lastCreditedAt = Math.max(lastCreditedAt, time);
      else nextCreditAt = Math.min(nextCreditAt, time);
    }
    return projectDaily?.(now) ?? null;
  }
  function updateTime(now: number, session: FocusSession | null, reconcile: boolean) {
    const date = civilDate(now);
    if (reconcile || (dataDate !== undefined && date !== dataDate)) {
      refreshData(now, session, date);
      return;
    }
    const previous = view.session;
    const previousNow = view.now;
    const previousDaily = view.daily;
    const daily = now < lastCreditedAt || now >= nextCreditAt ? projectAt(now) : previousDaily;
    view = { ...view, now, session, daily };
    // Mesmo em pausa, o motor observa cada tick para detectar regressões e lacunas.
    // A UI só precisa receber as mudanças visíveis, incluindo a janela de confirmação.
    if (daily !== previousDaily || session?.status !== previous?.status
      || session?.date !== previous?.date || session?.clockRecoveryAt !== previous?.clockRecoveryAt
      || session?.partialMs !== previous?.partialMs
      || (session?.status === "confirming" && (now !== previousNow
        || session.confirmationTiming?.observedAt !== previous?.confirmationTiming?.observedAt))) publish();
  }
  function failureMessage(result: Extract<PendingConfirmationRecoveryResult, { ok: false }>) {
    if (result.stage === "cleanup") {
      return `Histórico confirmado; limpeza da fila pendente (${result.error}). Tente novamente.`;
    }
    return `Confirmações ainda não salvas (${result.stage}: ${result.error}). Tente salvar novamente antes de sair.`;
  }

  function stage(entry: PendingEntry) {
    entry.protection = "writing";
    return enqueuePendingConfirmation(storage, entry.confirmation, coordinator).then(result => {
      if (disposed) return result;
      entry.protection = result.ok ? "protected" : "failed";
      if (!result.ok) failures.set(entry.confirmation.block.blockId, "queue");
      refresh();
      return result;
    });
  }

  function recordOutcome(id: string, result: PendingConfirmationRecoveryResult) {
    if (disposed) return;
    if (result.ok || result.stage === "cleanup") proved.add(id);
    if (result.ok) {
      // O escritor oficial já provou a ausência na fila sob lock.
      if (!pending.has(id)) terminal.add(id);
      failures.delete(id);
    } else failures.set(id, result.stage);
  }

  async function saveEntry(entry: PendingEntry): Promise<string> {
    const { confirmation } = entry;
    const staging = await (entry.staging ??= stage(entry));
    if (!staging.ok) {
      entry.staging = undefined;
      if (staging.error !== "write-failed") {
        return `Confirmações ainda não salvas. Proteção local não comprovada (${staging.error}). Tente novamente.`;
      }
    }

    let mode: "queued" | "fallback" | "verify" = staging.ok ? "queued" : "fallback";
    if (persist && staging.ok) {
      // Adaptadores existentes podem adquirir o lock de atividades eles próprios.
      try { await persist([entry.session]); } catch { /* A releitura decide se houve gravação. */ }
      mode = "verify";
    }
    const result = await recoverPendingConfirmation(storage, { confirmation, mode }, coordinator);
    const id = confirmation.block.blockId;
    if (result.ok) pending.delete(id);
    recordOutcome(id, result);
    if (result.ok) return "";
    if (result.stage === "queue" && result.error === "not-found") {
      entry.staging = undefined;
      entry.protection = "failed";
    }
    const message = failureMessage(result);
    return staging.ok ? message : `${message} Proteção local não comprovada (write-failed).`;
  }

  function save(): Promise<void> {
    if (saveJob) return saveJob;
    const [first] = pending.values();
    if (disposed || !first) return Promise.resolve();
    saveJob = Promise.resolve().then(async () => {
      let entry: PendingEntry | undefined = first;
      while (entry) {
        const error = await saveEntry(entry);
        if (!disposed) {
          persistenceError = error;
          refresh();
        }
        if (error) {
          // As confirmações mais novas já solicitaram proteção, mesmo quando
          // o histórico da primeira exige outra tentativa.
          if (disposed) await protectionOnDispose;
          else await Promise.all([...pending.values()].map(candidate => candidate.staging));
          break;
        }
        entry = disposed ? undefined : pending.values().next().value;
      }
    }).finally(() => {
      saveJob = null;
      protectionOnDispose = undefined;
      update({});
    });
    // Publique somente depois de registrar o job: assinantes podem chamar save().
    update({});
    return saveJob;
  }

  function recoverPending(): Promise<void> {
    if (recoveryJob) return recoveryJob;
    if (disposed) return Promise.resolve();
    recoveryJob = Promise.resolve().then(async () => {
      if (disposed) return;
      const queue = readPendingConfirmations(storage);
      if (!queue.ok) {
        persistenceError = failureMessage({ ...queue, stage: "queue" });
        return;
      }
      const errors: string[] = [];
      for (const confirmation of queue.envelope.confirmations) {
        if (disposed) break;
        const id = confirmation.block.blockId;
        // save() continua responsável por suas próprias entradas e tentativas.
        if (pending.has(id)) continue;
        observed.set(id, confirmation);
        terminal.delete(id);
        recoveringId = id;
        const result = await recoverPendingConfirmation(storage, { confirmation, mode: "queued" }, coordinator);
        recoveringId = undefined;
        if (disposed) return;
        const current = observed.get(id);
        if (current && sameQueueEntry(current, confirmation)) recordOutcome(id, result);
        if (!result.ok) errors.push(failureMessage(result));
        refresh();
      }
      if (errors.length || !pending.size) persistenceError = errors.join(" ");
    }).finally(() => {
      recoveryJob = null;
      if (disposed) update({});
      else refresh();
    });
    update({});
    return recoveryJob;
  }
  function closeSession(session: FocusSession): FocusSession {
    sessionOrigin = undefined;
    return { ...session, status: "ended", blocks: [], confirmationTiming: undefined };
  }

  function transition(action: FocusAction, observedAt?: number, reconcile = false) {
    if (disposed || view.ending || !view.session || view.session.status === "ended") return;
    const now = observedAt ?? observedClock();
    try {
      const previous = view.session;
      const next = transitionFocusSession(previous, action, () => now, undefined, monotonicClock());
      if (action.type === "confirm" && sessionOrigin && next.sessionId) {
        const block = next.blocks.at(-1);
        const prior = previous.blocks.at(-1);
        // Um confirm também pode concluir o bloco no próprio passo do motor.
        if (block?.blockId && block.id === action.blockId && block.confirmedAt !== null
          && (prior?.blockId !== block.blockId || prior.confirmedAt === null)) {
          const { goal, startedAt } = sessionOrigin;
          const confirmation: PendingConfirmation = {
            sessionId: next.sessionId, timeZone: next.timeZone,
            evidenceVersion: block.blockMinutes === undefined ? 1 : 2,
            block: { ...block, blockId: block.blockId, confirmedAt: block.confirmedAt,
              startedAt: block.startedAt ?? startedAt, blockMinutes: goal.blockMinutes },
            goal,
          };
          const entry: PendingEntry = { confirmation, session: { ...next, blocks: [block] } };
          pending.set(block.blockId, entry);
          observed.set(block.blockId, confirmation);
          entry.staging = stage(entry);
        }
      }
      if (action.type === "tick") updateTime(now, next, reconcile);
      else update({ session: next.status === "ended" ? closeSession(next) : next, now });
      if (action.type === "confirm") void save();
    } catch {
      // Um relógio inválido não deve manter uma sessão aparentemente ativa.
      ++generation;
      update({ session: closeSession(view.session!), acquiring: false, ending: true,
        controlError: "Não foi possível atualizar a sessão. Ela foi encerrada por segurança." });
      if (action.type === "tick") updateTime(now, view.session, reconcile);
      void releaseControl().finally(() => update({ ending: false }));
    }
  }
  async function releaseControl() {
    try {
      if ((await control.release()).ok) return;
    } catch {
      // Uma rejeição do adaptador também deixa a liberação sem confirmação.
    }
    update({ controlError: controlMessages["release-failed"], releaseFailed: true });
  }

  function isCurrent(token: number) {
    return !disposed && generation === token;
  }

  async function activate(token: number, requestedAt: number, requestedMinutes?: BlockMinutes) {
    const date = dailyGoalDateAt(requestedAt);
    function checkCurrent(now: number) {
      if (!isCurrent(token) || !canActivate()) throw new Error("Início cancelado. Mantenha a página visível.");
      if (dailyGoalDateAt(now) !== date) throw new Error("A data mudou. Tente iniciar novamente.");
      if (now < requestedAt) throw new Error("O relógio voltou. Tente iniciar novamente.");
    }

    checkCurrent(clock());
    const official = readDailyGoal(storage, date);
    if (!official.ok) throw new Error(`Não foi possível ler a meta diária (${official.error}).`);
    const history = readActivities(storage);
    if (!history.ok) throw new Error(`Não foi possível verificar o histórico (${history.error}).`);
    const effective = resolveGoalForActivities(official.goal, history.evidence);
    const minutes = requestedMinutes ?? effective.blockMinutes;

    function goalWriteError(operation: string, error: string) {
      if (error === "incompatible-evidence") return new Error("A duração é incompatível com os blocos já salvos para esta data.");
      if (error === "activities-unavailable") return new Error("Não foi possível verificar o histórico de estudos.");
      return new Error(`Não foi possível ${operation} a meta diária (${error}).`);
    }

    let guardError: unknown;
    const options = { coordinator, clock() {
      // O armazenamento chama este relógio dentro do lock antes de ler ou gravar a meta.
      try {
        const now = clock();
        checkCurrent(now);
        return now;
      } catch (error) {
        guardError = error;
        throw error;
      }
    } };

    if (minutes !== effective.blockMinutes) {
      const selection = await selectDailyGoal(storage, date, minutes, options);
      checkCurrent(clock());
      if (!selection.ok) throw guardError ?? goalWriteError("selecionar", selection.error);
    }

    const locked = await lockDailyGoal(storage, date, minutes, options);
    const now = clock();
    checkCurrent(now);
    if (!locked.ok) throw guardError ?? goalWriteError("bloquear", locked.error);
    if (!locked.goal.locked || now < locked.goal.lockedAt) {
      throw new Error("Não foi possível iniciar com o horário da meta bloqueada.");
    }
    const initial = createFocusSession(() => now, STUDY_TIME_ZONE, undefined,
      locked.goal.blockMinutes === DEFAULT_BLOCK_MINUTES ? undefined : locked.goal.blockMinutes);
    const { blockMinutes, lockedAt } = locked.goal;
    sessionOrigin = { goal: { date, blockMinutes, lockedAt }, startedAt: now };
    refreshData(now, transitionFocusSession(initial, { type: "start" }, () => now));
  }

  async function start(requestedMinutes?: BlockMinutes) {
    if (disposed || view.acquiring || view.ending || view.saving || pending.size
      || (view.session && view.session.status !== "ended") || view.releaseFailed) return;
    const token = ++generation;
    update({ acquiring: true, controlError: "" });
    try {
      const requestedAt = clock();
      if (!isCurrent(token)) return;
      const result = await control.acquire();
      if (!isCurrent(token)) return;
      if (!result.ok) {
        update({ controlError: controlMessages[result.error] ?? "Não foi possível obter o controle da sessão. Tente novamente." });
        return;
      }
      await activate(token, requestedAt, requestedMinutes);
    } catch (error) {
      if (!isCurrent(token)) return;
      update({ controlError: error instanceof Error ? error.message : "Não foi possível iniciar a sessão." });
      await releaseControl();
      if (isCurrent(token)) refresh();
    } finally {
      if (isCurrent(token)) update({ acquiring: false });
    }
  }

  async function resume() {
    const session = view.session;
    if (!session || session.status !== "paused" || view.acquiring || view.ending || disposed || !canActivate()) return;
    if (sessionOrigin?.goal.date === session.date) {
      transition({ type: "resume" });
      return;
    }

    let now: number;
    try {
      now = clock();
      if (dailyGoalDateAt(now) !== session.date || now < session.lastObservedAt
        || (session.clockRecoveryAt !== undefined && now < session.clockRecoveryAt)) {
        transition({ type: "resume" }, now);
        return;
      }
    } catch {
      await end();
      return;
    }

    // O motor já descartou o parcial e pausou na virada. A nova data
    // exige uma nova meta e um novo motor, sob o mesmo controle exclusivo.
    const token = ++generation;
    update({ acquiring: true, controlError: "" });
    try { await activate(token, now); }
    catch (error) {
      if (isCurrent(token)) {
        update({ controlError: error instanceof Error ? error.message : "Não foi possível retomar a sessão." });
        refresh();
      }
    } finally {
      if (isCurrent(token)) update({ acquiring: false });
    }
  }

  async function end() {
    if (disposed || view.ending) return;
    ++generation;
    if (view.session && view.session.status !== "ended") transition({ type: "end" });
    update({ acquiring: false, ending: true });
    try {
      await releaseControl();
      // Mantém pendências mesmo se o salvamento falhar; iniciar outra sessão fica
      // indisponível até salvar. Encerrar não significa descartar evidências.
      await save();
    } finally { update({ ending: false }); }
  }
  function tick(reconcile = false) {
    if (disposed) return;
    const now = observedClock();
    if (view.session && view.session.status !== "ended" && !view.ending) {
      transition({ type: "tick" }, now, reconcile);
    } else {
      updateTime(now, view.session, reconcile);
    }
  }
  async function dispose() {
    if (disposed) return;
    // Cada escrita solicitada já possui sua entrada e pode terminar após a desmontagem.
    disposed = true;
    ++generation;
    listeners.clear();
    sessionOrigin = undefined;
    if (saveJob) {
      const writing = [...pending.values()].filter(entry => entry.protection === "writing");
      if (writing.length) protectionOnDispose = Promise.all(writing.map(entry => entry.staging));
    }
    pending.clear();
    observed.clear();
    proved.clear();
    terminal.clear();
    failures.clear();
    queued.clear();
    queueIssue = null;
    projectDaily = undefined;
    confirmationTimes = [];
    update({ session: null, acquiring: false, ending: false, daily: null,
      historyUnavailable: true, historyAvailability: "unavailable",
      selection: { goal: null, error: "" } });
    const result = await control.dispose();
    if (!result.ok) update({ controlError: controlMessages[result.error], releaseFailed: true });
  }
  return { getSnapshot: () => view, subscribe(listener: () => void) {
    if (!disposed) listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, start, act(action: ControllerAction) {
    if (action.type === "resume") return resume();
    transition(action);
  }, end, save, recoverPending, refresh, tick, dispose };
}
export type FocusController = ReturnType<typeof createFocusController>;
