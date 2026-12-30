import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../database-engine/admission-scope.js";
import { PostgresSyncConnection } from "./connection.js";
import * as pool from "./pool.js";
import type { BridgeRequest, BridgeWorkerData } from "./protocol.js";

const worker = vi.hoisted(() => ({ host: undefined as EventEmitter | undefined }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  worker.host = new (await import("node:events")).EventEmitter();
  return { ...actual, workerData: { host: worker.host, peers: [] } };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each([
  { connect: 180_000, transport: 10_000, statement: 90_000, elapsed: 189_999 },
  { connect: 60_000, transport: 10_000, statement: 1000, elapsed: 69_999 },
  { connect: 180_000, transport: 150_000, statement: 1000, elapsed: 479_999 },
  { connect: 60_000, transport: 10_000, statement: 120_000, elapsed: 50_000, configured: true },
])(
  "allows connect and read-only setup to finish at $elapsed ms",
  ({ connect, transport, statement, elapsed, configured }) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "infra.postgres-connect": connect,
        "infra.bridge.transport": transport,
        "infra.postgres-statement": configured ? statement : 75_000,
      }),
    );
    const service = new MessageChannel();
    vi.spyOn(pool, "selectPostgresPoolService").mockReturnValue({
      port: service.port1,
      signal: new SharedArrayBuffer(8),
    });
    let setup: BridgeWorkerData | undefined;
    vi.spyOn(service.port1, "postMessage").mockImplementation(({ connection }) => {
      setup = connection;
    });
    let now = 0;
    let pending: BridgeRequest | undefined;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(Atomics, "wait").mockImplementation(() => {
      const data = setup!;
      const request = receiveMessageOnPort(data.port)?.message as BridgeRequest | undefined;
      if (request) {
        pending = request;
        if (request.operation === "connect") {
          now += elapsed;
          return "timed-out";
        }
        if (request.operation === "query") {
          expect(request.reconnectIfIdle).toBe(true);
          expect(request.deadlineMs).toBe(statement + 30_000);
          expect(request.workerCutoffAtMs).toBe(now + connect + 3 * transport + statement + 20_000);
          now += connect + 3 * transport + statement + 39_999;
          return "timed-out";
        }
      }
      data.port.postMessage(
        {
          id: pending!.id,
          result: { inTransaction: false, rows: [], rowCount: 0, fields: [] },
        },
        [],
      );
      Atomics.store(new Int32Array(data.signal), 0, pending!.id);
      return "ok";
    });
    const anchor = new DatabaseSync(":memory:");
    try {
      withEngineStoreAdmission(() => {
        const db = new PostgresSyncConnection("postgres:///unused", "test", anchor, "test", {
          ...(configured ? {} : { statementTimeoutMs: statement }),
          readOnly: true,
        });
        db.exec("SELECT 7");
        db.close();
      });
      expect(setup).toMatchObject({ connectTimeoutMs: connect, statementTimeoutMs: statement });
    } finally {
      setup?.port.close();
      anchor.close();
      service.port1.close();
      service.port2.close();
    }
  },
);

const result = {
  rows: [],
  fields: [],
  rowCount: 0,
  command: "SELECT",
  oid: 0,
} satisfies pg.QueryResult;

const after = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

