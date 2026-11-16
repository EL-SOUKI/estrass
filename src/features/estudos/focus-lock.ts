/** Independente do bloqueio curto usado por appendActivities. */
export const FOCUS_LOCK_NAME = "estrass:estudos:sessao:v1";

/** Adaptadores devem respeitar ifAvailable, manter o lock até a Promise do
 * callback terminar e liberá-lo também em caso de rejeição. Injeção para testes
 * ou implementação equivalente; um mutex em memória não protege outras abas. */
export interface FocusLockCoordinator {
  request<T>(
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    operation: (lock: { readonly name: string } | null) => Promise<T>,
  ): Promise<T>;
}

export type FocusLockResult = { readonly ok: true } | {
  readonly ok: false;
  readonly error: "busy" | "already-acquired" | "acquisition-pending" | "disposed"
    | "cancelled" | "lock-unavailable" | "acquire-failed";
};
export type FocusLockReleaseResult = { readonly ok: true } | {
  readonly ok: false;
  readonly error: "release-failed";
};

export interface FocusControl {
  /** Só iniciar o motor após ok:true. Nunca enfileira início atrás de outra aba. */
  acquire(): Promise<FocusLockResult>;
  /** Cancela aquisição pendente ou libera controle atual; aguarda a limpeza.
   * Repetições compartilham a conclusão da mesma operação. */
  release(): Promise<FocusLockReleaseResult>;
  /** Impede novas aquisições permanentemente e aguarda a liberação. */
  dispose(): Promise<FocusLockReleaseResult>;
}

/**
 * Criar uma instância por consumidor da futura interface. Adquirir ANTES de
 * iniciar o motor; manter durante active/paused/confirming e retomadas. Encerrar
 * ou abandonar o motor antes de release/dispose; não continuar usando a sessão
 * após liberar. A camada não executa transições nem recupera sessões.
 *
 * Encerramento normal: release aguarda o callback terminar e o lock ser solto.
 * Fechamento da aba ou atualização: a destruição do documento permite ao navegador
 * liberar os locks; não dependemos de beforeunload nem restauramos a sessão.
 * Suspensão/congelamento: o documento pode continuar vivo e reter o controle;
 * não há promessa de liberação imediata. Falhas inesperadas do processo dependem
 * da limpeza do navegador, sem prazo garantido. Falhas locais durante o uso devem
 * chamar dispose em finally. Não usar steal nem prazos para forçar outro dono.
 *
 * Web Locks requer suporte e contexto seguro. Sem API, a sessão não é autorizada.
 * Proteção somente entre instâncias cooperantes na mesma origem e partição de
 * armazenamento; não inclui dispositivos, perfis ou versões antigas independentes.
 * Nenhuma API de navegador é acessada durante a avaliação deste módulo.
 */
export function createFocusControl(coordinator?: FocusLockCoordinator | null): FocusControl {
  let disposed = false;
  let current: {
    cancelled: boolean;
    held: boolean;
    finish: () => void;
    settle: (result: FocusLockResult) => void;
    completion: Promise<FocusLockReleaseResult>;
  } | undefined;

  function acquire(): Promise<FocusLockResult> {
    if (disposed) return Promise.resolve({ ok: false, error: "disposed" });
    if (current) return Promise.resolve({ ok: false,
      error: current.held ? "already-acquired" : "acquisition-pending" });
    let settle!: (result: FocusLockResult) => void;
    const acquired = new Promise<FocusLockResult>(resolve => { settle = resolve; });
    let finish!: () => void;
    const lifetime = new Promise<void>(resolve => { finish = resolve; });
    const attempt = { cancelled: false, held: false, finish, settle,
      completion: Promise.resolve<FocusLockReleaseResult>({ ok: true }) };
    current = attempt;
    // Adia request para registrar o estado antes de qualquer callback síncrono
    // de um adaptador e capturar também exceções síncronas na aquisição.
    attempt.completion = Promise.resolve().then(async (): Promise<FocusLockReleaseResult> => {
      try {
        if (attempt.cancelled) return { ok: true };
        const locks: FocusLockCoordinator | null | undefined = coordinator === undefined
          ? (typeof navigator !== "undefined" ? navigator.locks : undefined)
          : coordinator;
        if (!locks) {
          settle({ ok: false, error: "lock-unavailable" });
          return { ok: true };
        }
        await locks.request(FOCUS_LOCK_NAME, { mode: "exclusive", ifAvailable: true }, async lock => {
          if (attempt.cancelled) return;
          if (lock === null) {
            settle({ ok: false, error: "busy" });
            return;
          }
          attempt.held = true;
          settle({ ok: true });
          await lifetime;
        });
        return { ok: true };
      } catch {
        settle({ ok: false, error: "acquire-failed" });
        return attempt.held ? { ok: false, error: "release-failed" } : { ok: true };
      } finally {
        // Também resolve adaptadores que falhem sem invocar o callback.
        settle({ ok: false, error: "acquire-failed" });
        attempt.finish();
        if (current === attempt) current = undefined;
      }
    });
    return acquired;
  }

  function release(): Promise<FocusLockReleaseResult> {
    if (!current) return Promise.resolve({ ok: true });
    current.cancelled = true;
    current.settle({ ok: false, error: "cancelled" });
    current.finish();
    return current.completion;
  }

  return { acquire, release, dispose() { disposed = true; return release(); } };
}
