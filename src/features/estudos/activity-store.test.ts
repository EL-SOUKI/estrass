import assert from "node:assert/strict";
import { test } from "node:test";
import type { FocusSession } from "./focus-session";
import type { ActivityStorage } from "./activity-store";

const storePath = "./activity-store.ts";
const motorPath = "./focus-session.ts";
const validatorPath = "./validate-study-day.ts";
const { ACTIVITY_STORAGE_KEY: key, appendActivities, readActivities, activitiesToFocusSessions }:
  typeof import("./activity-store") = await import(storePath);
const { createFocusSession, transitionFocusSession }:
  typeof import("./focus-session") = await import(motorPath);
const { validateStudyDay }: typeof import("./validate-study-day") = await import(validatorPath);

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

test("armazena envelope v1 e relê evidência confirmada real", () => {
  const storage = new MemoryStorage();
  assert.deepEqual(readActivities(storage), { ok: true, evidence: [], rejectedRecords: 0 });
  const result = appendActivities(storage, [session()]);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(storage.data.get(key)!).version, 1);
  assert.deepEqual(readActivities(storage), result);
});

test("não lê nem altera calendário legado", () => {
  const storage = new MemoryStorage();
  storage.data.set("juh:calendario:v1", "registro legado intocado");
  appendActivities(storage, [session()]);
  assert.equal(storage.data.get("juh:calendario:v1"), "registro legado intocado");
  assert.ok(storage.reads.every(readKey => readKey === key));
});

test("deduplica snapshots e IDs alterados entre sessões sem regravar", () => {
  const storage = new MemoryStorage();
  const source = session();
  appendActivities(storage, [source]);
  const copy = { ...source, blocks: source.blocks.map(block => ({ ...block, id: 99 })) };
  assert.equal(appendActivities(storage, [source, copy]).evidence.length, 1);
  assert.equal(storage.writes, 1);
});

test("preserva histórico quando outra aba adicionou evidências antes da gravação", () => {
  const storage = new MemoryStorage();
  appendActivities(storage, [session("2026-11-03T12:00:00Z")]);
  appendActivities(storage, [session()]);
  const result = appendActivities(storage, [session("2026-11-05T12:00:00Z")]);
  assert.deepEqual(result.evidence.map(record => record.block.date), ["2026-11-03", "2026-11-04", "2026-11-05"]);
});

test("pendências não são persistidas e confirmação expirada é recusada", () => {
  const storage = new MemoryStorage();
  const source = session();
  assert.equal(appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: null })) }]).ok, true);
  assert.equal(storage.writes, 0);
  const result = appendActivities(storage, [{ ...source, blocks: source.blocks.map(b => ({ ...b, confirmedAt: b.deadline + 1 })) }]);
  assert.equal(result.error, "invalid-input");
  assert.equal(storage.writes, 0);
});

test("JSON corrompido, envelope inválido e versão desconhecida bloqueiam escrita", () => {
  for (const raw of ["{", "null", "[]", "{}", '{"version":2,"evidence":[]}', '{"version":1,"evidence":{}}']) {
    const storage = new MemoryStorage();
    storage.data.set(key, raw);
    assert.equal(readActivities(storage).ok, false);
    assert.equal(appendActivities(storage, [session()]).ok, false);
    assert.equal(storage.data.get(key), raw);
    assert.equal(storage.writes, 0);
  }
});

test("recupera registros válidos de histórico misto e preserva conteúdo bruto", () => {
  const storage = new MemoryStorage();
  const evidence = appendActivities(storage, [session()]).evidence;
  const raw = JSON.stringify({ version: 1, evidence: [null, ...evidence, { block: {} }] });
  storage.data.set(key, raw);
  const result = readActivities(storage);
  assert.deepEqual(result.evidence, evidence);
  assert.equal(result.rejectedRecords, 2);
  assert.equal(result.error, "invalid-records");
  assert.equal(appendActivities(storage, [session("2026-11-05T12:00:00Z")]).ok, false);
  assert.equal(storage.data.get(key), raw);
});

