// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { DAILY_GOAL_TIME_ZONE, DEFAULT_BLOCK_MINUTES, dailyGoalDateAt, isBlockMinutes, isDailyGoalDate, type DailyGoal } from "./daily-goal.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { CONFIRMATION_MS } from "./focus-session.ts";
import type { ActivityStorage } from "./activity-store";
import type { FocusBlock, IdentifiedFocusSession } from "./focus-session";

export const PENDING_CONFIRMATIONS_STORAGE_KEY = "juh:confirmacoes-pendentes:v1";

type LockedGoalReference = Pick<Extract<DailyGoal, { locked: true }>, "date" | "blockMinutes" | "lockedAt">;
type PendingBlock = Required<Pick<FocusBlock, "id" | "blockId" | "date" | "startedAt"
  | "blockMinutes" | "completedAt" | "deadline">> & { readonly confirmedAt: number };

/** Validação local de consistência. A origem da confirmação depende da transição aceita pelo motor. */
export interface PendingConfirmation extends Pick<IdentifiedFocusSession, "sessionId" | "timeZone"> {
  readonly evidenceVersion: 1 | 2;
  readonly block: PendingBlock;
  readonly goal: LockedGoalReference;
}

export interface PendingConfirmationsEnvelope {
  readonly version: 1;
  readonly confirmations: readonly PendingConfirmation[];
}

type ReadError = "read-failed" | "invalid-json" | "invalid-data" | "unsupported-version" | "conflict";
type Failure<ErrorCode> = { readonly ok: false; readonly error: ErrorCode };
export type PendingConfirmationsReadResult = Failure<ReadError>
  | { readonly ok: true; readonly envelope: PendingConfirmationsEnvelope };
export type PendingConfirmationMutationResult = Failure<ReadError | "invalid-input" | "write-failed">
  | { readonly ok: true; readonly status: "inserted" | "already-present" | "removed" | "not-found" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Mesmo contrato de identidade do histórico oficial, sem normalização.
function isGlobalId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\s\p{Cc}]/u.test(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

function parseConfirmation(value: unknown): PendingConfirmation | null {
  if (!isObject(value) || !isObject(value.block) || !isObject(value.goal)) return null;
  const { evidenceVersion, sessionId, timeZone, block, goal } = value;
  const { id, blockId, date, blockMinutes, startedAt, completedAt, deadline, confirmedAt } = block;
  const { lockedAt } = goal;
  if ((evidenceVersion !== 1 && evidenceVersion !== 2)
    || !isGlobalId(sessionId) || !isGlobalId(blockId)
    || typeof timeZone !== "string"
    || (evidenceVersion === 2 && timeZone !== DAILY_GOAL_TIME_ZONE)
    || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
    || !isDailyGoalDate(date) || !isBlockMinutes(blockMinutes)
    || (evidenceVersion === 1 && blockMinutes !== DEFAULT_BLOCK_MINUTES)
    || !isTimestamp(startedAt) || !isTimestamp(completedAt)
    || !isTimestamp(deadline) || !isTimestamp(confirmedAt)
    || completedAt - startedAt < blockMinutes * 60_000
    || deadline !== completedAt + CONFIRMATION_MS || confirmedAt < completedAt || confirmedAt > deadline
    || goal.date !== date || goal.blockMinutes !== blockMinutes
    || typeof lockedAt !== "number" || lockedAt > startedAt) return null;

  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    if (formatter.format(startedAt) !== date || formatter.format(completedAt) !== date
      || formatter.format(confirmedAt) !== date || dailyGoalDateAt(lockedAt) !== date) return null;
  } catch {
    return null;
  }

  // Projeção em ordem fixa para comparar todos os campos do contrato.
  return { evidenceVersion, sessionId, timeZone,
    block: { id, blockId, date, blockMinutes, startedAt, completedAt, deadline, confirmedAt },
    goal: { date, blockMinutes, lockedAt },
  };
}

type StoredEnvelope = Record<string, unknown> & { version: 1; confirmations: unknown[] };
interface Snapshot {
  readonly ok: true;
  readonly stored: StoredEnvelope;
  readonly byBlock: Map<string, PendingConfirmation>;
  readonly bySlot: Map<string, string>;
}

function slot({ sessionId, block }: PendingConfirmation): string {
  return JSON.stringify([sessionId, block.id]);
}