async function workerFixture(
  transportTimeoutMs: number,
  connectTimeoutMs = 60_000,
  statementTimeoutMs = 1000,
) {
  await import("./bridge.worker.js");
  vi.useFakeTimers();
  const port = new EventEmitter();
  const send = vi.fn();
  Object.assign(port, { postMessage: send });
  const asyncClient: {
    connect(): Promise<unknown>;
    end(): Promise<void>;
    query(query: string | pg.QueryConfig): Promise<pg.QueryResult>;
  } = pg.Client.prototype;
  const end = vi.spyOn(asyncClient, "end").mockResolvedValue(undefined);
  const connect = vi.spyOn(asyncClient, "connect").mockResolvedValue(undefined);
  const query = vi.spyOn(asyncClient, "query").mockResolvedValue(result);
  vi.spyOn(pg.Client.prototype, "getTransactionStatus").mockReturnValue("I");
  const control = new Int32Array(new SharedArrayBuffer(8));
  worker.host!.emit("message", {
    connection: {
      port,
      signal: control.buffer,
      url: "postgresql://example.test/test",
      schema: "test",
      connectTimeoutMs,
      transportTimeoutMs,
      lockTimeoutMs: 60_000,
      statementTimeoutMs,
      readOnly: true,
    },
  });
  async function open() {
    port.emit("message", { operation: "connect", schema: "test", id: 1, deadlineMs: 120_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.lastCall?.[0]).toHaveProperty("result");
  }
  return { port, send, end, connect, query, control, open };
}

it("allows a slow idle validation, reconnect and read-only setup before starting the statement watchdog", async () => {
  const transport = 2_147_000_000;
  const connect = 180_000;
  const {
    port,
    send,
    end,
    open,
    connect: connectClient,
    query,
  } = await workerFixture(transport, connect);
  let recovering = false;
  connectClient.mockImplementation(async () => {
    if (recovering) {
      await after(connect - 1);
    }
  });
  query.mockImplementation(async (input) => {
    if (recovering && typeof input === "object" && "query_timeout" in input) {
      expect(input.query_timeout).toBe(transport);
      await after(transport - 1);
      if (input.text === "SELECT 1") {
        throw new Error("idle connection lost");
      }
    }
    if (typeof input === "object" && input.text === "SELECT 7") {
      await after(11_001);
    }
    return result;
  });
  await open();
  recovering = true;
  port.emit("message", {
    operation: "query",
    schema: "test",
    parameters: [],
    sql: "SELECT 7",
    reconnectIfIdle: true,
    validateIfIdle: true,
    id: 2,
    deadlineMs: 31_000,
  });
  await vi.advanceTimersByTimeAsync(transport - 2);
  expect(end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2 * transport + connect - 2 + 10_999);
  expect(end).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(end).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.lastCall?.[0]).toMatchObject({ id: 2, result: { command: "SELECT" } });
  expect(vi.getTimerCount()).toBe(0);

  const started = performance.now();
  port.emit("message", {
    operation: "query",
    schema: "test",
    parameters: [],
    sql: "SELECT 7",
    reconnectIfIdle: true,
    id: 3,
    deadlineMs: 31_000,
    workerCutoffAtMs: started + 6_000,
  });
  await vi.advanceTimersByTimeAsync(5_999);
  expect(end).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(end).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(send.mock.lastCall?.[0]).toMatchObject({ id: 3, result: { command: "SELECT" } });
  expect(vi.getTimerCount()).toBe(0);
});

async function busyWorker(
  transport: number,
  probe: () => Promise<boolean>,
  validate?: () => Promise<void>,
) {
  const { port, send, end, connect, query, control, open } = await workerFixture(transport);
  let statement = Promise.withResolvers<void>();
  query.mockImplementation(async (input) => {
    if (typeof input === "string" && input.includes("FROM pg_stat_activity")) {
      return { ...result, rows: [{ working: await probe() }] };
    }
    if (typeof input === "object") {
      if (input.text.includes("pg_backend_pid()")) {
        return { ...result, rows: [{ backend_pid: 73 }] };
      }
      if (input.text === "SELECT 1") {
        await validate?.();
      }
      if (input.text === "SELECT 7") {
        await statement.promise;
      }
    }
    return result;
  });
  await open();
  function start(id: number, cutoffMs: number) {
    statement = Promise.withResolvers<void>();
    port.emit("message", {
      operation: "query",
      schema: "test",
      parameters: [],
      sql: "SELECT 7",
      id,
      deadlineMs: 31_000,
      workerCutoffAtMs: performance.now() + cutoffMs,
      busyServerGraceMs: 35_000,
      ...(validate ? { reconnectIfIdle: true, validateIfIdle: true } : {}),
    } satisfies BridgeRequest);
    return statement.resolve;
  }
  return { start, send, end, connect, primary: connect.mock.contexts[0], control };
}

