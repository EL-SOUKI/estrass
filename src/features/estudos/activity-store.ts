// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { DAILY_GOAL_TIME_ZONE, DEFAULT_BLOCK_MINUTES, defaultDailyGoal, isBlockMinutes, type DailyGoal } from "./daily-goal.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { CONFIRMATION_MS } from "./focus-session.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { createDailyGoalLookup, createDailyGoalSnapshot, type DailyGoalRecords } from "./daily-goal-reader.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { insertPendingConfirmation, readPendingConfirmations, removePendingConfirmation } from "./pending-confirmations-store.ts";
import type { PendingConfirmation, PendingConfirmationsReadResult, PendingConfirmationMutationResult } from "./pending-confirmations-store";
import type { FocusBlock, FocusSession } from "./focus-session";

export const ACTIVITY_STORAGE_KEY = "juh:atividades:v1";

export const ACTIVITY_STORAGE_V2_KEY = "juh:atividades:v2";

type Version = 1 | 2;
type DailyGoalLookup = ReturnType<typeof createDailyGoalLookup>;
const verifiedV2 = new WeakSet<ActivityEvidence>();

export interface ActivityStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ActivityEvidence {
  readonly sessionId?: string;
  readonly timeZone: string;
  readonly block: FocusBlock & { readonly confirmedAt: number };
}

/** Uma seleção desbloqueada antiga não substitui evidências v1 da própria data. */
export function resolveGoalForActivities(goal: DailyGoal, evidence: readonly ActivityEvidence[]): DailyGoal {
  if (goal.locked || goal.blockMinutes === DEFAULT_BLOCK_MINUTES) return goal;
  return evidence.some(({ timeZone, block }) => timeZone === DAILY_GOAL_TIME_ZONE
    && block.date === goal.date && block.blockMinutes === undefined) ? defaultDailyGoal(goal.date) : goal;
}

export type ActivityError = "read-failed" | "invalid-data" | "unsupported-version"
  | "invalid-records" | "invalid-input" | "conflict" | "write-failed"
  | "lock-unavailable" | "lock-failed" | "goal-mismatch";

export interface ActivityResult {
  readonly ok: boolean;
  /** Mesmo com registros inválidos, as evidências válidas ficam disponíveis. */
  readonly evidence: readonly ActivityEvidence[];
  readonly rejectedRecords: number;
  readonly error?: ActivityError;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

// Mesmo contrato de identidade de validateStudyDay; não normaliza os IDs.
function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\s\p{Cc}]/u.test(value);
}

type Formatters = Map<string, Intl.DateTimeFormat>;

function parseEvidence(value: unknown, version: Version, formatters: Formatters): ActivityEvidence | null {
  if (!object(value) || typeof value.timeZone !== "string" || !object(value.block)) return null;
  const { id, date, completedAt, deadline, confirmedAt, blockMinutes, startedAt, ...fields } = value.block;
  if (version === 2 && (!isBlockMinutes(blockMinutes) || !validId(value.sessionId)
    || !validId(value.block.blockId) || value.timeZone !== DAILY_GOAL_TIME_ZONE
    || !timestamp(startedAt))) return null;
  if (("sessionId" in value || "blockId" in value.block)
    && (!validId(value.sessionId) || !validId(value.block.blockId))) return null;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
    || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000-")
    || !timestamp(completedAt) || !timestamp(deadline) || !timestamp(confirmedAt)
    || deadline !== completedAt + CONFIRMATION_MS || confirmedAt < completedAt || confirmedAt > deadline) return null;
  try {
    let formatter = formatters.get(value.timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: value.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      });
      formatters.set(value.timeZone, formatter);
    }
    if (version === 2 && (!timestamp(startedAt) || startedAt > completedAt || formatter.format(startedAt) !== date)) return null;
    if (formatter.format(completedAt) !== date || formatter.format(confirmedAt) !== date) return null;
  } catch { return null; }
  return { ...value, timeZone: value.timeZone, block: { ...fields, id, date, completedAt, deadline, confirmedAt,
    ...(version === 2 && isBlockMinutes(blockMinutes) && timestamp(startedAt) ? { blockMinutes, startedAt }
      : {}) } };
}

// Os tipos separam o instante legado do ID global moderno.
function identity(record: ActivityEvidence): string | number {
  return record.sessionId === undefined ? record.block.completedAt : record.block.blockId!;
}

