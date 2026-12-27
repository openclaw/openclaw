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
])(
  "allows connect and read-only setup to finish at $elapsed ms",
  ({ connect, transport, statement, elapsed }) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "infra.postgres-connect": connect,
        "infra.bridge.transport": transport,
        "infra.postgres-statement": 75_000,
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
          statementTimeoutMs: statement,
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

it("allows a slow idle validation, reconnect and read-only setup before starting the statement watchdog", async () => {
  const transport = 2_147_000_000;
  const connect = 180_000;
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "infra.bridge.transport": transport }));
  await import("./bridge.worker.js");
  vi.useFakeTimers();
  const port = new EventEmitter();
  const send = vi.fn();
  Object.assign(port, { postMessage: send });
  const after = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  let recovering = false;
  const result = {
    rows: [],
    fields: [],
    rowCount: 0,
    command: "SELECT",
    oid: 0,
  } satisfies pg.QueryResult;
  const end = vi.spyOn(pg.Client.prototype, "end").mockResolvedValue(undefined);
  const asyncClient: {
    connect(): Promise<unknown>;
    query(query: string | pg.QueryConfig): Promise<pg.QueryResult>;
  } = pg.Client.prototype;
  vi.spyOn(asyncClient, "connect").mockImplementation(async () => {
    if (recovering) {
      await after(connect - 1);
    }
  });
  vi.spyOn(pg.Client.prototype, "getTransactionStatus").mockReturnValue("I");
  vi.spyOn(asyncClient, "query").mockImplementation(async (query: unknown) => {
    if (recovering && query && typeof query === "object" && "query_timeout" in query) {
      expect(query.query_timeout).toBe(transport);
      await after(transport - 1);
      if ("text" in query && query.text === "SELECT 1") {
        throw new Error("idle connection lost");
      }
    }
    if (query && typeof query === "object" && "text" in query && query.text === "SELECT 7") {
      await after(11_001);
    }
    return result;
  });
  const control = new Int32Array(new SharedArrayBuffer(8));
  worker.host!.emit("message", {
    connection: {
      port,
      signal: control.buffer,
      url: "postgres:///unused",
      schema: "test",
      connectTimeoutMs: connect,
      transportTimeoutMs: transport,
      lockTimeoutMs: 60_000,
      statementTimeoutMs: 1000,
      readOnly: true,
    },
  });
  port.emit("message", { operation: "connect", schema: "test", id: 1, deadlineMs: 120_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(send.mock.lastCall?.[0]).toHaveProperty("result");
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
