import { createFocusSession, transitionFocusSession, type Clock, type FocusAction, type FocusSession } from "./focus-session";
import { createFocusControl, type FocusControl } from "./focus-lock";
import { activitiesToFocusSessions, appendActivities, readActivities, type ActivityResult, type ActivityStorage } from "./activity-store";
import { validateStudyDay, type StudyDayResult } from "./validate-study-day";

export const STUDY_TIME_ZONE = "America/Sao_Paulo";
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
interface Options {
  storage: ActivityStorage;
  clock?: Clock;
  control?: FocusControl;
  persist?: (sessions: readonly FocusSession[]) => Promise<ActivityResult>;
}
const controlMessages: Record<string, string> = {
  busy: "Outra aba está usando uma sessão de estudos. Encerre-a antes de iniciar aqui.",
  "lock-unavailable": "Este navegador não oferece o controle exclusivo necessário. Use um navegador compatível com Web Locks em HTTPS ou localhost.",
  "release-failed": "Não foi possível confirmar a liberação da sessão. Atualize a página antes de iniciar novamente.",
};

/** Integração sem timers ou DOM. Os motores continuam como fonte de verdade.
 * Pendências vivem somente nesta instância; sair da página pode perdê-las.
 * Não recria storage, regras de crédito nem recuperação de sessões. */
export function createFocusController({ storage, clock = Date.now, control = createFocusControl(), persist = sessions => appendActivities(storage, sessions) }: Options) {
  let disposed = false;
  let generation = 0;
  let saveJob: Promise<void> | null = null;
  const pending = new Map<string, FocusSession>();
  const listeners = new Set<() => void>();
  let view: FocusView = { session: null, now: clock(), acquiring: false, ending: false,
    saving: false, pending: 0, daily: null, storageError: "", controlError: "", releaseFailed: false };
  function update(patch: Partial<FocusView>) {
    view = { ...view, ...patch, pending: pending.size };
    if (!disposed) listeners.forEach(listener => listener());
  }
  function refresh() {
    if (disposed) return;
    const now = clock();
    const result = readActivities(storage);
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: STUDY_TIME_ZONE,
      year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    update({ now, daily: result.ok ? validateStudyDay({ date, now, timeZone: STUDY_TIME_ZONE,
      sessions: activitiesToFocusSessions(result.evidence) }) : null,
    storageError: result.ok ? (pending.size ? view.storageError : "")
      : `Não foi possível carregar o histórico (${result.error}). O progresso diário está indisponível; nenhum dado foi apagado.` });
  }
  function save(): Promise<void> {
    if (saveJob) return saveJob;
    if (pending.size === 0) return Promise.resolve();
    update({ saving: true });
    saveJob = Promise.resolve().then(async () => {
      while (pending.size) {
        const batch = [...pending.entries()];
        let result: ActivityResult;
        try { result = await persist(batch.map(([, session]) => session)); }
        catch { result = { ok: false, evidence: [], rejectedRecords: 0, error: "write-failed" }; }
        if (!result.ok) {
          update({ storageError: `Confirmações ainda não salvas (${result.error}). Tente salvar novamente antes de sair.` });
          break;
        }
        for (const [id] of batch) pending.delete(id);
        update({ storageError: "" });
        refresh();
      }
    }).finally(() => { saveJob = null; update({ saving: false }); });
    return saveJob;
  }
  function transition(action: FocusAction) {
    if (disposed || view.ending || !view.session || view.session.status === "ended") return;
    try {
      const now = clock();
      const previous = view.session;
      const next = transitionFocusSession(previous, action, () => now);
      // Só envia blocos recém-confirmados; não transmite pendências do motor.
      for (const block of next.blocks) {
        if (block.confirmedAt !== null && previous.blocks.find(b => b.blockId === block.blockId)?.confirmedAt === null) {
          pending.set(block.blockId!, { ...next, blocks: [block] });
        }
      }
      update({ session: next, now });
      if (pending.size && !saveJob && action.type === "confirm") void save();
    } catch {
      // Um relógio inválido não deve manter uma sessão aparentemente ativa.
      update({ session: { ...view.session!, status: "ended" }, controlError: "Não foi possível atualizar a sessão. Ela foi encerrada por segurança." });
      void control.release().then(result => { if (!result.ok) update({ controlError: controlMessages[result.error], releaseFailed: true }); });
    }
  }
  async function start() {
    if (disposed || view.acquiring || view.ending || view.saving || pending.size
      || (view.session && view.session.status !== "ended") || view.releaseFailed) return;
    const token = ++generation;
    update({ acquiring: true, controlError: "" });
    try {
      const result = await control.acquire();
      if (disposed || generation !== token) return;
      if (!result.ok) {
        update({ controlError: controlMessages[result.error] ?? "Não foi possível obter o controle da sessão. Tente novamente." });
        return;
      }
      const now = clock();
      const initial = createFocusSession(() => now, STUDY_TIME_ZONE);
      update({ session: transitionFocusSession(initial, { type: "start" }, () => now), now });
    } catch {
      update({ controlError: "Não foi possível iniciar a sessão." });
      const result = await control.release();
      if (!result.ok) update({ controlError: controlMessages[result.error], releaseFailed: true });
    } finally {
      if (generation === token) update({ acquiring: false });
    }
  }
  async function end() {
    if (disposed || view.ending) return;
    ++generation;
    if (view.session && view.session.status !== "ended") transition({ type: "end" });
    update({ acquiring: false, ending: true });
    try {
      const result = await control.release();
      if (!result.ok) update({ controlError: controlMessages[result.error], releaseFailed: true });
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
    if (view.session && view.session.status !== "ended") transition({ type: "end" });
    disposed = true;
    ++generation;
    listeners.clear();
    const result = await control.dispose();
    if (!result.ok) update({ controlError: controlMessages[result.error], releaseFailed: true });
  }
  return { getSnapshot: () => view, subscribe(listener: () => void) {
    if (!disposed) listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, start, act: (action: { type: "tick" | "pause" | "resume" | "visibility-lost" } | { type: "confirm"; blockId: number }) => transition(action), end, save, refresh, tick, dispose };
}
export type FocusController = ReturnType<typeof createFocusController>;
