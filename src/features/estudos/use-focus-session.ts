"use client";

import { useEffect, useRef, useState } from "react";
import { createFocusController, type FocusController, type FocusView } from "./focus-controller";
import { connectFocusRuntime } from "./focus-runtime";
import { ACTIVITY_STORAGE_KEY, ACTIVITY_STORAGE_V2_KEY } from "./activity-store";
import { DAILY_GOAL_STORAGE_KEY } from "./daily-goal-reader";
import type { BlockMinutes } from "./daily-goal";

export function useFocusSession() {
  const current = useRef<FocusController | null>(null);
  // HTML inicial idêntico no servidor e na hidratação; relógio/storage só no efeito.
  const [view, setView] = useState<FocusView | null>(null);
  useEffect(() => {
    const controller = createFocusController({ storage: {
      getItem: key => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
    }, canActivate: () => document.visibilityState === "visible" });
    current.current = controller;
    const unsubscribe = controller.subscribe(() => setView(controller.getSnapshot()));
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

  return { view,
    async start(minutes?: BlockMinutes) {
      const controller = current.current;
      if (!controller || document.visibilityState !== "visible") return;
      await controller.start(minutes);
      if (document.visibilityState !== "visible") controller.act({ type: "visibility-lost" });
    },
    pause: () => current.current?.act({ type: "pause" }),
    resume: () => current.current?.act({ type: "resume" }),
    confirm() {
      const controller = current.current;
      const block = controller?.getSnapshot().session?.blocks.at(-1);
      if (block && document.visibilityState === "visible") controller?.act({ type: "confirm", blockId: block.id });
    },
    end: () => current.current?.end(),
    retry: () => current.current?.save(),
    refresh: () => current.current?.refresh(),
  };
}
