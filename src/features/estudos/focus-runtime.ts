// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, type ActivityStorage } from "./activity-store.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { DAILY_GOAL_STORAGE_KEY } from "./daily-goal-reader.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { PENDING_CONFIRMATIONS_STORAGE_KEY } from "./pending-confirmations-store.ts";
import type { FocusController, FocusView } from "./focus-controller";

const focusStorageKeys = new Set([
  ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, DAILY_GOAL_STORAGE_KEY, PENDING_CONFIRMATIONS_STORAGE_KEY,
]);

export function isFocusStorageChange(key: string | null): boolean {
  return key === null || focusStorageKeys.has(key);
}

/** Propaga gravações locais a uma nova montagem mesmo se o escritor já saiu da rota. */
export function createFocusStorageChannel(storage: ActivityStorage) {
  const listeners = new Map<ActivityStorage, () => void>();
  return {
    open() {
      let scheduled = false;
      const writer: ActivityStorage = {
        getItem: key => storage.getItem(key),
        setItem(key, value) {
          storage.setItem(key, value);
          if (!isFocusStorageChange(key) || scheduled) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            for (const [reader, callback] of listeners) {
              if (reader !== writer) callback();
            }
          });
        },
      };
      return { storage: writer, subscribe(callback: () => void) {
        listeners.set(writer, callback);
        return () => { listeners.delete(writer); };
      } };
    },
  };
}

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
    if (runtime.visible()) controller.tick(true);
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
