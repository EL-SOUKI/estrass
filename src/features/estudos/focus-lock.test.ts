import assert from "node:assert/strict";
import { test } from "node:test";
import type { FocusLockCoordinator } from "./focus-lock";

const modulePath = "./focus-lock.ts";
const { createFocusControl, FOCUS_LOCK_NAME }: typeof import("./focus-lock") = await import(modulePath);
const activityPath = "./activity-store.ts";
const { appendActivities, ACTIVITY_LOCK_NAME }: typeof import("./activity-store") = await import(activityPath);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Simulador em um processo, não uma verificação em múltiplas abas reais.
class Locks implements FocusLockCoordinator {
  held = new Set<string>();
  names: string[] = [];
  gate?: Promise<void>;
  entered = deferred();
  failAcquire = false;
  failRelease = false;
  async request<T>(name: string, options: { mode: "exclusive"; ifAvailable?: true },
    operation: (lock: { readonly name: string } | null) => T | Promise<T>): Promise<T> {
    assert.equal(options.mode, "exclusive");
    if (name === FOCUS_LOCK_NAME) assert.equal(options.ifAvailable, true);
    this.names.push(name);
    this.entered.resolve();
    if (this.failAcquire) throw new Error("aquisição recusada");
    await this.gate;
    if (this.held.has(name)) return await operation(null);
    this.held.add(name);
    try { return await operation({ name }); }
    finally {
      this.held.delete(name);
      if (this.failRelease) throw new Error("falha ao concluir request");
    }
  }
}

test("adquire controle exclusivo até liberação explícita", async () => {
  const locks = new Locks();
  const control = createFocusControl(locks);
  assert.deepEqual(await control.acquire(), { ok: true });
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  await Promise.resolve();
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  assert.deepEqual(await control.release(), { ok: true });
  assert.equal(locks.held.size, 0);
});

test("recusa concorrente sem aguardar fim do dono e permite tentar após liberação", async () => {
  const locks = new Locks();
  const first = createFocusControl(locks);
  const second = createFocusControl(locks);
  const results = await Promise.all([first.acquire(), second.acquire()]);
  assert.deepEqual(results, [{ ok: true }, { ok: false, error: "busy" }]);
  await first.release();
  assert.deepEqual(await second.acquire(), { ok: true });
  await second.release();
});

test("mesma instância não adquire controles duplicados pendentes ou ativos", async () => {
  const locks = new Locks();
  const gate = deferred();
  locks.gate = gate.promise;
  const control = createFocusControl(locks);
  const pending = control.acquire();
  assert.deepEqual(await control.acquire(), { ok: false, error: "acquisition-pending" });
  gate.resolve();
  assert.equal((await pending).ok, true);
  assert.deepEqual(await control.acquire(), { ok: false, error: "already-acquired" });
  assert.equal(locks.names.length, 1);
  await control.release();
});

test("liberações repetidas são seguras e não afetam outro dono", async () => {
  const locks = new Locks();
  const first = createFocusControl(locks);
  const second = createFocusControl(locks);
  await first.acquire();
  const release = first.release();
  assert.strictEqual(first.release(), release);
  await release;
  await second.acquire();
  assert.deepEqual(await first.release(), { ok: true });
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  await second.release();
});

test("falha de aquisição não deixa controle órfão e permite nova tentativa", async () => {
  const locks = new Locks();
  locks.failAcquire = true;
  const control = createFocusControl(locks);
  assert.deepEqual(await control.acquire(), { ok: false, error: "acquire-failed" });
  await control.release();
  assert.equal(locks.held.size, 0);
  locks.failAcquire = false;
  assert.equal((await control.acquire()).ok, true);
  await control.release();
});

test("exceção síncrona de aquisição é tratada", async () => {
  const control = createFocusControl({ request() { throw new Error("falha síncrona"); } });
  assert.deepEqual(await control.acquire(), { ok: false, error: "acquire-failed" });
  assert.deepEqual(await control.dispose(), { ok: true });
});

