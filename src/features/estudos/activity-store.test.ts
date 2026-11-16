import assert from "node:assert/strict";
import { test } from "node:test";
import type { FocusSession } from "./focus-session";
import type { ActivityStorage, ActivityLockCoordinator } from "./activity-store";

const storePath = "./activity-store.ts";
const motorPath = "./focus-session.ts";
const validatorPath = "./validate-study-day.ts";
const { ACTIVITY_STORAGE_KEY: key, ACTIVITY_LOCK_NAME, appendActivities: coordinatedAppend, readActivities, activitiesToFocusSessions }:
  typeof import("./activity-store") = await import(storePath);
const { createFocusSession, transitionFocusSession }:
  typeof import("./focus-session") = await import(motorPath);
const { validateStudyDay }: typeof import("./validate-study-day") = await import(validatorPath);

// Simulação determinística em um processo; não representa abas reais.
class QueuedLocks implements ActivityLockCoordinator {
  private tail: Promise<unknown> = Promise.resolve();
  requests: string[] = [];
  request<T>(name: string, options: { mode: "exclusive" }, operation: () => T): Promise<T> {
    assert.equal(options.mode, "exclusive");
    this.requests.push(name);
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
const testLocks = new QueuedLocks();
function appendActivities(storage: ActivityStorage, sessions: readonly FocusSession[]) {
  return coordinatedAppend(storage, sessions, testLocks);
}

class MemoryStorage implements ActivityStorage {
  data = new Map<string, string>();
  reads: string[] = [];
  writes = 0;
  failRead = false;
  failWrite = false;
  getItem(key: string) {
    this.reads.push(key);
    if (this.failRead) throw new Error("leitura indisponível");
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrite) throw new Error("quota excedida");
    this.writes++;
    this.data.set(key, value);
  }
}

function session(start = "2026-11-04T12:00:00Z"): FocusSession {
  let now = Date.parse(start);
  let state = createFocusSession(() => now);
  state = transitionFocusSession(state, { type: "start" }, () => now);
  for (let i = 0; i < 10; i++) {
    now += 30_000;
    state = transitionFocusSession(state, { type: "tick" }, () => now);
  }
  return transitionFocusSession(state, { type: "confirm", blockId: 1 }, () => now);
}

test("armazena envelope v1 e relê evidência confirmada real", async () => {
  const storage = new MemoryStorage();
  assert.deepEqual(readActivities(storage), { ok: true, evidence: [], rejectedRecords: 0 });
  const result = (await appendActivities(storage, [session()]));
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(storage.data.get(key)!).version, 1);
  assert.deepEqual(readActivities(storage), result);
});

test("não lê nem altera calendário legado", async () => {
  const storage = new MemoryStorage();
  storage.data.set("juh:calendario:v1", "registro legado intocado");
  await appendActivities(storage, [session()]);
  assert.equal(storage.data.get("juh:calendario:v1"), "registro legado intocado");
  assert.ok(storage.reads.every(readKey => readKey === key));
});

test("deduplica snapshots e IDs alterados entre sessões sem regravar", async () => {
  const storage = new MemoryStorage();
  const source = session();
  await appendActivities(storage, [source]);
  const copy = { ...source, blocks: source.blocks.map(block => ({ ...block, id: 99 })) };
  assert.equal((await appendActivities(storage, [source, copy])).evidence.length, 1);
  assert.equal(storage.writes, 1);
});

test("preserva histórico quando outra aba adicionou evidências antes da gravação", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session("2026-11-03T12:00:00Z")]);
  await appendActivities(storage, [session()]);
  const result = (await appendActivities(storage, [session("2026-11-05T12:00:00Z")]));
  assert.deepEqual(result.evidence.map(record => record.block.date), ["2026-11-03", "2026-11-04", "2026-11-05"]);
});

test("pendências não são persistidas e confirmação expirada é recusada", async () => {
  const storage = new MemoryStorage();
  const source = session();
  assert.equal((await appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: null })) }])).ok, true);
  assert.equal(storage.writes, 0);
  const result = (await appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: b.deadline + 1 })) }]));
  assert.equal(result.error, "invalid-input");
  assert.equal(storage.writes, 0);
});

