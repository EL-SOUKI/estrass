import { createFocusSession, transitionFocusSession, type Clock, type FocusAction, type FocusSession } from "./focus-session";
import { createFocusControl, type FocusControl } from "./focus-lock";
import { activitiesToFocusSessions, enqueuePendingConfirmation, readActivities, recoverPendingConfirmation, resolveGoalForActivities, type ActivityLockCoordinator, type ActivityResult, type ActivityStorage, type PendingConfirmationRecoveryResult } from "./activity-store";
import { DAILY_GOAL_TIME_ZONE, dailyGoalDateAt, DEFAULT_BLOCK_MINUTES, type BlockMinutes } from "./daily-goal";
import { readPendingConfirmations, type PendingConfirmation } from "./pending-confirmations-store";
import { lockDailyGoal, readDailyGoal, selectDailyGoal } from "./daily-goal-store";
import { validateStudyDay, type StudyDayResult } from "./validate-study-day";

export const STUDY_TIME_ZONE = DAILY_GOAL_TIME_ZONE;
export interface FocusView {
  readonly session: FocusSession | null;
  readonly now: number;
  readonly acquiring: boolean;
  readonly ending: boolean;
  readonly saving: boolean;
  readonly pending: number;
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

interface PendingEntry {
  readonly confirmation: PendingConfirmation;
  readonly session: FocusSession;
  staging?: ReturnType<typeof enqueuePendingConfirmation>;
}

/** Integração sem timers ou DOM. O motor autoriza e o histórico oficial comprova. */
export function createFocusController({ storage, clock = Date.now, control = createFocusControl(),
  monotonicClock = () => performance.now(), coordinator, canActivate = () => true, persist }: Options) {
  let disposed = false;
  let generation = 0;
  let sessionOrigin: { goal: PendingConfirmation["goal"]; startedAt: number } | undefined;
  let saveJob: Promise<void> | null = null;
  let recoveryJob: Promise<void> | null = null;
  let persistenceError = "";
  const pending = new Map<string, PendingEntry>();
  const listeners = new Set<() => void>();
  let view: FocusView = { session: null, now: clock(), acquiring: false, ending: false,
    saving: false, pending: 0, daily: null, storageError: "", controlError: "", releaseFailed: false };
  function update(patch: Partial<FocusView>) {
    view = { ...view, ...patch, saving: saveJob !== null || recoveryJob !== null, pending: pending.size };
    if (!disposed) listeners.forEach(listener => listener());
  }
  function refresh() {
    if (disposed) return;
    const now = clock();
    let daily: StudyDayResult | null = null;
    let error: string | undefined;
    try {
      const date = dailyGoalDateAt(now);
      const goal = readDailyGoal(storage, date);
      const result = readActivities(storage);
      if (!goal.ok) error = goal.error;
      else if (!result.ok) error = result.error;
      else daily = validateStudyDay({ date, now, timeZone: STUDY_TIME_ZONE,
        sessions: activitiesToFocusSessions(result.evidence), goal: resolveGoalForActivities(goal.goal, result.evidence) });
    } catch { error = "invalid-clock"; }
    update({ now, daily, storageError: error
      ? `Não foi possível carregar o histórico (${error}). O progresso diário está indisponível; nenhum dado foi apagado.`
      : persistenceError });
  }
  function failureMessage(result: Extract<PendingConfirmationRecoveryResult, { ok: false }>) {
    if (result.stage === "cleanup") {
      return `Histórico confirmado; limpeza da fila pendente (${result.error}). Tente novamente.`;
    }
    return `Confirmações ainda não salvas (${result.stage}: ${result.error}). Tente salvar novamente antes de sair.`;
  }

  async function saveEntry(entry: PendingEntry): Promise<string> {
    const { confirmation } = entry;
    const staging = await (entry.staging ??= enqueuePendingConfirmation(storage, confirmation, coordinator));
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
    if (result.ok) return "";
    if (result.stage === "queue" && result.error === "not-found") entry.staging = undefined;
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
        if (!error) pending.delete(entry.confirmation.block.blockId);
        persistenceError = error;
        refresh();
        if (error) {
          // As confirmações mais novas já solicitaram proteção, mesmo quando
          // o histórico da primeira exige outra tentativa.
          await Promise.all([...pending.values()].map(candidate => candidate.staging));
          break;
        }
        entry = disposed ? undefined : pending.values().next().value;
      }
    }).finally(() => { saveJob = null; update({}); });
    // Publique somente depois de registrar o job: assinantes podem chamar save().
    update({});
    return saveJob;
  }

  function recoverPending(): Promise<void> {
    if (recoveryJob) return recoveryJob;
    if (disposed) return Promise.resolve();
    recoveryJob = Promise.resolve().then(async () => {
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
        const result = await recoverPendingConfirmation(storage, { confirmation, mode: "queued" }, coordinator);
        if (!result.ok) errors.push(failureMessage(result));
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
  function transition(action: FocusAction, observedAt?: number) {
    if (disposed || view.ending || !view.session || view.session.status === "ended") return;
    try {
      const now = observedAt ?? clock();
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
          pending.set(block.blockId, { confirmation, session: { ...next, blocks: [block] },
            staging: enqueuePendingConfirmation(storage, confirmation, coordinator) });
        }
      }
      update({ session: next, now });
      if (action.type === "confirm") void save();
    } catch {
      // Um relógio inválido não deve manter uma sessão aparentemente ativa.
      ++generation;
      update({ session: { ...view.session!, status: "ended" }, acquiring: false, ending: true,
        controlError: "Não foi possível atualizar a sessão. Ela foi encerrada por segurança." });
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
    update({ session: transitionFocusSession(initial, { type: "start" }, () => now), now, controlError: "" });
    refresh();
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
      if (isCurrent(token)) update({ controlError: error instanceof Error ? error.message : "Não foi possível retomar a sessão." });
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
  function tick() {
    if (disposed) return;
    transition({ type: "tick" });
    refresh();
  }
  async function dispose() {
    if (disposed) return;
    // O hook remove timers/listeners antes; callbacks assíncronos não notificam
    // consumidores desmontados. Escrita já solicitada pode terminar normalmente.
    listeners.clear();
    if (view.session && view.session.status !== "ended") transition({ type: "end" });
    disposed = true;
    ++generation;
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
