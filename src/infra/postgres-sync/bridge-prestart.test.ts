import { DatabaseSync } from "node:sqlite";
import {
  MessageChannel,
  MessagePort,
  receiveMessageOnPort,
  type Worker,
} from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { databaseEngineAdapters } from "../database-engine/adapters.js";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { createPostgresBridge, preparePostgresBridge } from "./bridge-prestart.js";
import { PostgresSyncConnection } from "./connection.js";
import { bindPostgresPool, postgresPoolWorkerFailure } from "./pool-state.js";
import { closePostgresPool } from "./pool.js";
import type { BridgeRequest, BridgeWorkerData } from "./protocol.js";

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
  const settings: Array<[number, number]> = [];
  // oxlint-disable-next-line typescript/unbound-method
  const post = MessagePort.prototype.postMessage;
  vi.spyOn(MessagePort.prototype, "postMessage").mockImplementation(function (
    this: MessagePort,
    ...args
  ) {
    const data = args[0] as { connection?: BridgeWorkerData };
    if (data.connection) {
      settings.push([data.connection.lockTimeoutMs, data.connection.statementTimeoutMs]);
      observed.connections.push(new Int32Array(data.connection.signal));
    }
    return Reflect.apply(post, this, args);
  });
  return settings;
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

it("matches prepared and admitted store timeouts and keeps explicit bridge values", async () => {
  const settings = observeConnections();
  const { url, schema, storeId } = params;
  using anchor = new DatabaseSync(":memory:");
  const admit = () =>
    withEngineStoreAdmission(() =>
      databaseEngineAdapters.postgres.openConnection({
        anchor,
        input: { connection: url, schemaPrefix: "fixture" },
        storeId,
        namespace: schema,
        schema: { id: "fixture", version: 1, sqlite: "" },
        openSqlite() {},
      }),
    );
  try {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "infra.postgres-lock": 321, "infra.postgres-statement": 120_000 }),
    );
    await using scope = preparePostgresBridge({ url, schema, storeId });
    scope.run(() => expect(admit).toThrow("Check database.postgres.connection"));
    expect(settings).toEqual([[321, 120_000]]);
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "infra.postgres-lock": 120_000, "infra.postgres-statement": 654 }),
    );
    expect(admit).toThrow("Check database.postgres.connection");
    open();
    expect(settings).toEqual([
      [321, 120_000],
      [120_000, 654],
      [60_000, 90_000],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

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

it("keeps ordinary timeouts out of maintenance entry and connection control", () => {
  using pool = bindPoolFixture([false], 0);
  using anchor = new DatabaseSync(":memory:");
  let setup: BridgeWorkerData | undefined;
  const requests: BridgeRequest[] = [];
  vi.spyOn(pool.services[0]!.port, "postMessage").mockImplementation(({ connection }) => {
    setup = connection;
  });
  vi.spyOn(Atomics, "wait").mockImplementation(() => {
    const data = setup!;
    const request = receiveMessageOnPort(data.port)!.message as BridgeRequest;
    requests.push(request);
    const sql = request.operation === "query" ? request.sql : "";
    data.port.postMessage(
      {
        id: request.id,
        result: {
          inTransaction: sql.startsWith("BEGIN") || sql.startsWith("SET LOCAL"),
          command: sql === "COMMIT" ? "COMMIT" : undefined,
          rows: [],
          fields: [],
          rowCount: 0,
        },
      },
      [],
    );
    Atomics.store(new Int32Array(data.signal), 0, request.id);
    return "ok";
  });
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({ "infra.postgres-lock": 5, "infra.postgres-statement": 10 }),
  );
  try {
    withEngineStoreAdmission(() => {
      const db = new PostgresSyncConnection(params.url, params.schema, anchor, params.storeId);
      try {
        db.runTransaction(() => undefined, { maintenance: true });
        db.exec("SELECT 1");
      } finally {
        db.close();
      }
    });
    expect(requests.map((request) => request.deadlineMs)).toEqual([
      120_000, 3_630_000, 3_630_000, 3_630_000, 30_010, 120_000,
    ]);
    expect(requests[1]).toMatchObject({
      sql: expect.stringContaining(
        "SET LOCAL statement_timeout = '90000ms'; SET LOCAL lock_timeout = '60000ms'; SELECT pg_advisory_xact_lock",
      ),
    });
    expect(requests[2]).toMatchObject({ sql: "SET LOCAL statement_timeout = '3600000ms'" });
  } finally {
    setup?.port.close();
    vi.unstubAllEnvs();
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