function unique(records: readonly ActivityEvidence[]): ActivityEvidence[] {
  const byIdentity = new Map<string | number, ActivityEvidence>();
  // Preserva a primeira cópia como representante e a ordem dos empates do histórico.
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    byIdentity.set(identity(record), record);
  }
  return [...byIdentity.values()].sort((a, b) => a.block.completedAt - b.block.completedAt);
}

function sameContent(a: ActivityEvidence, b: ActivityEvidence): boolean {
  return a.sessionId === b.sessionId && a.timeZone === b.timeZone && a.block.date === b.block.date
    && a.block.completedAt === b.block.completedAt && a.block.deadline === b.block.deadline
    && a.block.confirmedAt === b.block.confirmedAt
    && (a.block.blockMinutes ?? DEFAULT_BLOCK_MINUTES) === (b.block.blockMinutes ?? DEFAULT_BLOCK_MINUTES);
}

function createIdentityIndex() {
  const blocks = new Map<string, ActivityEvidence>();
  const slots = new Map<string, Map<number, string>>();
  return {
    add(records: readonly ActivityEvidence[]): boolean {
      for (const record of records) {
        const { sessionId, block } = record;
        if (sessionId === undefined) continue;
        const blockId = block.blockId!;
        const previous = blocks.get(blockId);
        const startedAt = block.startedAt;
        if (previous && (!sameContent(previous, record)
          || (startedAt !== undefined && previous.block.startedAt !== undefined
            && startedAt !== previous.block.startedAt))) return false;
        // Uma cópia v1 não descarta o início já conhecido de uma cópia v2.
        if (!previous || startedAt !== undefined) blocks.set(blockId, record);

        let sessionSlots = slots.get(sessionId);
        if (!sessionSlots) {
          sessionSlots = new Map();
          slots.set(sessionId, sessionSlots);
        }
        const previousBlockId = sessionSlots.get(block.id);
        if (previousBlockId !== undefined && previousBlockId !== blockId) return false;
        sessionSlots.set(block.id, blockId);
      }
      return true;
    },
  };
}

interface History {
  envelope: Record<string, unknown>;
  evidence: ActivityEvidence[];
  rejectedRecords: number;
}

function failure(error: ActivityError): ActivityResult {
  return { ok: false, evidence: [], rejectedRecords: 0, error };
}

function decode(raw: string | null, version: Version, formatters: Formatters): History | ActivityError {
  if (raw === null) return { envelope: { version, evidence: [] }, evidence: [], rejectedRecords: 0 };
  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { return "invalid-data"; }
  if (!object(data)) return "invalid-data";
  if (data.version !== version) return "unsupported-version";
  if (!Array.isArray(data.evidence)) return "invalid-data";
  const evidence: ActivityEvidence[] = [];
  let rejectedRecords = 0;
  for (const value of data.evidence) {
    const record = parseEvidence(value, version, formatters);
    if (record) evidence.push(record);
    else rejectedRecords++;
  }
  return { envelope: data, evidence, rejectedRecords };
}

function checkGoals(lookup: DailyGoalLookup, evidence: readonly ActivityEvidence[]): ActivityError | undefined {
  for (const { block } of evidence) {
    if (block.blockMinutes === undefined) continue;
    const result = lookup(block.date);
    if (!result.ok) return result.error === "invalid-date" ? "invalid-records" : result.error;
    if (!result.goal.locked || result.goal.date !== block.date || result.goal.blockMinutes !== block.blockMinutes
      || block.startedAt === undefined || result.goal.lockedAt > block.startedAt) return "goal-mismatch";
  }
}

function readSnapshot(storage: Pick<ActivityStorage, "getItem">) {
  return {
    1: storage.getItem(ACTIVITY_STORAGE_KEY),
    2: storage.getItem(ACTIVITY_STORAGE_V2_KEY),
  };
}