test("JSON corrompido, envelope inválido e versão desconhecida bloqueiam escrita", async () => {
  for (const raw of ["{", "null", "[]", "{}", '{"version":2,"evidence":[]}', '{"version":1,"evidence":{}}']) {
    const storage = new MemoryStorage();
    storage.data.set(key, raw);
    assert.equal(readActivities(storage).ok, false);
    assert.equal((await appendActivities(storage, [session()])).ok, false);
    assert.equal(storage.data.get(key), raw);
    assert.equal(storage.writes, 0);
  }
});

test("recupera registros válidos de histórico misto e preserva conteúdo bruto", async () => {
  const storage = new MemoryStorage();
  const evidence = (await appendActivities(storage, [session()])).evidence;
  const raw = JSON.stringify({ version: 1, evidence: [null, ...evidence, { block: {} }] });
  storage.data.set(key, raw);
  const result = readActivities(storage);
  assert.deepEqual(result.evidence, evidence);
  assert.equal(result.rejectedRecords, 2);
  assert.equal(result.error, "invalid-records");
  assert.equal((await appendActivities(storage, [session("2026-11-05T12:00:00Z")])).ok, false);
  assert.equal(storage.data.get(key), raw);
});

test("valida campos, fuso, datas civis e prazo de cada registro carregado", async () => {
  const storage = new MemoryStorage();
  const [record] = (await appendActivities(storage, [session()])).evidence;
  const invalid = [null, {}, { ...record, timeZone: "inválido" }, ...[
    { id: 0 }, { id: 1.5 }, { date: "2026-02-30" }, { date: "2026-11-05" },
    { confirmedAt: null }, { completedAt: "ontem" }, { deadline: 0 },
    { confirmedAt: record.block.completedAt - 1 }, { confirmedAt: record.block.deadline + 1 },
  ].map(patch => ({ ...record, block: { ...record.block, ...patch } }))];
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [...invalid, record, record] }));
  const result = readActivities(storage);
  assert.equal(result.rejectedRecords, invalid.length);
  assert.deepEqual(result.evidence, [record]);
});

test("falha de leitura nunca vira histórico vazio gravável", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  storage.failRead = true;
  assert.equal(readActivities(storage).error, "read-failed");
  assert.equal((await appendActivities(storage, [session()])).error, "read-failed");
  assert.equal(storage.data.get(key), raw);
  assert.equal(storage.writes, 1);
});

test("falha de gravação mantém histórico e retorna apenas evidências persistidas", async () => {
  const storage = new MemoryStorage();
  const previous = (await appendActivities(storage, [session()]));
  const raw = storage.data.get(key);
  storage.failWrite = true;
  const result = (await appendActivities(storage, [session("2026-11-05T12:00:00Z")]));
  assert.equal(result.error, "write-failed");
  assert.deepEqual(result.evidence, previous.evidence);
  assert.equal(storage.data.get(key), raw);
});

test("detecta alteração por outra aba entre leituras e não sobrescreve", async () => {
  const base = new MemoryStorage();
  await appendActivities(base, [session()]);
  const external = new MemoryStorage();
  external.data.set(key, base.data.get(key)!);
  await (await appendActivities(external, [session("2026-11-05T12:00:00Z")]));
  let reads = 0;
  const storage: ActivityStorage = {
    getItem(key) {
      if (++reads === 2) base.setItem(key, external.data.get(key)!);
      return base.getItem(key);
    },
    setItem: (key, value) => base.setItem(key, value),
  };
  const result = (await appendActivities(storage, [session("2026-11-06T12:00:00Z")]));
  assert.equal(result.error, "conflict");
  assert.equal(readActivities(base).evidence.length, 2);
  assert.equal(base.writes, 2);
});

test("falha na releitura também bloqueia gravação", async () => {
  const storage = new MemoryStorage();
  let reads = 0;
  const adapter: ActivityStorage = {
    getItem(key) { if (++reads === 2) throw new Error("falha"); return storage.getItem(key); },
    setItem: (key, value) => storage.setItem(key, value),
  };
  assert.equal((await appendActivities(adapter, [session()])).error, "read-failed");
  assert.equal(storage.writes, 0);
});