test("API ausente retorna falha sem autorizar sessão", async () => {
  const control = createFocusControl(null);
  assert.deepEqual(await control.acquire(), { ok: false, error: "lock-unavailable" });
  assert.deepEqual(await control.release(), { ok: true });
});

for (const action of ["release", "dispose"] as const) {
  test(`${action} durante aquisição pendente recusa início e limpa concessão tardia`, async () => {
    const locks = new Locks();
    const gate = deferred();
    locks.gate = gate.promise;
    const control = createFocusControl(locks);
    const pending = control.acquire();
    await locks.entered.promise;
    const cleanup = control[action]();
    assert.deepEqual(await pending, { ok: false, error: "cancelled" });
    gate.resolve();
    assert.deepEqual(await cleanup, { ok: true });
    assert.equal(locks.held.size, 0);
    if (action === "dispose") {
      assert.deepEqual(await control.acquire(), { ok: false, error: "disposed" });
    } else {
      assert.equal((await control.acquire()).ok, true);
      await control.release();
    }
    const next = createFocusControl(locks);
    assert.equal((await next.acquire()).ok, true);
    await next.dispose();
  });
}

test("descarte antes de request evita até a solicitação", async () => {
  const locks = new Locks();
  const control = createFocusControl(locks);
  const pending = control.acquire();
  const cleanup = control.dispose();
  assert.deepEqual(await pending, { ok: false, error: "cancelled" });
  await cleanup;
  assert.deepEqual(locks.names, []);
  assert.deepEqual(await control.acquire(), { ok: false, error: "disposed" });
});

test("falha ao concluir liberação é explícita e não deixa rejeição nem controle órfão", async () => {
  const locks = new Locks();
  const control = createFocusControl(locks);
  await control.acquire();
  locks.failRelease = true;
  assert.deepEqual(await control.release(), { ok: false, error: "release-failed" });
  assert.equal(locks.held.size, 0);
  locks.failRelease = false;
  const next = createFocusControl(locks);
  assert.equal((await next.acquire()).ok, true);
  await next.release();
});

test("persiste atividades enquanto controle da sessão continua adquirido", async () => {
  const locks = new Locks();
  const control = createFocusControl(locks);
  await control.acquire();
  const motorPath = "./focus-session.ts";
  const { createFocusSession, transitionFocusSession }: typeof import("./focus-session") = await import(motorPath);
  let now = Date.parse("2026-11-04T12:00:00Z");
  let session = createFocusSession(() => now);
  session = transitionFocusSession(session, { type: "start" }, () => now);
  for (let i = 0; i < 10; i++) {
    now += 30_000;
    session = transitionFocusSession(session, { type: "tick" }, () => now);
  }
  session = transitionFocusSession(session, { type: "confirm", blockId: 1 }, () => now);
  assert.equal(session.status, "paused");
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  let raw: string | null = null;
  const result = await appendActivities({ getItem: () => raw, setItem: (_key, value) => { raw = value; } }, [session], locks);
  assert.equal(result.ok, true);
  assert.equal(result.evidence.length, 1);
  assert.notEqual(FOCUS_LOCK_NAME as string, ACTIVITY_LOCK_NAME);
  assert.deepEqual(locks.names, [FOCUS_LOCK_NAME, ACTIVITY_LOCK_NAME]);
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  session = transitionFocusSession(session, { type: "resume" }, () => now);
  assert.equal(session.status, "active");
  assert.equal(locks.held.has(FOCUS_LOCK_NAME), true);
  await control.dispose();
});

test("importação no servidor não acessa navigator; resolução ocorre na aquisição", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true,
      get() { throw new Error("API de navegador acessada no servidor"); } });
    const freshPath = `${modulePath}?server-import`;
    const fresh: typeof import("./focus-lock") = await import(freshPath);
    const control = fresh.createFocusControl();
    assert.deepEqual(await control.acquire(), { ok: false, error: "acquire-failed" });
    await control.dispose();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    assert.deepEqual(await fresh.createFocusControl().acquire(), { ok: false, error: "lock-unavailable" });
    const locks = new Locks();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
    const browser = fresh.createFocusControl();
    assert.equal((await browser.acquire()).ok, true);
    await browser.release();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});