function inspectSnapshot(lookup: DailyGoalLookup, snapshot: ReturnType<typeof readSnapshot>) {
  const formatters: Formatters = new Map();
  const v1 = decode(snapshot[1], 1, formatters);
  if (typeof v1 === "string") return { result: failure(v1) };
  const v2 = decode(snapshot[2], 2, formatters);
  if (typeof v2 === "string") return { result: failure(v2) };
  const stored = [...v1.evidence, ...v2.evidence];
  const rejectedRecords = v1.rejectedRecords + v2.rejectedRecords;
  const identities = createIdentityIndex();
  if (!identities.add(stored)) return { result: { ...failure("invalid-records"),
    rejectedRecords: stored.length + rejectedRecords } };
  const goalError = checkGoals(lookup, v2.evidence);
  if (goalError) return { result: failure(goalError) };
  v2.evidence.forEach(markVerified);
  const result: ActivityResult = { ok: rejectedRecords === 0, evidence: unique(stored), rejectedRecords,
    ...(rejectedRecords > 0 ? { error: "invalid-records" as const } : {}) };
  return { result, identities, formatters, histories: { 1: v1, 2: v2 } };
}

// As chaves são lidas em sequência. Cada consulta de metas pertence a uma
// inspeção ou seção crítica e não constitui uma transação entre chaves.
function inspect(storage: Pick<ActivityStorage, "getItem">, lookup = createDailyGoalLookup(storage)) {
  try { return inspectSnapshot(lookup, readSnapshot(storage)); }
  catch { return { result: failure("read-failed") }; }
}

/** As evidências v2 são verificadas contra o armazenamento oficial de metas. */
export function readActivities(storage: ActivityStorage): ActivityResult {
  return inspect(storage).result;
}

export type StudyHistoryAvailability = "valid" | "empty" | "partial" | "unavailable";
export type StudyHistory = ActivityResult & {
  readonly availability: StudyHistoryAvailability;
  readonly goals?: DailyGoalRecords;
};

export function isStudyHistoryComplete(availability: StudyHistoryAvailability) {
  return availability === "valid" || availability === "empty";
}

/** Snapshot de apresentação. Evidências parciais podem ser exibidas com ressalva. */
export function readStudyHistory(storage: ActivityStorage): StudyHistory {
  const goals = createDailyGoalSnapshot(storage);
  const result = inspect(storage, goals.lookup).result;
  const official = goals.read();
  if (!official.ok) return { ...result, ok: false, availability: "unavailable",
    error: official.error === "invalid-date" ? "invalid-data" : official.error };
  const availability = result.ok ? (result.evidence.length ? "valid" : "empty")
    : result.evidence.length ? "partial" : "unavailable";
  return { ...result, availability, goals: official.history.goals };
}

/** Nome compartilhado por todos os escritores de atividades da mesma origem. */
export const ACTIVITY_LOCK_NAME = "estrass:atividades:persistencia:v1";

/** O adaptador deve executar e aguardar a seção sob exclusão mútua e liberar
 * o bloqueio tanto no sucesso quanto na exceção. Injeção destinada a testes
 * ou coordenadores com garantia equivalente entre abas; mutex local não basta. */
export interface ActivityLockCoordinator {
  request<T>(name: string, options: { mode: "exclusive" }, operation: () => T): Promise<T>;
}

/**
 * Grava evidências de sessões. Leitura, validação, deduplicação e escrita
 * ficam sob o mesmo Web Lock. Não recebe snapshots do histórico como fonte.
 * Web Locks exige suporte do navegador e contexto seguro; sem a API não escreve.
 * Não protege contra versões antigas ou escritores diretos de localStorage que
 * ignorem este nome de bloqueio. Eventos storage exigem releitura do consumidor.
 * Persistência local não autentica a origem das evidências.
 */
export async function appendActivities(
  storage: ActivityStorage,
  sessions: readonly FocusSession[],
  coordinator?: ActivityLockCoordinator | null,
): Promise<ActivityResult> {
  try {
    const locks = resolveLocks(coordinator);
    if (!locks) return { ok: false, evidence: [], rejectedRecords: 0, error: "lock-unavailable" };
    return await locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" },
      () => appendActivitiesLocked(storage, sessions));
  } catch {
    return { ok: false, evidence: [], rejectedRecords: 0, error: "lock-failed" };
  }
}

function resolveLocks(coordinator: ActivityLockCoordinator | null | undefined) {
  return coordinator === undefined && typeof navigator !== "undefined" ? navigator.locks : coordinator;
}

function trackReads(storage: ActivityStorage) {
  const observed = new Map<string, string | null>();
  const reader = {
    getItem(key: string) {
      if (observed.has(key)) return observed.get(key)!;
      const raw = storage.getItem(key);
      observed.set(key, raw);
      return raw;
    },
  };
  return { observed, reader, lookup: createDailyGoalLookup(reader) };
}