test("rejeita entrada malformada sem alterar histórico", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  for (const input of [null, [null], [{}], [{ ...session(), blocks: [null] }]]) {
    assert.equal((await appendActivities(storage, input as unknown as FocusSession[])).error, "invalid-input");
    assert.equal(storage.data.get(key), raw);
  }
});

test("projeção integra com validateStudyDay sem colidir IDs locais", async () => {
  const storage = new MemoryStorage();
  await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
  const { evidence } = readActivities(storage);
  evidence.forEach(record => { Object.freeze(record.block); Object.freeze(record); });
  Object.freeze(evidence);
  const sessions = activitiesToFocusSessions(evidence);
  assert.equal(validateStudyDay({ date: "2026-11-04", sessions,
    timeZone: "America/Sao_Paulo", now: Date.parse("2026-11-04T20:00:00Z") }).validated, true);
  assert.equal(sessions[0].status, "ended");
});

function legacy(source: FocusSession): FocusSession {
  const { sessionId: omittedSessionId, ...rest } = source;
  void omittedSessionId;
  return { ...rest, blocks: source.blocks.map(block => {
    const { blockId: omittedBlockId, ...rest } = block;
    void omittedBlockId;
    return rest;
  }) };
}

function count(storage: ActivityStorage): number {
  return validateStudyDay({ date: "2026-11-04",
    sessions: activitiesToFocusSessions(readActivities(storage).evidence),
    timeZone: "America/Sao_Paulo", now: Date.parse("2026-11-04T20:00:00Z") }).confirmedBlocks;
}

test("preserva IDs exatos em gravação, leitura, projeção e operações repetidas", async () => {
  const storage = new MemoryStorage();
  const source = session();
  const before = JSON.stringify(source);
  source.blocks.forEach(Object.freeze);
  Object.freeze(source.blocks);
  Object.freeze(source);
  await appendActivities(storage, [source]);
  await appendActivities(storage, [session("2026-11-05T12:00:00Z")]);
  await appendActivities(storage, [source]);
  const [record] = readActivities(storage).evidence;
  const [projected] = activitiesToFocusSessions([record]);
  assert.equal(record.sessionId, source.sessionId);
  assert.equal(record.block.blockId, source.blocks[0].blockId);
  assert.equal(projected.sessionId, source.sessionId);
  assert.deepEqual(projected.blocks, source.blocks);
  assert.equal(JSON.stringify(source), before);
  assert.equal(storage.writes, 2);
});

test("dois modernos distintos no mesmo instante sobrevivem e validam o dia", async () => {
  const storage = new MemoryStorage();
  const sources = [session(), session()];
  assert.equal((await appendActivities(storage, sources)).evidence.length, 2);
  assert.equal(readActivities(storage).evidence.length, 2);
  assert.equal(count(storage), 2);
  await appendActivities(storage, sources);
  assert.equal(storage.writes, 1);
});

test("legados mantêm deduplicação histórica e coexistem com modernos", async () => {
  const storage = new MemoryStorage();
  const old = legacy(session());
  await appendActivities(storage, [old, old]);
  assert.equal(count(storage), 1);
  const [record] = readActivities(storage).evidence;
  assert.equal("sessionId" in record, false);
  assert.equal("blockId" in record.block, false);
  await appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
  assert.equal(readActivities(storage).evidence.length, 3);
  assert.equal(count(storage), 2);
});

