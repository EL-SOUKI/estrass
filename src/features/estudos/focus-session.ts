// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { DAILY_GOAL_BLOCKS, DEFAULT_BLOCK_MINUTES, isBlockMinutes, type BlockMinutes } from "./daily-goal.ts";

export const BLOCK_MS = DEFAULT_BLOCK_MINUTES * 60_000;
export const CONFIRMATION_MS = 60_000;
export const MAX_INTERRUPTION_MS = 30_000;

export type Clock = () => number;
/** Deve produzir uma identidade global nova a cada chamada; não usar apenas horários. */
export type IdGenerator = () => string;
const generateId: IdGenerator = () => globalThis.crypto.randomUUID();
export type SessionStatus = "idle" | "active" | "paused" | "confirming" | "ended";
export interface FocusBlock {
  /** Opcional somente para compatibilidade com evidências legadas. */
  readonly blockId?: string;
  readonly blockMinutes?: BlockMinutes;
  readonly startedAt?: number;
  readonly id: number;
  readonly date: string;
  readonly completedAt: number;
  readonly deadline: number;
  readonly confirmedAt: number | null;
}
export interface FocusSession {
  /** Opcional somente para compatibilidade com projeções legadas do armazenamento. */
  readonly sessionId?: string;
  readonly blockMinutes?: BlockMinutes;
  /** Primeira ativação da sessão na data civil atual. */
  readonly studyStartedAt?: number;
  readonly status: SessionStatus;
  readonly timeZone: string;
  readonly date: string;
  readonly lastObservedAt: number;
  /** Limite a alcançar antes de retomar após regressão do relógio. */
  readonly clockRecoveryAt?: number;
  /** Relógio monotônico da confirmação. Existe somente durante a sessão. */
  readonly confirmationTiming?: { readonly deadline: number; readonly observedAt: number };
  readonly activeMs: number;
  readonly partialMs: number;
  readonly blocks: readonly FocusBlock[];
}
export interface IdentifiedFocusBlock extends FocusBlock {
  readonly blockId: string;
}
export interface IdentifiedFocusSession extends FocusSession {
  readonly sessionId: string;
  readonly blocks: readonly IdentifiedFocusBlock[];
}
export type FocusAction =
  | { type: "start" | "tick" | "pause" | "resume" | "end" | "visibility-lost" }
  | { type: "confirm"; blockId: number };

function readClock(clock: Clock): number {
  const now = clock();
  if (!Number.isFinite(now) || Math.abs(now) > 8.64e15) {
    throw new RangeError("Relógio inválido");
  }
  return now;
}