function appendActivitiesLocked(storage: ActivityStorage, sessions: readonly FocusSession[]): ActivityResult {
  const reads = trackReads(storage);
  const { result: current, identities, formatters, histories } = inspect(reads.reader, reads.lookup);
  if (!current.ok || !identities || !formatters || !histories) return current;
  const invalid = { ...current, ok: false, error: "invalid-input" as const };
  const additions: ActivityEvidence[] = [];
  if (!Array.isArray(sessions)) return invalid;
  for (const session of sessions) {
    if (!session || !Array.isArray(session.blocks)
      || (session.blockMinutes !== undefined && !isBlockMinutes(session.blockMinutes))) return invalid;
    const ids = new Set<number>();
    for (const block of session.blocks) {
      // Pendências normais do motor não são evidências persistíveis.
      if (block && block.confirmedAt === null) continue;
      const version = block?.blockMinutes === undefined && block?.startedAt === undefined ? 1 : 2;
      const record = parseEvidence({ timeZone: session.timeZone,
        ...("sessionId" in session ? { sessionId: session.sessionId } : {}), block }, version, formatters);
      if (!record || ids.has(record.block.id) || (session.blockMinutes !== undefined
        && session.blockMinutes !== record.block.blockMinutes)
        || (version === 2 && record.block.date === session.date && session.studyStartedAt !== undefined
          && record.block.startedAt !== session.studyStartedAt)) return invalid;
      ids.add(record.block.id);
      additions.push(record);
    }
  }
  if (!identities.add(additions)) return invalid;
  return writeActivitiesLocked(storage, current, histories, reads, additions);
}

function writeActivitiesLocked(
  storage: ActivityStorage, current: ActivityResult, histories: Record<Version, History>,
  { lookup, observed }: ReturnType<typeof trackReads>, additions: readonly ActivityEvidence[],
): ActivityResult {
  const goalError = checkGoals(lookup, additions);
  if (goalError) return { ...current, ok: false, error: goalError };

  try {
    for (const [key, raw] of observed) {
      if (storage.getItem(key) !== raw) return { ...readActivities(storage), ok: false, error: "conflict" };
    }
  } catch { return { ...current, ok: false, error: "read-failed" }; }

  const known = new Set(current.evidence.map(identity));
  const fresh = unique(additions).filter(record => !known.has(identity(record)));
  if (fresh.length === 0) return current;
  const version = fresh[0].block.blockMinutes === undefined ? 1 : 2;
  // Cada chamada grava uma única chave para evitar sucesso parcial entre versões.
  if (fresh.some(record => (record.block.blockMinutes === undefined ? 1 : 2) !== version)) {
    return { ...current, ok: false, error: "invalid-input" };
  }
  const { envelope } = histories[version];
  const key = version === 1 ? ACTIVITY_STORAGE_KEY : ACTIVITY_STORAGE_V2_KEY;
  try { storage.setItem(key, JSON.stringify({ ...envelope,
    evidence: [...envelope.evidence as unknown[], ...fresh] })); }
  catch { return { ...current, ok: false, error: "write-failed" }; }
  if (version === 2) fresh.forEach(markVerified);
  return { ok: true, evidence: unique([...current.evidence, ...fresh]), rejectedRecords: 0 };
}

export type PendingConfirmationRecoveryResult =
  | { readonly ok: true; readonly status: "persisted" | "already-persisted" }
  | { readonly ok: false; readonly stage: "lock"; readonly error: "lock-unavailable" | "lock-failed" }
  | { readonly ok: false; readonly stage: "queue"; readonly error:
      Extract<PendingConfirmationsReadResult, { ok: false }>["error"] | "invalid-input" | "not-found" }
  | { readonly ok: false; readonly stage: "history"; readonly error: ActivityError | "unconfirmed-write" }
  | { readonly ok: false; readonly stage: "goal"; readonly error:
      Extract<ReturnType<DailyGoalLookup>, { ok: false }>["error"] | "goal-mismatch" }
  | { readonly ok: false; readonly stage: "cleanup"; readonly error:
      Extract<PendingConfirmationMutationResult, { ok: false }>["error"] | "unconfirmed-cleanup" };

type GoalFailure = Extract<PendingConfirmationRecoveryResult, { stage: "goal" }>;

