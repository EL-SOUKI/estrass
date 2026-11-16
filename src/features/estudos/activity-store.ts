import type { FocusBlock, FocusSession } from "./focus-session";

export const ACTIVITY_STORAGE_KEY = "juh:atividades:v1";

export interface ActivityStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ActivityEvidence {
  readonly sessionId?: string;
  readonly timeZone: string;
  readonly block: FocusBlock & { readonly confirmedAt: number };
}

export type ActivityError = "read-failed" | "invalid-data" | "unsupported-version"
  | "invalid-records" | "invalid-input" | "conflict" | "write-failed"
  | "lock-unavailable" | "lock-failed";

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

function parseEvidence(value: unknown): ActivityEvidence | null {
  if (!object(value) || typeof value.timeZone !== "string" || !object(value.block)) return null;
  const { id, date, completedAt, deadline, confirmedAt } = value.block;
  if (("sessionId" in value || "blockId" in value.block)
    && (!validId(value.sessionId) || !validId(value.block.blockId))) return null;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
    || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000-")
    || !timestamp(completedAt) || !timestamp(deadline) || !timestamp(confirmedAt)
    || deadline !== completedAt + 60_000 || confirmedAt < completedAt || confirmedAt > deadline) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: value.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    if (formatter.format(completedAt) !== date || formatter.format(confirmedAt) !== date) return null;
  } catch { return null; }
  return { ...value, timeZone: value.timeZone, block: { ...value.block, id, date, completedAt, deadline, confirmedAt } };
}

// O ID numérico é local e não diferencia cópias da mesma identidade global.
function identity(record: ActivityEvidence): string {
  return record.sessionId === undefined
    ? JSON.stringify(["legacy", record.block.completedAt])
    : JSON.stringify(["modern", record.block.blockId]);
}

function unique(records: readonly ActivityEvidence[]): ActivityEvidence[] {
  return [...new Map([...records].reverse().map(record => [identity(record), record])).values()]
    .sort((a, b) => a.block.completedAt - b.block.completedAt);
}

function conflicting(records: readonly ActivityEvidence[]): boolean {
  const blocks = new Map<string, string>();
  const slots = new Map<string, string>();
  for (const { sessionId, timeZone, block } of records) {
    if (sessionId === undefined) continue;
    const blockId = block.blockId!;
    const fingerprint = JSON.stringify([sessionId, timeZone, block.date,
      block.completedAt, block.deadline, block.confirmedAt]);
    const slot = JSON.stringify([sessionId, block.id]);
    if ((blocks.has(blockId) && blocks.get(blockId) !== fingerprint)
      || (slots.has(slot) && slots.get(slot) !== blockId)) return true;
    blocks.set(blockId, fingerprint);
    slots.set(slot, blockId);
  }
  return false;
}

function decode(raw: string | null): ActivityResult {
  if (raw === null) return { ok: true, evidence: [], rejectedRecords: 0 };
  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { return { ok: false, evidence: [], rejectedRecords: 0, error: "invalid-data" }; }
  if (!object(data)) return { ok: false, evidence: [], rejectedRecords: 0, error: "invalid-data" };
  if (data.version !== 1) return { ok: false, evidence: [], rejectedRecords: 0, error: "unsupported-version" };
  if (!Array.isArray(data.evidence)) return { ok: false, evidence: [], rejectedRecords: 0, error: "invalid-data" };
  const evidence: ActivityEvidence[] = [];
  let rejectedRecords = 0;
  for (const value of data.evidence) {
    const record = parseEvidence(value);
    if (record) evidence.push(record);
    else rejectedRecords++;
  }
  // Não escolhe um vencedor nem permite fallback legado em histórico contraditório.
  // O bruto fica intacto e toda escrita é bloqueada até resolução explícita.
  if (conflicting(evidence)) return { ok: false, evidence: [],
    rejectedRecords: data.evidence.length, error: "invalid-records" };
  return { ok: rejectedRecords === 0, evidence: unique(evidence), rejectedRecords,
    ...(rejectedRecords > 0 ? { error: "invalid-records" as const } : {}) };
}