it("grants only confirmed busy time from the capped cutoff, without exceeding the request's grace", async () => {
  const probe = vi.fn().mockResolvedValue(true);
  const { start, end, primary, control } = await busyWorker(120_000, probe, () => after(500));
  const finish = start(2, 1000);
  await vi.advanceTimersByTimeAsync(999);
  expect(probe).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(Atomics.load(control, 1)).toBe(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(Atomics.load(control, 1)).toBe(35_000);
  await vi.advanceTimersByTimeAsync(4999);
  expect(end.mock.contexts).not.toContain(primary);
  await vi.advanceTimersByTimeAsync(1);
  expect(end.mock.contexts).toContain(primary);
  expect(probe).toHaveBeenCalledTimes(2);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["late reply", "watchdog disconnect"])(
  "does not reconnect or start a statement after idle setup expires (%s)",
  async (outcome) => {
    const probe = vi.fn().mockResolvedValue(true);
    const pending = Promise.withResolvers<void>();
    const { start, send, end, connect, primary, control } = await busyWorker(
      120_000,
      probe,
      () => pending.promise,
    );
    if (outcome === "watchdog disconnect") {
      end.mockImplementationOnce(async () => pending.reject(new Error("connection ended")));
    }
    start(2, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(end.mock.contexts).toContain(primary);
    await vi.advanceTimersByTimeAsync(1);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(send.mock.lastCall?.[0]).toMatchObject({
      id: 2,
      error: { message: "PostgreSQL connection setup timed out" },
    });
    expect(probe).not.toHaveBeenCalled();
    expect(Atomics.load(control, 1)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  { statement: 90_000, endsAt100s: 2 },
  { statement: 120_000, endsAt100s: 1 },
])(
  "runs a 100s statement after a 50s idle reconnect (statement timeout: $statement ms)",
  async ({ statement, endsAt100s }) => {
    const { port, send, end, connect, query, open } = await workerFixture(
      10_000,
      60_000,
      statement,
    );
    await open();
    connect.mockImplementationOnce(() => after(50_000));
    query.mockImplementation(async (input) => {
      if (typeof input === "object" && input.text === "SELECT 1") {
        throw new Error("idle connection lost");
      }
      if (typeof input === "object" && input.text === "SELECT 7") {
        await after(100_000);
      }
      return result;
    });
    port.emit("message", {
      operation: "query",
      schema: "test",
      parameters: [],
      sql: "SELECT 7",
      reconnectIfIdle: true,
      validateIfIdle: true,
      id: 2,
      deadlineMs: statement + 30_000,
    } satisfies BridgeRequest);
    await vi.advanceTimersByTimeAsync(99_999);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledTimes(endsAt100s);
    await vi.advanceTimersByTimeAsync(49_999);
    expect(send).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(endsAt100s);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.lastCall?.[0]).toMatchObject({ id: 2, result: { command: "SELECT" } });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([false, true])(
  "ignores a late busy=%s probe after the caller starts its next request",
  async (working) => {
    const pending = Promise.withResolvers<boolean>();
    const probe = vi.fn(() => pending.promise);
    const { start, send, end, primary, control } = await busyWorker(10_000, probe);
    const finish = start(2, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(probe).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.lastCall?.[0]).toHaveProperty("id", 2);
    const finishNext = start(3, 5000);
    pending.resolve(working);
    await vi.advanceTimersByTimeAsync(0);
    expect(end.mock.contexts).not.toContain(primary);
    expect(Atomics.load(control, 1)).toBe(0);
    finishNext();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.lastCall?.[0]).toHaveProperty("id", 3);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  { transport: 250, bound: 250 },
  { transport: 120_000, bound: 10_000 },
])(
  "bounds an unanswered busy probe to $bound ms with transport $transport",
  async ({ transport, bound }) => {
    const pending = Promise.withResolvers<boolean>();
    const probe = vi.fn(() => pending.promise);
    const { start, end, primary, control } = await busyWorker(transport, probe);
    const finish = start(2, 1000);
    await vi.advanceTimersByTimeAsync(1000 + bound - 1);
    expect(probe).toHaveBeenCalledOnce();
    expect(end.mock.contexts).not.toContain(primary);
    await vi.advanceTimersByTimeAsync(1);
    expect(end.mock.contexts).toContain(primary);
    expect(Atomics.load(control, 1)).toBe(0);
    pending.resolve(true);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);