function checkOriginalGoal(lookup: DailyGoalLookup, pending: PendingConfirmation): GoalFailure | undefined {
  const { goal } = pending;
  const result = lookup(goal.date);
  if (!result.ok) return { ...result, stage: "goal" };
  if (!result.goal.locked || result.goal.blockMinutes !== goal.blockMinutes || result.goal.lockedAt !== goal.lockedAt) {
    return { ok: false, stage: "goal", error: "goal-mismatch" };
  }
}

function pendingEvidence(pending: PendingConfirmation): ActivityEvidence | null {
  const { evidenceVersion, sessionId, timeZone, block } = pending;
  return parseEvidence({ sessionId, timeZone, block }, evidenceVersion, new Map());
}

function matchesEvidence(record: ActivityEvidence, expected: ActivityEvidence): boolean {
  return record.block.blockId === expected.block.blockId
    && sameContent(record, expected)
    && record.block.startedAt === expected.block.startedAt
    && record.block.blockMinutes === expected.block.blockMinutes;
}

/** Comprovação somente por leitura, inclusive para gravações de outra aba. */
export function hasOfficialConfirmation(history: ActivityResult, pending: PendingConfirmation): boolean {
  if (!history.ok) return false;
  const expected = pendingEvidence(pending);
  return expected !== null && history.evidence.some(record => matchesEvidence(record, expected));
}

function locateEvidence(
  histories: Record<Version, History>, expected: ActivityEvidence, expectedVersion: Version,
): "absent" | "match" | "conflict" {
  let found = false;
  for (const version of [1, 2] as const) {
    for (const record of histories[version].evidence) {
      const sameBlock = record.block.blockId === expected.block.blockId;
      const sameSlot = record.sessionId === expected.sessionId && record.block.id === expected.block.id;
      if (!sameBlock && !sameSlot) continue;
      // O ID local pode variar em cópias, mas o slot não pode apontar para outro bloco.
      if (version !== expectedVersion || !matchesEvidence(record, expected)) return "conflict";
      found = true;
    }
  }
  return found ? "match" : "absent";
}

type PendingConfirmationEnqueueResult = PendingConfirmationMutationResult
  | { readonly ok: false; readonly error: "lock-unavailable" | "lock-failed" };

/** Protege a entrada antes de solicitar a escrita no histórico. */
export async function enqueuePendingConfirmation(
  storage: ActivityStorage, confirmation: PendingConfirmation, coordinator?: ActivityLockCoordinator | null,
): Promise<PendingConfirmationEnqueueResult> {
  try {
    const locks = resolveLocks(coordinator);
    if (!locks) return { ok: false, error: "lock-unavailable" };
    return await locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => {
      const insertion = insertPendingConfirmation(storage, confirmation);
      if (!insertion.ok) return insertion;
      const proof = readPendingConfirmations(storage);
      if (!proof.ok) return proof;
      return proof.envelope.confirmations.some(entry => entry.block.blockId === confirmation.block.blockId)
        ? insertion : { ok: false, error: "write-failed" };
    });
  } catch {
    return { ok: false, error: "lock-failed" };
  }
}

interface CurrentConfirmation {
  readonly confirmation: PendingConfirmation;
  /** Fallback somente após falha de escrita da fila. Verify comprova um escritor injetado. */
  readonly mode: "queued" | "fallback" | "verify";
}

/** Processa uma entrada da fila. Com a evidência esperada em memória, também
 * comprova conclusões de outra aba e permite fallback pelo mesmo escritor. */
export async function recoverPendingConfirmation(
  storage: ActivityStorage, target: string | CurrentConfirmation, coordinator?: ActivityLockCoordinator | null,
): Promise<PendingConfirmationRecoveryResult> {
  try {
    const locks = resolveLocks(coordinator);
    if (!locks) return { ok: false, stage: "lock", error: "lock-unavailable" };
    return await locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" },
      () => recoverPendingConfirmationLocked(storage, target));
  } catch {
    return { ok: false, stage: "lock", error: "lock-failed" };
  }
}

