import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { CONFIRMATION_MS } from "./focus-session.ts";
// @ts-expect-error O Node 24 executa os testes diretamente e exige a extensão.
import { PENDING_CONFIRMATIONS_STORAGE_KEY, insertPendingConfirmation, readPendingConfirmations, removePendingConfirmation, type PendingConfirmation } from "./pending-confirmations-store.ts";

function makeEntry(evidenceVersion: 1 | 2 = 1, date = "2026-11-23"): PendingConfirmation {
  const startedAt = Date.parse(date + "T15:00:00Z");
  const blockMinutes = evidenceVersion === 1 ? 5 : 25;
  const completedAt = startedAt + blockMinutes * 60_000;
  return {
    evidenceVersion, sessionId: `session-${date}-${evidenceVersion}`, timeZone: "America/Sao_Paulo",
    block: {
      id: 1, blockId: `block-${date}-${evidenceVersion}`, date, blockMinutes, startedAt, completedAt,
      deadline: completedAt + CONFIRMATION_MS, confirmedAt: completedAt + 1_000,
    },
    goal: { date, blockMinutes, lockedAt: startedAt - 1_000 },
  };
}

function memoryStorage(initial: string | null = null) {
  let raw = initial;
  let writes = 0;
  return {
    get raw() { return raw; },
    get writes() { return writes; },
    getItem(key: string) {
      assert.equal(key, PENDING_CONFIRMATIONS_STORAGE_KEY);
      return raw;
    },
    setItem(key: string, value: string) {
      assert.equal(key, PENDING_CONFIRMATIONS_STORAGE_KEY);
      writes++;
      raw = value;
    },
  };
}

function snapshot(confirmations: readonly unknown[]) {
  return { version: 1, confirmations };
}

test("chave ausente representa fila vazia sem escrita", () => {
  const storage = memoryStorage();
  assert.deepEqual(readPendingConfirmations(storage), { ok: true, envelope: snapshot([]) });
  assert.equal(storage.writes, 0);
});

for (const version of [1, 2] as const) {
  test(`grava e relê todos os campos originais de uma pendência v${version}`, () => {
    const storage = memoryStorage();
    const entry = makeEntry(version);
    assert.deepEqual(insertPendingConfirmation(storage, entry), { ok: true, status: "inserted" });
    assert.deepEqual(JSON.parse(storage.raw!), snapshot([entry]));
    assert.deepEqual(readPendingConfirmations(memoryStorage(storage.raw)), { ok: true, envelope: snapshot([entry]) });
  });
}

test("a mesma confirmação é idempotente mesmo com outra ordem de propriedades", () => {
  const entry = makeEntry();
  const { goal, ...rest } = entry;
  const storage = memoryStorage(JSON.stringify(snapshot([entry])));
  assert.deepEqual(insertPendingConfirmation(storage, { goal, ...rest }), { ok: true, status: "already-present" });
  assert.equal(storage.writes, 0);
});

test("o mesmo blockId com conteúdo diferente é recusado na leitura e inserção", () => {
  const entry = makeEntry();
  const changed = { ...entry, block: { ...entry.block, confirmedAt: entry.block.confirmedAt + 1 } };
  const original = JSON.stringify(snapshot([entry]));
  const storage = memoryStorage(original);
  const conflict = { ok: false, error: "conflict" };
  assert.deepEqual(insertPendingConfirmation(storage, changed), conflict);
  assert.deepEqual(readPendingConfirmations(memoryStorage(JSON.stringify(snapshot([entry, changed])))), conflict);
  assert.equal(storage.raw, original);
  assert.equal(storage.writes, 0);
});

test("o mesmo número de bloco na mesma sessão não aceita outro blockId", () => {
  const entry = makeEntry();
  const changed = { ...entry, block: { ...entry.block, blockId: "another-block" } };
  const storage = memoryStorage(JSON.stringify(snapshot([entry])));
  assert.deepEqual(insertPendingConfirmation(storage, changed), { ok: false, error: "conflict" });
  assert.deepEqual(readPendingConfirmations(memoryStorage(JSON.stringify(snapshot([entry, changed])))),
    { ok: false, error: "conflict" });
  assert.equal(storage.writes, 0);
});

test("a fila preserva confirmações de datas e durações diferentes", () => {
  const storage = memoryStorage();
  const entries = [makeEntry(1), makeEntry(2, "2026-11-24")];
  for (const entry of entries) {
    assert.deepEqual(insertPendingConfirmation(storage, entry), { ok: true, status: "inserted" });
  }
  assert.deepEqual(readPendingConfirmations(storage), { ok: true, envelope: snapshot(entries) });
});

