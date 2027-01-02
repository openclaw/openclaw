import { once, type EventEmitter } from "node:events";
import { MessageChannel, workerData } from "node:worker_threads";
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { resolvePostgresBridgeParameters } from "./bridge-prestart.js";
import type { BridgeCommand, BridgeReply, BridgeWorkerData } from "./protocol.js";

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");
  return { ...actual, parentPort: null, workerData: { host: new EventEmitter(), peers: [] } };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each(["open", "idle reconnect"] as const)(
  "finishes slow read-only setup before enforcing the caller's 10 ms limit on %s",
  async (phase) => {
    await import("./bridge.worker.js");
    vi.useFakeTimers({ toFake: ["clearTimeout", "performance", "setTimeout"] });
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "infra.postgres-statement": phase === "open" ? 500 : 10 }),
    );

    const client: {
      connect(): Promise<unknown>;
      end(): Promise<void>;
      query(query: string | pg.QueryConfig<unknown[]>): Promise<pg.QueryResult>;
    } = pg.Client.prototype;
    let sessions = 0;
    let limitMs = 0;
    const connect = vi.spyOn(client, "connect").mockImplementation(async () => {
      sessions++;
      limitMs = 1_000;
    });
    const end = vi.spyOn(client, "end").mockResolvedValue(undefined);
    vi.spyOn(pg.Client.prototype, "getTransactionStatus").mockReturnValue("I");
    const slowSql = "SELECT pg_sleep(0.025)";
    const setupLimits: number[] = [];
    const callerLimits: number[] = [];
    const slowSession = phase === "open" ? 1 : 2;
    vi.spyOn(client, "query").mockImplementation(async (input) => {
      const text = typeof input === "string" ? input : input.text;
      if (typeof input !== "string" && text === "SELECT 1" && sessions < slowSession) {
        throw new Error("idle connection lost");
      }
      const setup = text.includes("default_transaction_read_only");
      if (setup) {
        expect(input).toMatchObject({
          text: "SET default_transaction_read_only = on",
          query_timeout: 10_000,
        });
        setupLimits.push(limitMs);
      } else if (text === slowSql) {
        callerLimits.push(limitMs);
      }
      if ((setup && sessions === slowSession) || text === slowSql) {
        await vi.advanceTimersByTimeAsync(Math.min(25, limitMs));
        if (limitMs < 25) {
          const error = new pg.DatabaseError(
            "canceling statement due to statement timeout",
            0,
            "error",
          );
          error.code = "57014";
          throw error;
        }
      }
      const setting = /set_config\('statement_timeout', \$(\d+)/u.exec(text);
      if (setting && typeof input !== "string") {
        limitMs = Number.parseInt(String(input.values?.[Number(setting[1]) - 1]), 10);
      }
      return { rows: [], fields: [], rowCount: 0, command: "SELECT", oid: 0 };
    });

    const { port1, port2 } = new MessageChannel();
    const closed = once(port2, "close");
    const { host }: { host: EventEmitter } = workerData;
    const schema = "fixture";
    const connection: BridgeWorkerData = {
      ...resolvePostgresBridgeParameters({
        url: "postgresql://example.test/fixture",
        storeId: schema,
        schema,
        readOnly: true,
        ...(phase === "open" ? { statementTimeoutMs: 10 } : {}),
      }),
      port: port2,
      signal: new SharedArrayBuffer(8),
      connectTimeoutMs: 60_000,
    };
    host.emit("message", { connection });
    let id = 0;
    async function request(command: BridgeCommand) {
      const reply = await new Promise<BridgeReply>((resolve) => {
        port1.once("message", resolve);
        port1.postMessage(
          { ...command, id: ++id, deadlineMs: command.operation === "query" ? 30_010 : 120_000 },
          [],
        );
      });
      if ("error" in reply) {
        throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
      }
      expect(reply).toHaveProperty("result");
    }
    try {
      await request({ operation: "connect", schema });
      const query = { operation: "query", schema, parameters: [], reconnectIfIdle: true } as const;
      await request({ ...query, sql: "SELECT 42", validateIfIdle: phase === "idle reconnect" });
      expect(setupLimits).toEqual(phase === "open" ? [1_000] : [1_000, 1_000]);
      expect(performance.now()).toBe(25);
      await expect(request({ ...query, sql: slowSql })).rejects.toMatchObject({ code: "57014" });
      expect(callerLimits).toEqual([10]);
      expect(performance.now()).toBe(35);
      await request({ operation: "close" });
      expect(sessions).toBe(slowSession);
      expect(new Set(end.mock.contexts)).toEqual(new Set(connect.mock.contexts));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      port1.close();
      port2.close();
      await closed;
    }
  },
);