function recoverPendingConfirmationLocked(
  storage: ActivityStorage, target: string | CurrentConfirmation,
): PendingConfirmationRecoveryResult {
  const supplied = typeof target === "string" ? undefined : target;
  const blockId = typeof target === "string" ? target : target.confirmation.block.blockId;
  if (!validId(blockId)) return { ok: false, stage: "queue", error: "invalid-input" };
  const queue = readPendingConfirmations(storage);
  if (!queue.ok) return { ...queue, stage: "queue" };
  const queued = queue.envelope.confirmations.find(entry => entry.block.blockId === blockId);
  const pending = supplied?.confirmation ?? queued;
  if (!pending) return { ok: false, stage: "queue", error: "not-found" };
  if (supplied && queued) {
    // Com a entrada presente, insert somente valida a identidade e o conteúdo.
    const match = insertPendingConfirmation(storage, pending);
    if (!match.ok) return { ...match, stage: "queue",
      error: match.error === "write-failed" ? "conflict" : match.error };
  } else if (supplied && queue.envelope.confirmations.some(entry =>
    entry.sessionId === pending.sessionId && entry.block.id === pending.block.id)) {
    return { ok: false, stage: "queue", error: "conflict" };
  }

  const expected = pendingEvidence(pending);
  if (!expected) return { ok: false, stage: "history", error: "invalid-input" };
  const reads = trackReads(storage);
  const { result: current, histories } = inspect(reads.reader, reads.lookup);
  if (!current.ok || !histories) return { ok: false, stage: "history", error: current.error ?? "invalid-data" };

  const existing = locateEvidence(histories, expected, pending.evidenceVersion);
  if (existing === "conflict") return { ok: false, stage: "history", error: "conflict" };
  const goalFailure = checkOriginalGoal(reads.lookup, pending);
  if (goalFailure) return goalFailure;

  if (existing === "absent") {
    if (supplied?.mode === "verify") return { ok: false, stage: "history", error: "unconfirmed-write" };
    if (!queued && supplied?.mode !== "fallback") return { ok: false, stage: "queue", error: "not-found" };
    const write = writeActivitiesLocked(storage, current, histories, reads, [expected]);
    if (!write.ok && write.error !== "write-failed") {
      return { ok: false, stage: "history", error: write.error ?? "write-failed" };
    }
    // Um setItem que lançou exceção pode ter gravado. Só a releitura confirma.
    const proof = inspect(storage);
    if (!proof.result.ok || !proof.histories) {
      return { ok: false, stage: "history", error: proof.result.error ?? "invalid-data" };
    }
    const match = locateEvidence(proof.histories, expected, pending.evidenceVersion);
    if (match !== "match") {
      return { ok: false, stage: "history", error: match === "conflict" ? "conflict" : write.error ?? "unconfirmed-write" };
    }
    const goalFailure = checkOriginalGoal(createDailyGoalLookup(storage), pending);
    if (goalFailure) return goalFailure;
  }

  if (!queued) return { ok: true, status: existing === "match" ? "already-persisted" : "persisted" };
  const removal = removePendingConfirmation(storage, pending);
  if (!removal.ok) return { ...removal, stage: "cleanup" };
  const remaining = readPendingConfirmations(storage);
  if (!remaining.ok) return { ...remaining, stage: "cleanup" };
  if (remaining.envelope.confirmations.some(entry => entry.block.blockId === blockId)) {
    return { ok: false, stage: "cleanup", error: "unconfirmed-cleanup" };
  }
  return { ok: true, status: existing === "match" ? "already-persisted" : "persisted" };
}

function markVerified(record: ActivityEvidence): void {
  Object.freeze(record.block);
  Object.freeze(record);
  verifiedV2.add(record);
}

/** Projeções de evidências para validateStudyDay; v2 exige a instância verificada pelo armazenamento. */
export function activitiesToFocusSessions(evidence: readonly ActivityEvidence[]): FocusSession[] {
  const formatters: Formatters = new Map();
  return evidence.map(record => {
    const version = record.block?.blockMinutes === undefined && record.block?.startedAt === undefined ? 1 : 2;
    if (version === 2 && !verifiedV2.has(record)) throw new RangeError("Evidência v2 não verificada");
    const parsed = version === 2 ? record : parseEvidence(record, version, formatters);
    if (!parsed) throw new RangeError("Evidência inválida");
    const { timeZone, block } = parsed;
    return { ...(parsed.sessionId === undefined ? {} : { sessionId: parsed.sessionId }),
      status: "ended", timeZone, date: block.date, lastObservedAt: block.confirmedAt,
      activeMs: (block.blockMinutes ?? DEFAULT_BLOCK_MINUTES) * 60_000, partialMs: 0, blocks: [{ ...block }] };
  });
}
