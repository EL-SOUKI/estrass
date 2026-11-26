"use client";

import { useEffect, useRef, useState } from "react";
import { createFocusController, type FocusController, type FocusView } from "./focus-controller";
import { connectFocusRuntime, createFocusStorageChannel, hasUnsavedFocusProgress, isFocusStorageChange, retryFocusConfirmations } from "./focus-runtime";
import { dailyGoalDateAt, type BlockMinutes } from "./daily-goal";
import { saveGoalSelection, type DailyGoalSelection } from "./daily-goal-selection";

const storageChannel = createFocusStorageChannel({
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
});

export function useFocusSession() {
  const current = useRef<{ controller: FocusController; storage: ReturnType<typeof storageChannel.open>["storage"] } | null>(null);
  // HTML inicial idêntico no servidor e na hidratação; relógio/storage só no efeito.
  const [snapshot, setSnapshot] = useState<{ view: FocusView; selection: DailyGoalSelection } | null>(null);
  const selecting = useRef(false);
  const [savingGoal, setSavingGoal] = useState(false);
  const [goalError, setGoalError] = useState<{ date: string; message: string } | null>(null);
  useEffect(() => {
    const { storage, subscribe } = storageChannel.open();
    const controller = createFocusController({ storage, canActivate: () => document.visibilityState === "visible" });
    current.current = { controller, storage };
    selecting.current = false;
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
      setSnapshot({ view, selection: view.selection });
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
        const stopLocal = subscribe(callback);
        const listener = (event: StorageEvent) => {
          if (!isFocusStorageChange(event.key)) return;
          let localStorage: Storage;
          try { localStorage = window.localStorage; } catch { return; }
          if (event.storageArea === localStorage) callback();
        };
        window.addEventListener("storage", listener);
        return () => {
          stopLocal();
          window.removeEventListener("storage", listener);
        };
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
      if (current.current?.controller === controller) current.current = null;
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
      const mounted = current.current;
      const goal = snapshot?.selection.goal;
      if (!mounted || !goal || goal.locked || selecting.current) return;
      const { controller, storage } = mounted;
      const { acquiring, ending } = controller.getSnapshot();
      if (acquiring || ending) return;
      selecting.current = true;
      setSavingGoal(true);
      setGoalError(null);
      try {
        const message = await saveGoalSelection(storage, goal.date, minutes);
        if (current.current?.controller === controller && message) setGoalError({ date: goal.date, message });
      } finally {
        if (current.current?.controller === controller) {
          selecting.current = false;
          setSavingGoal(false);
          controller.refresh();
        }
      }
    },
    async start() {
      const controller = current.current?.controller;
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
    pause: () => current.current?.controller.act({ type: "pause" }),
    resume: () => {
      if (!selecting.current && snapshot?.selection.goal) return current.current?.controller.act({ type: "resume" });
    },
    confirm() {
      const controller = current.current?.controller;
      const block = controller?.getSnapshot().session?.blocks.at(-1);
      if (block && document.visibilityState === "visible") controller?.act({ type: "confirm", blockId: block.id });
    },
    end: () => current.current?.controller.end(),
    retry: () => {
      if (current.current) return retryFocusConfirmations(current.current.controller);
    },
    refresh: () => {
      setGoalError(null);
      current.current?.controller.refresh();
    },
  };
}