test("IDs incompletos ou inválidos são rejeitados sem fallback legado", async () => {
  const source = session();
  const invalid = [undefined, null, "", "a b", "a\n", "x".repeat(201), 42];
  for (const value of invalid) {
    for (const field of ["sessionId", "blockId"]) {
      const candidate = field === "sessionId" ? { ...source, sessionId: value }
        : { ...source, blocks: source.blocks.map(block => ({ ...block, blockId: value })) };
      const storage = new MemoryStorage();
      assert.equal((await appendActivities(storage, [candidate] as unknown as FocusSession[])).error, "invalid-input");
      assert.equal(storage.writes, 0);
      const raw = JSON.stringify({ version: 1, evidence: [{ sessionId: candidate.sessionId,
        timeZone: candidate.timeZone, block: candidate.blocks[0] }] });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal((await appendActivities(storage, [session()])).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("conflitos globais e de slot local bloqueiam append e histórico contraditório", async () => {
  const source = session();
  const variants = [
    { ...source, sessionId: "outra-sessao" },
    { ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: b.confirmedAt! + 1 })) },
    { ...source, blocks: source.blocks.map(b => ({ ...b, blockId: "outro-bloco" })) },
    { ...source, blocks: source.blocks.map(b => ({ ...b, completedAt: b.completedAt + 1,
      deadline: b.deadline + 1, confirmedAt: b.confirmedAt! + 1 })) },
  ];
  for (const variant of variants) {
    for (const pair of [[source, variant], [variant, source]]) {
      const storage = new MemoryStorage();
      await appendActivities(storage, [pair[0]]);
      const before = storage.data.get(key);
      assert.equal((await appendActivities(storage, [pair[1]])).error, "invalid-input");
      assert.equal(storage.data.get(key), before);
      const records = pair.map(s => ({ sessionId: s.sessionId, timeZone: s.timeZone, block: s.blocks[0] }));
      const raw = JSON.stringify({ version: 1, evidence: records });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal((await appendActivities(storage, [session()])).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("preserva campos desconhecidos do envelope, registros e blocos ao acrescentar", async () => {
  const storage = new MemoryStorage();
  const [base] = (await appendActivities(storage, [session()])).evidence;
  const records = [1, 2].map(n => ({ ...base, extra: { n }, block: { ...base.block, future: [n] } }));
  storage.data.set(key, JSON.stringify({ version: 1, future: { keep: true }, evidence: records }));
  assert.equal((await appendActivities(storage, [session("2026-11-05T12:00:00Z")])).ok, true);
  const saved = JSON.parse(storage.data.get(key)!);
  assert.deepEqual(saved.future, { keep: true });
  assert.deepEqual(saved.evidence.slice(0, 2), records);
  assert.equal(saved.evidence.length, 3);
});

test("aliases numéricos históricos também protegem slots locais em novos appends", async () => {
  const storage = new MemoryStorage();
  const source = session();
  const [record] = (await appendActivities(storage, [source])).evidence;
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [record,
    { ...record, block: { ...record.block, id: 99 } }] }));
  const before = storage.data.get(key);
  const variant = { ...source, blocks: source.blocks.map(b => ({ ...b, id: 99, blockId: "novo" })) };
  assert.equal((await appendActivities(storage, [variant])).error, "invalid-input");
  assert.equal(storage.data.get(key), before);
});

test("concorrência simulada preserva duas evidências distintas e IDs modernos", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const sources = [session(), session()];
  const first = coordinatedAppend(storage, [sources[0]], locks);
  const second = coordinatedAppend(storage, [sources[1]], locks);
  assert.equal(storage.reads.length, 0);
  const results = await Promise.all([first, second]);
  assert.ok(results.every(result => result.ok));
  assert.equal(results[1].evidence.length, 2);
  assert.deepEqual(new Set(readActivities(storage).evidence.map(r => JSON.stringify([r.sessionId, r.block.blockId]))),
    new Set(sources.map(s => JSON.stringify([s.sessionId, s.blocks[0].blockId]))));
  assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME, ACTIVITY_LOCK_NAME]);
  assert.equal(storage.writes, 2);
});

test("concorrência simulada deduplica a mesma evidência", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const source = session();
  const results = await Promise.all([coordinatedAppend(storage, [source], locks),
    coordinatedAppend(storage, [source], locks)]);
  assert.ok(results.every(result => result.ok && result.evidence.length === 1));
  assert.equal(storage.writes, 1);
});

test("concorrência simulada recusa conflitos globais e de slot após primeira gravação", async () => {
  const source = session();
  for (const variant of [{ ...source, sessionId: "outra" },
    { ...source, blocks: source.blocks.map(b => ({ ...b, blockId: "outro" })) }]) {
    const storage = new MemoryStorage();
    const locks = new QueuedLocks();
    const results = await Promise.all([coordinatedAppend(storage, [source], locks),
      coordinatedAppend(storage, [variant], locks)]);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].error, "invalid-input");
    assert.deepEqual(readActivities(storage).evidence, results[0].evidence);
    assert.equal(storage.writes, 1);
  }
});

