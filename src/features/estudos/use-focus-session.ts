"use client";

import { useEffect, useRef, useState } from "react";
import { createFocusController, type FocusController, type FocusView } from "./focus-controller";
import { connectFocusRuntime } from "./focus-runtime";
import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY } from "./activity-store";
import { DAILY_GOAL_STORAGE_KEY } from "./daily-goal-reader";
import { dailyGoalDateAt, type BlockMinutes } from "./daily-goal";
import { readGoalSelection, saveGoalSelection, type DailyGoalSelection } from "./daily-goal-selection";

const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
};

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
    const unsubscribe = controller.subscribe(() => {
      const view = controller.getSnapshot();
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
          if (event.key === null || [ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY, DAILY_GOAL_STORAGE_KEY].includes(event.key)) callback();
        };
        window.addEventListener("storage", listener);
        return () => window.removeEventListener("storage", listener);
      },
    });
    function hasProgress() {
      const state = controller.getSnapshot();
      return state.pending > 0 || state.acquiring || (!!state.session && state.session.status !== "ended");
    }
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (hasProgress()) { event.preventDefault(); event.returnValue = ""; }
    };
    const navigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a") : null;
      if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      const target = new URL(anchor.href, window.location.href);
      if (target.pathname === window.location.pathname && target.search === window.location.search) return;
      if (hasProgress() && !window.confirm("Sair dos estudos? O progresso parcial e as confirmações ainda não salvas serão perdidos. Evidências já salvas serão mantidas.")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    // Não dependemos de beforeunload para liberar: desmontagem e pagehide limpam.
    const pageHide = () => disconnect();
    // Uma página restaurada pelo bfcache não pode reutilizar um controle descartado.
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    document.addEventListener("click", navigation, true);
    return () => {
      unsubscribe();
      disconnect();
      if (current.current === controller) current.current = null;
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      document.removeEventListener("click", navigation, true);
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
        selecting.current = false;
        setSavingGoal(false);
        controller.refresh();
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
    retry: () => current.current?.save(),
    refresh: () => {
      setGoalError(null);
      current.current?.refresh();
    },
  };
}