/** Não acessa window ao importar; aceita localStorage ou adaptador equivalente. */
export function readActivities(storage: ActivityStorage): ActivityResult {
  try { return decode(storage.getItem(ACTIVITY_STORAGE_KEY)); }
  catch { return { ok: false, evidence: [], rejectedRecords: 0, error: "read-failed" }; }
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
 * Única entrada pública de gravação. Leitura, validação, deduplicação e escrita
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
    // Resolução apenas na chamada: nenhuma API do navegador é lida ao importar.
    const locks = coordinator === undefined
      ? (typeof navigator !== "undefined" ? navigator.locks : undefined)
      : coordinator;
    if (!locks) return { ok: false, evidence: [], rejectedRecords: 0, error: "lock-unavailable" };
    return await locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" },
      () => appendActivitiesLocked(storage, sessions));
  } catch {
    return { ok: false, evidence: [], rejectedRecords: 0, error: "lock-failed" };
  }
}

// Privada: a interface não pode importar uma gravação sem coordenação.
// A releitura defensiva continua detectando interferências de escritores antigos.
function appendActivitiesLocked(storage: ActivityStorage, sessions: readonly FocusSession[]): ActivityResult {
  let raw: string | null;
  try { raw = storage.getItem(ACTIVITY_STORAGE_KEY); }
  catch { return { ok: false, evidence: [], rejectedRecords: 0, error: "read-failed" }; }
  const current = decode(raw);
  if (!current.ok) return current;
  const additions: ActivityEvidence[] = [];
  if (!Array.isArray(sessions)) return { ...current, ok: false, error: "invalid-input" };
  for (const session of sessions) {
    if (!session || !Array.isArray(session.blocks)) return { ...current, ok: false, error: "invalid-input" };
    const ids = new Set<number>();
    for (const block of session.blocks) {
      // Pendências normais do motor não são evidências persistíveis.
      if (block && block.confirmedAt === null) continue;
      const record = parseEvidence({ timeZone: session.timeZone,
        ...("sessionId" in session ? { sessionId: session.sessionId } : {}), block });
      if (!record || ids.has(record.block.id)) return { ...current, ok: false, error: "invalid-input" };
      ids.add(record.block.id);
      additions.push(record);
    }
  }
  const stored: ActivityEvidence[] = raw === null ? [] : JSON.parse(raw).evidence;
  if (conflicting([...stored, ...additions])) {
    return { ...current, ok: false, error: "invalid-input" };
  }
  let latest: string | null;
  try { latest = storage.getItem(ACTIVITY_STORAGE_KEY); }
  catch { return { ...current, ok: false, error: "read-failed" }; }
  if (latest !== raw) return { ...decode(latest), ok: false, error: "conflict" };
  // Acrescenta ao bruto: preserva campos desconhecidos e cópias históricas,
  // inclusive metadados distintos de registros com a mesma identidade.
  const envelope = raw === null ? { version: 1, evidence: [] } : JSON.parse(raw);
  const known = new Set(current.evidence.map(identity));
  const fresh = unique(additions).filter(record => !known.has(identity(record)));
  if (fresh.length === 0) return current;
  const evidence = unique([...current.evidence, ...fresh]);
  try { storage.setItem(ACTIVITY_STORAGE_KEY, JSON.stringify({ ...envelope,
    evidence: [...envelope.evidence, ...fresh] })); }
  catch { return { ...current, ok: false, error: "write-failed" }; }
  return { ok: true, evidence, rejectedRecords: 0 };
}

/** Projeções de evidências para validateStudyDay; não são sessões retomáveis. */
export function activitiesToFocusSessions(evidence: readonly ActivityEvidence[]): FocusSession[] {
  return evidence.map(record => {
    const parsed = parseEvidence(record);
    if (!parsed) throw new RangeError("Evidência inválida");
    const { timeZone, block } = parsed;
    return { ...(parsed.sessionId === undefined ? {} : { sessionId: parsed.sessionId }),
      status: "ended", timeZone, date: block.date, lastObservedAt: block.confirmedAt,
      activeMs: 300_000, partialMs: 0, blocks: [block] };
  });
}