const entry = makeEntry(2);
const { confirmedAt, ...unconfirmed } = entry.block;
const invalidRecords: [string, unknown][] = [
  ["confirmação ausente mesmo com confirmed true", { ...entry, block: { ...unconfirmed, confirmed: true } }],
  ["confirmação nula", { ...entry, block: { ...unconfirmed, confirmedAt: null } }],
  ["confirmação expirada", { ...entry, block: { ...entry.block, confirmedAt: entry.block.deadline + 1 } }],
  ["confirmação anterior à conclusão", { ...entry, block: { ...entry.block, confirmedAt: entry.block.completedAt - 1 } }],
  ["bloco incompleto", { ...entry, block: { ...entry.block, startedAt: entry.block.startedAt + 1 } }],
  ["meta com duração incompatível", { ...entry, goal: { ...entry.goal, blockMinutes: 5 } }],
  ["meta bloqueada após o início", { ...entry, goal: { ...entry.goal, lockedAt: entry.block.startedAt + 1 } }],
  ["meta bloqueada em outro dia", { ...entry, goal: { ...entry.goal, lockedAt: entry.goal.lockedAt - 86_400_000 } }],
  ["referência de meta ausente", { ...entry, goal: undefined }],
  ["timestamp inválido", { ...entry, block: { ...entry.block, startedAt: "inválido" } }],
  ["prazo contraditório", { ...entry, block: { ...entry.block, deadline: entry.block.deadline + 1 } }],
  ["data civil incompatível com os instantes", { ...entry, block: { ...entry.block, date: "2026-11-24" },
    goal: { ...entry.goal, date: "2026-11-24" } }],
  ["sessão sem ID global", { ...entry, sessionId: undefined }],
  ["ID de bloco inválido", { ...entry, block: { ...entry.block, blockId: "bloco com espaço" } }],
  ["duração não autorizada", { ...entry, block: { ...entry.block, blockMinutes: 7 } }],
  ["duração sem representação em v1", { ...entry, evidenceVersion: 1 }],
  ["fuso inválido", { ...makeEntry(), timeZone: "Invalid/Zone" }],
];

for (const [description, invalid] of invalidRecords) {
  test(`recusa ${description}`, () => {
    const original = JSON.stringify(snapshot([makeEntry()]));
    const storage = memoryStorage(original);
    assert.deepEqual(insertPendingConfirmation(storage, invalid as PendingConfirmation),
      { ok: false, error: "invalid-input" });
    assert.equal(storage.raw, original);
    assert.equal(storage.writes, 0);
    assert.deepEqual(readPendingConfirmations(memoryStorage(JSON.stringify(snapshot([invalid])))),
      { ok: false, error: "invalid-data" });
  });
}

test("aceita confirmação exatamente no limite original de 60 segundos", () => {
  const storage = memoryStorage();
  const atDeadline = { ...entry, block: { ...entry.block, confirmedAt: entry.block.deadline } };
  assert.deepEqual(insertPendingConfirmation(storage, atDeadline), { ok: true, status: "inserted" });
  assert.deepEqual(readPendingConfirmations(storage), { ok: true, envelope: snapshot([atDeadline]) });
});

for (const [raw, error] of [
  ["{", "invalid-json"],
  ['{"version":2,"confirmations":[]}', "unsupported-version"],
  ['{"version":1}', "invalid-data"],
] as const) {
  test(`recusa ${error} sem sobrescrever armazenamento`, () => {
    const storage = memoryStorage(raw);
    const failure = { ok: false, error };
    assert.deepEqual(readPendingConfirmations(storage), failure);
    assert.deepEqual(insertPendingConfirmation(storage, entry), failure);
    assert.deepEqual(removePendingConfirmation(storage, entry), failure);
    assert.equal(storage.raw, raw);
    assert.equal(storage.writes, 0);
  });
}

test("falha de leitura impede inserção e remoção", () => {
  const stored = memoryStorage();
  const storage = { ...stored, getItem() { throw new Error("leitura indisponível"); } };
  const failure = { ok: false, error: "read-failed" };
  assert.deepEqual(readPendingConfirmations(storage), failure);
  assert.deepEqual(insertPendingConfirmation(storage, entry), failure);
  assert.deepEqual(removePendingConfirmation(storage, entry), failure);
  assert.equal(stored.writes, 0);
});

test("falha de gravação é explícita na inserção e remoção", () => {
  const original = JSON.stringify(snapshot([entry]));
  const stored = memoryStorage(original);
  const storage = { ...stored, setItem() { throw new Error("cota excedida"); } };
  const failure = { ok: false, error: "write-failed" };
  assert.deepEqual(insertPendingConfirmation(storage, makeEntry()), failure);
  assert.deepEqual(removePendingConfirmation(storage, entry), failure);
  assert.equal(stored.raw, original);
});

test("remoção verifica a confirmação esperada e preserva demais registros e campos desconhecidos", () => {
  const other = makeEntry();
  const extended = { ...other, goal: { ...other.goal, extra: true } };
  const original = JSON.stringify({ ...snapshot([entry, extended]), metadata: { keep: true } });
  const storage = memoryStorage(original);
  const stale = { ...entry, block: { ...entry.block, confirmedAt: confirmedAt + 1 } };
  assert.deepEqual(removePendingConfirmation(storage, stale), { ok: false, error: "conflict" });
  assert.equal(storage.raw, original);
  assert.deepEqual(removePendingConfirmation(storage, entry), { ok: true, status: "removed" });
  assert.deepEqual(JSON.parse(storage.raw!), { ...snapshot([extended]), metadata: { keep: true } });
  assert.deepEqual(removePendingConfirmation(storage, entry), { ok: true, status: "not-found" });
  assert.equal(storage.writes, 1);
});

test("inserção preserva campos desconhecidos e trata IDs especiais como dados", () => {
  const extended = { ...entry, extra: [1, 2] };
  const storage = memoryStorage(JSON.stringify({ ...snapshot([extended]), metadata: true }));
  const other = makeEntry();
  const special = { ...other, block: { ...other.block, blockId: "__proto__" } };
  assert.deepEqual(insertPendingConfirmation(storage, special), { ok: true, status: "inserted" });
  assert.deepEqual(JSON.parse(storage.raw!), { ...snapshot([extended, special]), metadata: true });
});