function sameConfirmation(a: PendingConfirmation, b: PendingConfirmation): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readSnapshot(storage: Pick<ActivityStorage, "getItem">): Snapshot | Failure<ReadError> {
  let raw: string | null;
  try { raw = storage.getItem(PENDING_CONFIRMATIONS_STORAGE_KEY); }
  catch { return { ok: false, error: "read-failed" }; }

  let data: unknown = { version: 1, confirmations: [] };
  if (raw !== null) {
    try { data = JSON.parse(raw); }
    catch { return { ok: false, error: "invalid-json" }; }
  }

  if (!isObject(data) || !Number.isSafeInteger(data.version)) return { ok: false, error: "invalid-data" };
  if (data.version !== 1) return { ok: false, error: "unsupported-version" };
  if (!Array.isArray(data.confirmations)) return { ok: false, error: "invalid-data" };

  const byBlock = new Map<string, PendingConfirmation>();
  const bySlot = new Map<string, string>();
  for (const record of data.confirmations) {
    const entry = parseConfirmation(record);
    if (!entry) return { ok: false, error: "invalid-data" };
    const { blockId } = entry.block;
    const existing = byBlock.get(blockId);
    const existingId = bySlot.get(slot(entry));
    if ((existing && !sameConfirmation(existing, entry)) || (existingId !== undefined && existingId !== blockId)) {
      return { ok: false, error: "conflict" };
    }
    byBlock.set(blockId, entry);
    bySlot.set(slot(entry), blockId);
  }

  return { ok: true, stored: { ...data, version: 1, confirmations: data.confirmations }, byBlock, bySlot };
}

/** Lê um retrato da fila. Coordene a leitura com o lock compartilhado se ela fizer parte de uma decisão de escrita. */
export function readPendingConfirmations(storage: Pick<ActivityStorage, "getItem">): PendingConfirmationsReadResult {
  const current = readSnapshot(storage);
  if (!current.ok) return current;
  return { ok: true, envelope: { version: 1, confirmations: [...current.byBlock.values()] } };
}

function write(storage: ActivityStorage, envelope: StoredEnvelope, confirmations: unknown[],
  status: "inserted" | "removed"): PendingConfirmationMutationResult {
  try { storage.setItem(PENDING_CONFIRMATIONS_STORAGE_KEY, JSON.stringify({ ...envelope, confirmations })); }
  catch { return { ok: false, error: "write-failed" }; }
  return { ok: true, status };
}

/** O chamador deve manter estrass:atividades:persistencia:v1 durante toda a operação. */
export function insertPendingConfirmation(
  storage: ActivityStorage, confirmation: PendingConfirmation,
): PendingConfirmationMutationResult {
  const current = readSnapshot(storage);
  if (!current.ok) return current;
  const entry = parseConfirmation(confirmation);
  if (!entry) return { ok: false, error: "invalid-input" };
  const existing = current.byBlock.get(entry.block.blockId);
  if (existing) {
    return sameConfirmation(existing, entry)
      ? { ok: true, status: "already-present" }
      : { ok: false, error: "conflict" };
  }
  if (current.bySlot.has(slot(entry))) return { ok: false, error: "conflict" };
  return write(storage, current.stored, [...current.stored.confirmations, entry], "inserted");
}

/** O chamador deve manter estrass:atividades:persistencia:v1 durante toda a operação.
 * Exige a confirmação esperada completa para detectar remoções baseadas em dados obsoletos. */
export function removePendingConfirmation(
  storage: ActivityStorage, expected: PendingConfirmation,
): PendingConfirmationMutationResult {
  const current = readSnapshot(storage);
  if (!current.ok) return current;
  const entry = parseConfirmation(expected);
  if (!entry) return { ok: false, error: "invalid-input" };
  const { blockId } = entry.block;
  const existing = current.byBlock.get(blockId);
  if (!existing) return current.bySlot.has(slot(entry))
    ? { ok: false, error: "conflict" }
    : { ok: true, status: "not-found" };
  if (!sameConfirmation(existing, entry)) return { ok: false, error: "conflict" };

  // Os registros brutos remanescentes preservam campos desconhecidos.
  const remaining = current.stored.confirmations.filter(record =>
    (record as PendingConfirmation).block.blockId !== blockId);
  return write(storage, current.stored, remaining, "removed");
}