function dateAt(now: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** Sem timers, DOM, persistência ou calendário manual. O fuso fica fixo na sessão. */
export function createFocusSession(
  clock: Clock,
  timeZone = "America/Sao_Paulo",
  createId: IdGenerator = generateId,
  blockMinutes?: BlockMinutes,
): IdentifiedFocusSession {
  if (blockMinutes !== undefined && !isBlockMinutes(blockMinutes)) throw new RangeError("Duração de bloco inválida.");
  const now = readClock(clock);
  return {
    status: "idle", timeZone, date: dateAt(now, timeZone), sessionId: createId(),
    ...(blockMinutes === undefined ? {} : { blockMinutes }),
    lastObservedAt: now, activeMs: 0, partialMs: 0, blocks: [],
  };
}

/**
 * A interface deve enviar tick enquanto visível, em intervalos <= 30s.
 * Lacunas maiores e regressões do relógio suspendem sem creditar a lacuna.
 * A confirmação é inclusiva no limite de 60s e não retoma automaticamente.
 * Na virada do dia, descarta-se o parcial e exige-se retomada explícita.
 * activeMs inclui blocos não confirmados; somente blocks confirmados são evidência.
 */
export function transitionFocusSession(
  previous: IdentifiedFocusSession,
  action: FocusAction,
  clock: Clock,
  createId?: IdGenerator,
  monotonicNow?: number,
): IdentifiedFocusSession;
export function transitionFocusSession(
  previous: FocusSession,
  action: FocusAction,
  clock: Clock,
  createId?: IdGenerator,
  monotonicNow?: number,
): FocusSession;
export function transitionFocusSession(
  previous: FocusSession,
  action: FocusAction,
  clock: Clock,
  createId: IdGenerator = generateId,
  monotonicNow?: number,
): FocusSession {
  if (previous.status === "ended") return previous;
  const now = readClock(clock);
  const elapsed = now - previous.lastObservedAt;
  const date = dateAt(now, previous.timeZone);
  let state: FocusSession = { ...previous, lastObservedAt: now };
  const clockReversed = elapsed < 0;
  const recoveryAt = clockReversed
    ? Math.max(previous.lastObservedAt, previous.clockRecoveryAt ?? previous.lastObservedAt)
    : previous.clockRecoveryAt;
  const waitingForClock = recoveryAt !== undefined && now < recoveryAt;
  const dateChanged = !waitingForClock && date !== previous.date;
  if (recoveryAt !== undefined) state = { ...state, clockRecoveryAt: waitingForClock ? recoveryAt : undefined };

  if (dateChanged || waitingForClock) {
    state = {
      ...state, date: dateChanged ? date : previous.date,
      ...(dateChanged && state.blockMinutes !== undefined ? { studyStartedAt: undefined } : {}),
      partialMs: dateChanged ? 0 : previous.partialMs,
      status: !dateChanged && previous.status === "confirming" ? "confirming"
        : previous.status === "idle" ? "idle" : "paused",
    };
  } else if (state.status === "active") {
    if (elapsed > MAX_INTERRUPTION_MS) {
      state = { ...state, status: "paused" };
    } else {
      const blockMs = (state.blockMinutes ?? DEFAULT_BLOCK_MINUTES) * 60_000;
      const credited = Math.min(elapsed, blockMs - state.partialMs);
      state = { ...state, activeMs: state.activeMs + credited, partialMs: state.partialMs + credited };
      if (state.partialMs === blockMs) {
        const completedAt = previous.lastObservedAt + credited;
        state = {
          ...state, status: "confirming", partialMs: 0,
          ...(monotonicNow !== undefined && Number.isFinite(monotonicNow)
            ? { confirmationTiming: { deadline: monotonicNow + CONFIRMATION_MS - (now - completedAt),
              observedAt: monotonicNow } }
            : {}),
          blocks: [...state.blocks, {
            id: state.blocks.length + 1, blockId: createId(), date, completedAt,
            ...(state.blockMinutes === undefined ? {} : { blockMinutes: state.blockMinutes, startedAt: state.studyStartedAt }),
            deadline: completedAt + CONFIRMATION_MS, confirmedAt: null,
          }],
        };
      }
    }
  }

  const pending = state.blocks.at(-1);
  if (state.status === "confirming" && pending) {
    const timing = state.confirmationTiming;
    // Durante uma regressão, o prazo civil sozinho não comprova a validade.
    const monotonicExpired = timing
      ? monotonicNow === undefined || !Number.isFinite(monotonicNow)
        || monotonicNow < timing.observedAt || monotonicNow > timing.deadline
      : waitingForClock;
    if (now > pending.deadline || monotonicExpired) {
      state = { ...state, status: "paused" };
    } else if (timing && monotonicNow !== undefined) {
      state = { ...state, confirmationTiming: { ...timing, observedAt: monotonicNow } };
    }
  }

  switch (action.type) {
    case "start":
      if (state.status === "idle" && !waitingForClock) state = { ...state, status: "active" };
      break;
    case "resume":
      // Uma detecção de interrupção/data exige outra ação para retomar.
      if (previous.status === "paused" && state.status === "paused" && !dateChanged && !waitingForClock) {
        state = { ...state, status: "active" };
      }
      break;
    case "pause":
    case "visibility-lost":
      if (state.status === "active") state = { ...state, status: "paused" };
      break;
    case "confirm":
      if (!waitingForClock && state.status === "confirming" && pending?.id === action.blockId
        && pending.confirmedAt === null && now >= pending.completedAt) {
        state = {
          ...state, status: "paused",
          blocks: state.blocks.map(block => block.id === action.blockId ? { ...block, confirmedAt: now } : block),
        };
      }
      break;
    case "end":
      state = { ...state, status: "ended" };
      break;
  }
  if (state.status === "active" && state.blockMinutes !== undefined && state.studyStartedAt === undefined) {
    state = { ...state, studyStartedAt: now };
  }
  if (state.status !== "confirming" && state.confirmationTiming !== undefined) {
    state = { ...state, confirmationTiming: undefined };
  }
  return state;
}

/** Preparação para validação diária; não declara um dia validado nem mistura sessões. */
export function getDailyFocusResults(session: FocusSession): {
  date: string; confirmedBlocks: number; confirmedSeconds: number; meetsTwoBlockRequirement: boolean;
}[] {
  const counts = new Map<string, { confirmedBlocks: number; confirmedSeconds: number }>();
  for (const block of session.blocks) {
    if (block.confirmedAt === null) continue;
    const totals = counts.get(block.date) ?? { confirmedBlocks: 0, confirmedSeconds: 0 };
    totals.confirmedBlocks++;
    totals.confirmedSeconds += (block.blockMinutes ?? session.blockMinutes ?? DEFAULT_BLOCK_MINUTES) * 60;
    counts.set(block.date, totals);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([date, totals]) => ({
    date, ...totals,
    meetsTwoBlockRequirement: totals.confirmedBlocks >= DAILY_GOAL_BLOCKS,
  }));
}
