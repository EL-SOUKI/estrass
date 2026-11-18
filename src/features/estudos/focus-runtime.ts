import type { FocusController } from "./focus-controller";

/** Ambiente injetável para verificar a limpeza sem depender de React/DOM. */
export interface FocusRuntime {
  visible(): boolean;
  everySecond(callback: () => void): () => void;
  onVisibility(callback: () => void): () => void;
  onHistory(callback: () => void): () => void;
}
export function connectFocusRuntime(controller: FocusController, runtime: FocusRuntime) {
  const stopTimer = runtime.everySecond(() => { if (runtime.visible()) controller.tick(); });
  const stopVisibility = runtime.onVisibility(() => {
    if (runtime.visible()) controller.tick();
    else controller.act({ type: "visibility-lost" });
  });
  const stopHistory = runtime.onHistory(() => controller.refresh());
  controller.refresh();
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
