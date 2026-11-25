"use client";

import { useEffect, useRef, useState } from "react";
import { createFocusController, type FocusController, type FocusView } from "./focus-controller";
import { connectFocusRuntime, hasUnsavedFocusProgress, retryFocusConfirmations } from "./focus-runtime";
import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY } from "./activity-store";
import { PENDING_CONFIRMATIONS_STORAGE_KEY } from "./pending-confirmations-store";
import { DAILY_GOAL_STORAGE_KEY } from "./daily-goal-reader";
import { dailyGoalDateAt, type BlockMinutes } from "./daily-goal";
import { readGoalSelection, saveGoalSelection, type DailyGoalSelection } from "./daily-goal-selection";

const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
};
const observedStorageKeys = new Set([
  ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, DAILY_GOAL_STORAGE_KEY, PENDING_CONFIRMATIONS_STORAGE_KEY,
]);

export function useFocusSession() {
  const current = useRef<FocusController | null>(null);
  // HTML inicial idêntico no servidor e na hidratação; relógio/storage só no efeito.
  const [snapshot, setSnapshot] = useState<{ view: FocusView; selection: DailyGoalSelection } | null>(null);
  const selecting = useRef(false);
  const [savingGoal, setSavingGoal] = useState(false);
  const [goalError, setGoalError] = useState<{ date: string; message: string } | null>(null);
  useEffect(() => {
    const controller = createFocusController({ storage, canActivate: () => document.visibilityState === "visible" });
    current.current = controller;
    function needsExitWarning() {
      const now = Date.now();
      return hasUnsavedFocusProgress(controller.getSnapshot(), {
        now, monotonic: performance.now(), date: dailyGoalDateAt(now),
      });
    }
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (needsExitWarning()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    let watchingUnload = false;
    const unsubscribe = controller.subscribe(() => {
      const view = controller.getSnapshot();
      const needsWarning = hasUnsavedFocusProgress(view);
      if (needsWarning !== watchingUnload) {
        watchingUnload = needsWarning;
        if (needsWarning) window.addEventListener("beforeunload", beforeUnload);
        else window.removeEventListener("beforeunload", beforeUnload);
      }
      setSnapshot({ view, selection: readGoalSelection(storage, view.now) });
    });
    const disconnect = connectFocusRuntime(controller, {
      visible: () => document.visibilityState === "visible",
      everySecond(callback) {
        const timer = window.setInterval(callback, 1000);
        return () => window.clearInterval(timer);
      },
      onVisibility(callback) {
        document.addEventListener("visibilitychange", callback);
        return () => document.removeEventListener("visibilitychange", callback);
      },
      onHistory(callback) {
        const listener = (event: StorageEvent) => {
          if (event.key !== null && !observedStorageKeys.has(event.key)) return;
          let localStorage: Storage;
          try { localStorage = window.localStorage; } catch { return; }
          if (event.storageArea === localStorage) callback();
        };
        window.addEventListener("storage", listener);
        return () => window.removeEventListener("storage", listener);
      },
    });
    const navigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a") : null;
      if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      const target = new URL(anchor.href, window.location.href);
      if (target.origin !== window.location.origin) return;
      if (target.pathname === window.location.pathname && target.search === window.location.search) return;
      if (needsExitWarning() && !window.confirm("Sair dos estudos? O progresso parcial e as confirmações que ainda estão só nesta página podem ser perdidos.")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    // Não dependemos de beforeunload para liberar: desmontagem e pagehide limpam.
    const detach = () => {
      unsubscribe();
      disconnect();
      if (current.current === controller) current.current = null;
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", navigation, true);
    };
    // Uma página restaurada pelo bfcache não pode reutilizar um controle descartado.
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pagehide", detach);
    window.addEventListener("pageshow", pageShow);
    document.addEventListener("click", navigation, true);
    return () => {
      detach();
      window.removeEventListener("pagehide", detach);
      window.removeEventListener("pageshow", pageShow);
    };
  }, []);

  return { snapshot, savingGoal,
    goalError: goalError?.date === snapshot?.selection.goal?.date ? goalError?.message ?? "" : "",
    async selectGoal(minutes: BlockMinutes) {
      const controller = current.current;
      const goal = snapshot?.selection.goal;
      if (!controller || !goal || goal.locked || selecting.current) return;
      const { acquiring, ending } = controller.getSnapshot();
      if (acquiring || ending) return;
      selecting.current = true;
      setSavingGoal(true);
      setGoalError(null);
      try {
        const message = await saveGoalSelection(storage, goal.date, minutes);
        if (current.current === controller && message) setGoalError({ date: goal.date, message });
      } finally {
        if (current.current === controller) {
          selecting.current = false;
          setSavingGoal(false);
          controller.refresh();
        }
      }
    },
    async start() {
      const controller = current.current;
      if (!controller || selecting.current || !snapshot?.selection.goal || document.visibilityState !== "visible") return;
      setGoalError(null);
      try {
        if (dailyGoalDateAt(Date.now()) !== snapshot.selection.goal.date) {
          controller.refresh();
          return;
        }
      } catch {
        controller.refresh();
        return;
      }
      await controller.start();
      if (document.visibilityState !== "visible") controller.act({ type: "visibility-lost" });
    },
    pause: () => current.current?.act({ type: "pause" }),
    resume: () => {
      if (!selecting.current && snapshot?.selection.goal) return current.current?.act({ type: "resume" });
    },
    confirm() {
      const controller = current.current;
      const block = controller?.getSnapshot().session?.blocks.at(-1);
      if (block && document.visibilityState === "visible") controller?.act({ type: "confirm", blockId: block.id });
    },
    end: () => current.current?.end(),
    retry: () => {
      if (current.current) return retryFocusConfirmations(current.current);
    },
    refresh: () => {
      setGoalError(null);
      current.current?.refresh();
    },
  };
}