test("valida campos, fuso, datas civis e prazo de cada registro carregado", () => {
  const storage = new MemoryStorage();
  const [record] = appendActivities(storage, [session()]).evidence;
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

test("falha de leitura nunca vira histórico vazio gravável", () => {
  const storage = new MemoryStorage();
  appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  storage.failRead = true;
  assert.equal(readActivities(storage).error, "read-failed");
  assert.equal(appendActivities(storage, [session()]).error, "read-failed");
  assert.equal(storage.data.get(key), raw);
  assert.equal(storage.writes, 1);
});

test("falha de gravação mantém histórico e retorna apenas evidências persistidas", () => {
  const storage = new MemoryStorage();
  const previous = appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  storage.failWrite = true;
  const result = appendActivities(storage, [session("2026-11-05T12:00:00Z")]);
  assert.equal(result.error, "write-failed");
  assert.deepEqual(result.evidence, previous.evidence);
  assert.equal(storage.data.get(key), raw);
});

test("detecta alteração por outra aba entre leituras e não sobrescreve", () => {
  const base = new MemoryStorage();
  appendActivities(base, [session()]);
  let reads = 0;
  const storage: ActivityStorage = {
    getItem(key) {
      if (++reads === 2) appendActivities(base, [session("2026-11-05T12:00:00Z")]);
      return base.getItem(key);
    },
    setItem: (key, value) => base.setItem(key, value),
  };
  const result = appendActivities(storage, [session("2026-11-06T12:00:00Z")]);
  assert.equal(result.error, "conflict");
  assert.equal(readActivities(base).evidence.length, 2);
  assert.equal(base.writes, 2);
});

test("falha na releitura também bloqueia gravação", () => {
  const storage = new MemoryStorage();
  let reads = 0;
  const adapter: ActivityStorage = {
    getItem(key) { if (++reads === 2) throw new Error("falha"); return storage.getItem(key); },
    setItem: (key, value) => storage.setItem(key, value),
  };
  assert.equal(appendActivities(adapter, [session()]).error, "read-failed");
  assert.equal(storage.writes, 0);
});

test("rejeita entrada malformada sem alterar histórico", () => {
  const storage = new MemoryStorage();
  appendActivities(storage, [session()]);
  const raw = storage.data.get(key);
  for (const input of [null, [null], [{}], [{ ...session(), blocks: [null] }]]) {
    assert.equal(appendActivities(storage, input as unknown as FocusSession[]).error, "invalid-input");
    assert.equal(storage.data.get(key), raw);
  }
});

test("projeção integra com validateStudyDay sem colidir IDs locais", () => {
  const storage = new MemoryStorage();
  appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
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

test("preserva IDs exatos em gravação, leitura, projeção e operações repetidas", () => {
  const storage = new MemoryStorage();
  const source = session();
  const before = JSON.stringify(source);
  source.blocks.forEach(Object.freeze);
  Object.freeze(source.blocks);
  Object.freeze(source);
  appendActivities(storage, [source]);
  appendActivities(storage, [session("2026-11-05T12:00:00Z")]);
  appendActivities(storage, [source]);
  const [record] = readActivities(storage).evidence;
  const [projected] = activitiesToFocusSessions([record]);
  assert.equal(record.sessionId, source.sessionId);
  assert.equal(record.block.blockId, source.blocks[0].blockId);
  assert.equal(projected.sessionId, source.sessionId);
  assert.deepEqual(projected.blocks, source.blocks);
  assert.equal(JSON.stringify(source), before);
  assert.equal(storage.writes, 2);
});

test("dois modernos distintos no mesmo instante sobrevivem e validam o dia", () => {
  const storage = new MemoryStorage();
  const sources = [session(), session()];
  assert.equal(appendActivities(storage, sources).evidence.length, 2);
  assert.equal(readActivities(storage).evidence.length, 2);
  assert.equal(count(storage), 2);
  appendActivities(storage, sources);
  assert.equal(storage.writes, 1);
});

test("legados mantêm deduplicação histórica e coexistem com modernos", () => {
  const storage = new MemoryStorage();
  const old = legacy(session());
  appendActivities(storage, [old, old]);
  assert.equal(count(storage), 1);
  const [record] = readActivities(storage).evidence;
  assert.equal("sessionId" in record, false);
  assert.equal("blockId" in record.block, false);
  appendActivities(storage, [session(), session("2026-11-04T13:00:00Z")]);
  assert.equal(readActivities(storage).evidence.length, 3);
  assert.equal(count(storage), 2);
});

test("IDs incompletos ou inválidos são rejeitados sem fallback legado", () => {
  const source = session();
  const invalid = [undefined, null, "", "a b", "a\n", "x".repeat(201), 42];
  for (const value of invalid) {
    for (const field of ["sessionId", "blockId"]) {
      const candidate = field === "sessionId" ? { ...source, sessionId: value }
        : { ...source, blocks: source.blocks.map(block => ({ ...block, blockId: value })) };
      const storage = new MemoryStorage();
      assert.equal(appendActivities(storage, [candidate] as unknown as FocusSession[]).error, "invalid-input");
      assert.equal(storage.writes, 0);
      const raw = JSON.stringify({ version: 1, evidence: [{ sessionId: candidate.sessionId,
        timeZone: candidate.timeZone, block: candidate.blocks[0] }] });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal(appendActivities(storage, [session()]).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("conflitos globais e de slot local bloqueiam append e histórico contraditório", () => {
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
      appendActivities(storage, [pair[0]]);
      const before = storage.data.get(key);
      assert.equal(appendActivities(storage, [pair[1]]).error, "invalid-input");
      assert.equal(storage.data.get(key), before);
      const records = pair.map(s => ({ sessionId: s.sessionId, timeZone: s.timeZone, block: s.blocks[0] }));
      const raw = JSON.stringify({ version: 1, evidence: records });
      storage.data.set(key, raw);
      assert.equal(readActivities(storage).error, "invalid-records");
      assert.equal(count(storage), 0);
      assert.equal(appendActivities(storage, [session()]).ok, false);
      assert.equal(storage.data.get(key), raw);
    }
  }
});

test("preserva campos desconhecidos do envelope, registros e blocos ao acrescentar", () => {
  const storage = new MemoryStorage();
  const [base] = appendActivities(storage, [session()]).evidence;
  const records = [1, 2].map(n => ({ ...base, extra: { n }, block: { ...base.block, future: [n] } }));
  storage.data.set(key, JSON.stringify({ version: 1, future: { keep: true }, evidence: records }));
  assert.equal(appendActivities(storage, [session("2026-11-05T12:00:00Z")]).ok, true);
  const saved = JSON.parse(storage.data.get(key)!);
  assert.deepEqual(saved.future, { keep: true });
  assert.deepEqual(saved.evidence.slice(0, 2), records);
  assert.equal(saved.evidence.length, 3);
});

test("aliases numéricos históricos também protegem slots locais em novos appends", () => {
  const storage = new MemoryStorage();
  const source = session();
  const [record] = appendActivities(storage, [source]).evidence;
  storage.data.set(key, JSON.stringify({ version: 1, evidence: [record,
    { ...record, block: { ...record.block, id: 99 } }] }));
  const before = storage.data.get(key);
  const variant = { ...source, blocks: source.blocks.map(b => ({ ...b, id: 99, blockId: "novo" })) };
  assert.equal(appendActivities(storage, [variant]).error, "invalid-input");
  assert.equal(storage.data.get(key), before);
});
