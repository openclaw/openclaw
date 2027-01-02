import { DatabaseSync } from "node:sqlite";
import { MessageChannel, MessagePort, type Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import {
  createPostgresBridge,
  preparePostgresBridge,
  postgresBridgeReuseKey,
} from "./bridge-prestart.js";
import { PostgresSyncConnection } from "./connection.js";
import { bindPostgresPool, postgresPoolWorkerFailure } from "./pool-state.js";
import { closePostgresPool } from "./pool.js";
import type { BridgeWorkerData } from "./protocol.js";

const observed = vi.hoisted(() => ({ workers: [] as Worker[], connections: [] as Int32Array[] }));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { observeWorkerConstructors } = await import("../../../test/helpers/worker-observer.js");
  return observeWorkerConstructors(actual, observed.workers);
});

const params = {
  url: "postgresql://[invalid",
  schema: "unused",
  storeId: "unused",
  lockTimeoutMs: 60_000,
  statementTimeoutMs: 90_000,
};
const prepared: ReturnType<typeof preparePostgresBridge>[] = [];
afterEach(async () => {
  await Promise.all(prepared.splice(0).map((scope) => scope[Symbol.asyncDispose]()));
  await closePostgresPool();
  observed.workers.length = 0;
  observed.connections.length = 0;
  vi.restoreAllMocks();
});

function observeConnections() {
  // oxlint-disable-next-line typescript/unbound-method
  const post = MessagePort.prototype.postMessage;
  vi.spyOn(MessagePort.prototype, "postMessage").mockImplementation(function (
    this: MessagePort,
    ...args
  ) {
    const data = args[0] as { connection?: BridgeWorkerData };
    if (data.connection) {
      observed.connections.push(new Int32Array(data.connection.signal));
    }
    return Reflect.apply(post, this, args);
  });
}

function prepare(overrides: Partial<typeof params> = {}, signal?: AbortSignal) {
  if (observed.connections.length === 0) {
    observeConnections();
  }
  const scope = preparePostgresBridge({ ...params, ...overrides }, signal);
  prepared.push(scope);
  return scope;
}

function open(overrides: Partial<typeof params> = {}) {
  const actual = { ...params, ...overrides };
  const anchor = new DatabaseSync(":memory:");
  try {
    expect(() =>
      withEngineStoreAdmission(
        () => new PostgresSyncConnection(actual.url, actual.schema, anchor, actual.storeId, actual),
      ),
    ).toThrow("Check database.postgres.connection, network, and credentials");
  } finally {
    anchor.close();
  }
}

it("prepares a logical bridge once and connects only when its factory opens", async () => {
  const scope = prepare();
  expect(observed.workers).toHaveLength(4);
  const control = observed.connections[0]!;
  expect(Atomics.load(control, 0)).toBe(0);
  await scope.run(async () => {
    await Promise.resolve();
    const nested = prepare();
    nested.run(() => open());
  });
  expect(observed.connections).toHaveLength(1);
  expect(Atomics.load(control, 0)).toBe(1);
});

it.each(["url", "schema", "storeId", "lockTimeoutMs", "statementTimeoutMs"] as const)(
  "keeps a prepared connection exclusive to its %s",
  (field) => {
    const scope = prepare();
    const value = params[field];
    scope.run(() => open({ [field]: typeof value === "number" ? value + 1 : `${value}-other` }));
    expect(observed.connections).toHaveLength(2);
    expect(Atomics.load(observed.connections[0]!, 0)).toBe(0);
    expect(Atomics.load(observed.connections[1]!, 0)).toBe(1);
    expect(observed.workers).toHaveLength(4);
  },
);

it.each(["dispose", "abort"] as const)(
  "releases an unused logical bridge after %s",
  async (mode) => {
    const controller = new AbortController();
    const scope = prepare({}, controller.signal);
    if (mode === "abort") {
      controller.abort();
    } else {
      await scope[Symbol.asyncDispose]();
    }
    await scope[Symbol.asyncDispose]();
    open();
    expect(observed.connections).toHaveLength(2);
    expect(Atomics.load(observed.connections[0]!, 0)).toBe(0);
    expect(Atomics.load(observed.connections[1]!, 0)).toBe(1);
    expect(observed.workers).toHaveLength(4);
  },
);

function bindPoolFixture(failed: boolean[], start: number, nextStep?: string) {
  const channels = failed.map(() => new MessageChannel());
  const services = channels.map(({ port1 }, index) => {
    const signal = new SharedArrayBuffer(8);
    if (failed[index]) {
      Atomics.store(new Int32Array(signal), 1, 1);
    }
    return { port: port1, signal };
  });
  const allocation = new Uint32Array(new SharedArrayBuffer(4));
  Atomics.store(allocation, 0, start);
  bindPostgresPool({ services, allocation: allocation.buffer, nextStep });
  return {
    services,
    [Symbol.dispose]() {
      for (const { port1, port2 } of channels) {
        port1.close();
        port2.close();
      }
    },
  };
}

it("isolates endpoint roles and reader budgets on the same URL and forwards the reader deadline", () => {
  const readOnly = { ...params, readOnly: true };
  const bounded = { ...readOnly, readerTimeoutMs: 350 };
  const roles = [
    params,
    { ...params, requireWritable: true },
    readOnly,
    bounded,
    { ...bounded, readerTimeoutMs: 700 },
  ];
  expect(new Set(roles.map(postgresBridgeReuseKey)).size).toBe(5);
  using pool = bindPoolFixture([false], 0);
  const post = vi.spyOn(pool.services[0]!.port, "postMessage");
  const bridge = createPostgresBridge(bounded);
  try {
    expect(post.mock.calls[0]?.[0]).toMatchObject({
      connection: { readOnly: true, readerTimeoutMs: 350, connectTimeoutMs: 350 },
    });
  } finally {
    bridge.port.close();
  }
});

it("wraps past failed I/O services and opens one fresh bridge on the healthy service", () => {
  using pool = bindPoolFixture([true, false, true, true], 3);
  const posts = pool.services.map(({ port }) => vi.spyOn(port, "postMessage"));
  const bridge = createPostgresBridge(params);
  try {
    expect(posts.map((post) => post.mock.calls.length)).toEqual([0, 1, 0, 0]);
    expect(bridge.service.buffer).toBe(pool.services[1]?.signal);
    expect(bridge.requestId).toBe(0);
    expect(Atomics.load(bridge.control, 0)).toBe(0);
    expect(postgresPoolWorkerFailure()).toBeUndefined();
  } finally {
    bridge.port.close();
  }
});

it.each([undefined, "openclaw update repair"])(
  "fails before dispatch when all I/O services are flagged (recovery hint: %s)",
  (nextStep) => {
    using pool = bindPoolFixture([true, true, true, true], 2, nextStep);
    const posts = pool.services.map(({ port }) => vi.spyOn(port, "postMessage"));
    const message = nextStep
      ? "PostgreSQL I/O service is unavailable. Run openclaw update repair."
      : "PostgreSQL I/O service is unavailable.";
    expect(() => createPostgresBridge(params)).toThrow(message);
    expect(posts.map((post) => post.mock.calls.length)).toEqual([0, 0, 0, 0]);
    if (nextStep) {
      expect(postgresPoolWorkerFailure()).toBeUndefined();
    } else {
      expect(postgresPoolWorkerFailure()?.message).toBe(message);
    }
  },
);
