import type { FocusController, FocusView } from "./focus-controller";

/** Ambiente injetável para verificar a limpeza sem depender de React/DOM. */
export interface FocusRuntime {
  visible(): boolean;
  everySecond(callback: () => void): () => void;
  onVisibility(callback: () => void): () => void;
  onHistory(callback: () => void): () => void;
}

export function hasUnsavedFocusProgress(
  { confirmations, session, now }: FocusView,
  clock = { now, date: session?.date, monotonic: session?.confirmationTiming?.observedAt },
): boolean {
  if (confirmations.some(({ state }) => state === "saving" || state === "at-risk")) return true;
  if (!session || session.status === "ended" || clock.date !== session.date) return false;
  if (session.partialMs > 0) return true;
  const last = session.blocks.at(-1);
  const timing = session.confirmationTiming;
  return session.status === "confirming" && !!last && clock.now <= last.deadline
    && (!timing || (clock.monotonic !== undefined
      && clock.monotonic >= timing.observedAt && clock.monotonic <= timing.deadline));
}

export async function retryFocusConfirmations(controller: FocusController) {
  if (controller.getSnapshot().saving) return;
  await controller.save();
  await controller.recoverPending();
}

export function connectFocusRuntime(controller: FocusController, runtime: FocusRuntime) {
  const stopTimer = runtime.everySecond(() => { if (runtime.visible()) controller.tick(); });
  const stopVisibility = runtime.onVisibility(() => {
    if (runtime.visible()) controller.tick();
    else controller.act({ type: "visibility-lost" });
  });
  const stopHistory = runtime.onHistory(() => controller.refresh());
  controller.refresh();
  if (controller.getSnapshot().confirmations.some(({ state }) => state === "protected" || state === "cleanup-pending")) {
    void controller.recoverPending();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    stopTimer();
    stopVisibility();
    stopHistory();
    void controller.dispose();
  };
}
