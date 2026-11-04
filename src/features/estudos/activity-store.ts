import type { FocusBlock, FocusSession } from "./focus-session";

export const ACTIVITY_STORAGE_KEY = "juh:atividades:v1";

export interface ActivityStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ActivityEvidence {
  readonly timeZone: string;
  readonly block: FocusBlock & { readonly confirmedAt: number };
}

export type ActivityError = "read-failed" | "invalid-data" | "unsupported-version"
  | "invalid-records" | "invalid-input" | "conflict" | "write-failed";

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

function parseEvidence(value: unknown): ActivityEvidence | null {
  if (!object(value) || typeof value.timeZone !== "string" || !object(value.block)) return null;
  const { id, date, completedAt, deadline, confirmedAt } = value.block;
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
  return { timeZone: value.timeZone, block: { id, date, completedAt, deadline, confirmedAt } };
}

// Mesma identidade conservadora de validateStudyDay; IDs são locais à sessão.
function unique(records: readonly ActivityEvidence[]): ActivityEvidence[] {
  return [...new Map([...records].reverse().map(record => [record.block.completedAt, record])).values()]
    .sort((a, b) => a.block.completedAt - b.block.completedAt);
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
  return { ok: rejectedRecords === 0, evidence: unique(evidence), rejectedRecords,
    ...(rejectedRecords > 0 ? { error: "invalid-records" as const } : {}) };
}

/** Não acessa window ao importar; aceita localStorage ou adaptador equivalente. */
export function readActivities(storage: ActivityStorage): ActivityResult {
  try { return decode(storage.getItem(ACTIVITY_STORAGE_KEY)); }
  catch { return { ok: false, evidence: [], rejectedRecords: 0, error: "read-failed" }; }
}

/**
 * Acrescenta evidências, nunca substitui o histórico pelo snapshot de uma aba.
 * Releitura detecta conflitos observáveis, mas getItem/setItem não são atômicos:
 * outra aba ainda pode gravar entre a última leitura e setItem e perder dados.
 * Uma integração que exija exclusão mútua deve serializar TODOS os escritores
 * (por exemplo, Web Locks) ou adotar armazenamento transacional.
 * Em eventos storage, o consumidor deve reler; não manter cópia como fonte única.
 * Dados corrompidos/versões desconhecidas bloqueiam gravações, sem apagar o bruto.
 * Persistência local não autentica a origem das evidências.
 */
export function appendActivities(storage: ActivityStorage, sessions: readonly FocusSession[]): ActivityResult {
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
      const record = parseEvidence({ timeZone: session.timeZone, block });
      if (!record || ids.has(record.block.id)) return { ...current, ok: false, error: "invalid-input" };
      ids.add(record.block.id);
      additions.push(record);
    }
  }
  let latest: string | null;
  try { latest = storage.getItem(ACTIVITY_STORAGE_KEY); }
  catch { return { ...current, ok: false, error: "read-failed" }; }
  if (latest !== raw) return { ...decode(latest), ok: false, error: "conflict" };
  const evidence = unique([...current.evidence, ...additions]);
  if (JSON.stringify(evidence) === JSON.stringify(current.evidence)) return current;
  try { storage.setItem(ACTIVITY_STORAGE_KEY, JSON.stringify({ version: 1, evidence })); }
  catch { return { ...current, ok: false, error: "write-failed" }; }
  return { ok: true, evidence, rejectedRecords: 0 };
}

/** Projeções de evidências para validateStudyDay; não são sessões retomáveis. */
export function activitiesToFocusSessions(evidence: readonly ActivityEvidence[]): FocusSession[] {
  return evidence.map(record => {
    const parsed = parseEvidence(record);
    if (!parsed) throw new RangeError("Evidência inválida");
    const { timeZone, block } = parsed;
    return { status: "ended", timeZone, date: block.date, lastObservedAt: block.confirmedAt,
      activeMs: 300_000, partialMs: 0, blocks: [block] };
  });
}