test("nenhuma leitura ocorre enquanto aguarda aquisição; relê histórico atualizado", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const holder = locks.request(ACTIVITY_LOCK_NAME, { mode: "exclusive" }, () => gate);
  const pending = coordinatedAppend(storage, [session()], locks);
  await Promise.resolve();
  assert.equal(storage.reads.length, 0);
  const old = legacy(session("2026-11-03T12:00:00Z"));
  const record = { timeZone: old.timeZone, block: old.blocks[0] };
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [record] }));
  release();
  await holder;
  assert.equal((await pending).evidence.length, 2);
  assert.deepEqual(JSON.parse(storage.data.get(key)!).evidence[0], record);
});

test("falha de escrita libera fila para próxima operação", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  let attempts = 0;
  const adapter: ActivityStorage = {
    getItem: key => storage.getItem(key),
    setItem(key, value) {
      if (++attempts === 1) throw new Error("quota");
      storage.setItem(key, value);
    },
  };
  const first = coordinatedAppend(adapter, [session()], locks);
  const source = session("2026-11-05T12:00:00Z");
  const second = coordinatedAppend(adapter, [source], locks);
  assert.equal((await first).error, "write-failed");
  assert.equal((await second).ok, true);
  assert.equal(storage.writes, 1);
  assert.equal(readActivities(storage).evidence[0].sessionId, source.sessionId);
});

test("exceção inesperada libera coordenador e retorna lock-failed", async () => {
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  const malformed = { get blocks(): never { throw new Error("inesperado"); } };
  const first = coordinatedAppend(storage, [malformed] as unknown as FocusSession[], locks);
  const next = coordinatedAppend(storage, [session()], locks);
  assert.equal((await first).error, "lock-failed");
  assert.equal((await next).ok, true);
});

test("operações coordenadas preservam corrupção e versões desconhecidas", async () => {
  for (const raw of ["{", '{"version":9,"evidence":[]}']) {
    const storage = new MemoryStorage();
    storage.data.set(key, raw);
    const locks = new QueuedLocks();
    const results = await Promise.all([coordinatedAppend(storage, [session()], locks),
      coordinatedAppend(storage, [session()], locks)]);
    assert.ok(results.every(r => !r.ok));
    assert.equal(storage.data.get(key), raw);
    assert.equal(storage.writes, 0);
  }
});

test("API indisponível ou recusa de bloqueio não lê nem sobrescreve histórico", async () => {
  const storage = new MemoryStorage();
  storage.data.set(key, "histórico intocado");
  assert.equal((await coordinatedAppend(storage, [session()], null)).error, "lock-unavailable");
  const rejected: ActivityLockCoordinator = { request() { throw new Error("negado"); } };
  assert.equal((await coordinatedAppend(storage, [session()], rejected)).error, "lock-failed");
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.writes, 0);
  assert.equal(storage.data.get(key), "histórico intocado");
});

test("concorrência preserva legados, cópias históricas e campos desconhecidos", async () => {
  const storage = new MemoryStorage();
  const old = legacy(session("2026-11-03T12:00:00Z"));
  const record = { timeZone: old.timeZone, extra: { keep: true },
    block: { ...old.blocks[0], future: [1, 2] } };
  const records = [record, { ...record, extra: { keep: false } }];
  storage.data.set(key, JSON.stringify({ version: 1, future: { keep: true }, evidence: records }));
  const locks = new QueuedLocks();
  await Promise.all([coordinatedAppend(storage, [session()], locks),
    coordinatedAppend(storage, [session()], locks)]);
  const saved = JSON.parse(storage.data.get(key)!);
  assert.deepEqual(saved.future, { keep: true });
  assert.deepEqual(saved.evidence.slice(0, 2), records);
  assert.equal(saved.evidence.length, 4);
  assert.equal(readActivities(storage).evidence.length, 3);
});

test("resolve navigator.locks somente na chamada e solicita exclusividade", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const storage = new MemoryStorage();
  const locks = new QueuedLocks();
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    assert.equal((await coordinatedAppend(storage, [session()])).error, "lock-unavailable");
    assert.equal(storage.reads.length, 0);
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
    assert.equal((await coordinatedAppend(storage, [session()])).ok, true);
    assert.deepEqual(locks.requests, [ACTIVITY_LOCK_NAME]);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});
