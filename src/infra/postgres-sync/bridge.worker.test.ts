import { EventEmitter } from "node:events";
import pg, { type ClientConfig, type QueryConfig } from "pg";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { BridgeCommand, BridgeReply, BridgeWorkerData } from "./protocol.js";

const host = new EventEmitter();
const schema = "test_state_0000000000000000";
const url = "postgresql://db.example.test/reports?application_name=west";
const clients: Backend[] = [];
let nextBackend = { readOnly: false, recovery: false, appliesSettings: true, stallSetup: false };

class Backend extends EventEmitter {
  connectionParameters = { application_name: "west" };
  connection = {
    parsedStatements: {},
    stream: { destroy: vi.fn((error?: Error) => this.emit("disconnect", error)) },
  };
  connect = vi.fn(async () => {});
  end = vi.fn(async () => {});
  transaction = false;
  getTransactionStatus = () => (this.transaction ? "T" : "I");
  state = { ...nextBackend };
  queries: string[] = [];
  settings?: QueryConfig;
  constructor(readonly config: ClientConfig) {
    super();
    clients.push(this);
  }
  async query(input: string | QueryConfig) {
    const sql = typeof input === "string" ? input : input.text;
    this.queries.push(sql);
    if (sql.startsWith("BEGIN")) {
      this.transaction = true;
    } else if (sql === "ROLLBACK") {
      this.transaction = false;
    }
    if (sql === "INSERT INTO events DEFAULT VALUES") {
      const error = new pg.DatabaseError("read-only transaction", 0, "error");
      error.code = "25006";
      throw error;
    }
    if (
      sql === "SELECT blocked" ||
      (this.state.stallSetup && sql.includes("set_config('search_path'"))
    ) {
      return new Promise<never>((_, reject) => {
        this.once("disconnect", reject);
      });
    }
    if (sql.includes("set_config('search_path'") && typeof input !== "string") {
      this.settings = input;
    }
    if (sql === "SET default_transaction_read_only = on" && this.state.appliesSettings) {
      this.state.readOnly = true;
    }
    return {
      rows: [
        {
          backend_pid: 17,
          ...(sql.includes("pg_control_checkpoint")
            ? {
                database: "reports",
                cluster: "cluster",
                timeline: 2,
                position: "80",
                store_id: "events",
              }
            : {}),
          generated_name: null,
          ...(sql.includes("transaction_read_only")
            ? { transaction_read_only: this.state.readOnly ? "on" : "off" }
            : {}),
          ...(sql.includes("pg_is_in_recovery()") ? { in_recovery: this.state.recovery } : {}),
        },
      ],
      command: "SELECT",
      fields: [],
      rowCount: 1,
    };
  }
}

vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  parentPort: null,
  workerData: {
    get host() {
      return host;
    },
    peers: [],
  },
}));
vi.mock("pg", async (importOriginal) => {
  const original = await importOriginal<typeof import("pg")>();
  return {
    ...original,
    default: {
      ...original.default,
      get Client() {
        return Backend;
      },
    },
  };
});

beforeAll(async () => {
  await import("./bridge.worker.js");
});
afterEach(() => {
  vi.useRealTimers();
  clients.length = 0;
  nextBackend = { readOnly: false, recovery: false, appliesSettings: true, stallSetup: false };
});

function bridge(
  options: Pick<BridgeWorkerData, "readOnly" | "requireWritable" | "readerTimeoutMs"> = {},
) {
  const port = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    postMessage: (result: BridgeReply): void => {
      port.emit("reply", result);
    },
  });
  host.emit("message", {
    connection: {
      port,
      signal: new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT),
      url,
      schema,
      connectTimeoutMs: 60_000,
      statementTimeoutMs: 90_000,
      lockTimeoutMs: 60_000,
      ...options,
    },
  });
  let id = 0;
  function request(
    command: BridgeCommand & Pick<import("./protocol.js").BridgeRequest, "writer">,
    deadlineMs = 120_000,
  ) {
    return new Promise<BridgeReply>((resolve) => {
      port.once("reply", resolve);
      port.emit("message", { ...command, id: ++id, deadlineMs });
    });
  }
  return {
    port,
    request,
    connect: () => request({ operation: "connect", schema }),
    query: (sql: string, reconnectIfIdle?: boolean) =>
      request({ operation: "query", schema, sql, parameters: [], reconnectIfIdle }),
  };
}

const readOnlyWriter = {
  error: {
    code: "25006",
    message:
      "PostgreSQL writer endpoint is read-only (25006). Check the failover state of database.postgres.connection.",
  },
};

it.each(["readOnly", "recovery"] as const)(
  "refuses to open a split writer on a %s backend",
  async (property) => {
    nextBackend[property] = true;
    const writer = bridge({ requireWritable: true });
    await expect(writer.connect()).resolves.toMatchObject(readOnlyWriter);
    expect(writer.port.close).toHaveBeenCalled();
  },
);

it("rejects a read-only replacement discovered during idle reconnect before submitting SQL", async () => {
  const writer = bridge({ requireWritable: true });
  await expect(writer.connect()).resolves.toHaveProperty("result");
  clients[0]!.emit("error", new Error("connection lost while idle"));
  nextBackend.readOnly = true;
  const sql = "INSERT INTO events DEFAULT VALUES";
  await expect(writer.query(sql, true)).resolves.toMatchObject(readOnlyWriter);
  expect(clients).toHaveLength(2);
  expect(clients.flatMap((client) => client.queries)).not.toContain(sql);
});

it.each([
  ["reports", 2, true],
  ["reports", 1, false],
  ["other", 2, false],
] as const)(
  "checks replacement database %s and original timeline %i before resuming writes",
  async (database, timeline, allowed) => {
    const writer = bridge({ requireWritable: true });
    await writer.connect();
    clients[0]!.emit("error", new Error("lost while idle"));
    const sql = "INSERT INTO events VALUES (2)";
    const result = await writer.request({
      operation: "query",
      schema,
      sql,
      parameters: [],
      reconnectIfIdle: true,
      writer: {
        database,
        cluster: "cluster",
        timeline,
        position: "79",
        storeId: "events",
        aurora: false,
      },
    });
    if (allowed) {
      expect(result).toMatchObject({ replacement: { timeline: 2, position: "80" } });
      expect(clients[1]!.queries.at(-1)).toBe(sql);
    } else {
      expect(result).toHaveProperty("error");
      expect(clients[1]!.queries).not.toContain(sql);
    }
  },
);

it.each([false, true])(
  "reports 25006 without replay and preserves an active transaction for rollback (in transaction: %s)",
  async (transaction) => {
    const writer = bridge({ requireWritable: true });
    await expect(writer.connect()).resolves.toHaveProperty("result");
    if (transaction) {
      await expect(writer.query("BEGIN")).resolves.toMatchObject({
        result: { inTransaction: true },
      });
      await writer.query("INSERT INTO events VALUES (1)");
    }
    const sql = "INSERT INTO events DEFAULT VALUES";
    await expect(writer.query(sql)).resolves.toMatchObject(readOnlyWriter);
    if (transaction) {
      expect(writer.port.close).not.toHaveBeenCalled();
      await expect(writer.query("ROLLBACK")).resolves.toMatchObject({
        result: { inTransaction: false },
      });
      expect(clients[0]!.queries.at(-1)).toBe("ROLLBACK");
    }
    expect(clients).toHaveLength(1);
    expect(clients[0]!.queries.filter((statement) => statement === sql)).toEqual([sql]);
    await expect(bridge({ requireWritable: true }).connect()).resolves.toHaveProperty("result");
    expect(clients).toHaveLength(2);
    expect(clients[1]!.config.connectionString).toBe(url);
    expect(clients[1]!.queries.join(" ")).not.toMatch(/BEGIN|INSERT/);
  },
);

it("checks effective reader protection instead of trusting SET success", async () => {
  nextBackend.appliesSettings = false;
  const reader = bridge({ readOnly: true, readerTimeoutMs: 30 });
  await expect(reader.connect()).resolves.toMatchObject({
    error: { message: expect.stringMatching(/read.only/i) },
  });
  expect(reader.port.close).toHaveBeenCalled();
});

it("uses the full remaining reader deadline for a writable receipt probe", async () => {
  vi.useFakeTimers();
  const probe = bridge({ requireWritable: true, readerTimeoutMs: 1500 });
  await expect(probe.connect()).resolves.toHaveProperty("result");
  const backend = clients[0]!;
  expect(backend.state.readOnly).toBe(false);
  const pending = probe.request(
    { operation: "query", schema, sql: "SELECT blocked", parameters: [] },
    1350,
  );
  await vi.advanceTimersByTimeAsync(1349);
  expect(backend.end).not.toHaveBeenCalled();
  expect(backend.connection.stream.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toMatchObject({ error: { code: "ETIMEDOUT" } });
  expect(backend.connection.stream.destroy).toHaveBeenCalled();
});

it.each(["setup", "query"] as const)(
  "cuts off stalled reader %s without retiring its writer peer",
  async (stage) => {
    vi.useFakeTimers();
    const writer = bridge();
    await expect(writer.connect()).resolves.toHaveProperty("result");
    const readerTimeoutMs = 235;
    const reader = bridge({ readOnly: true, readerTimeoutMs });
    nextBackend.stallSetup = stage === "setup";
    const connected = reader.connect();
    const replica = clients[1]!;
    expect(replica.config.connectionTimeoutMillis).toBe(readerTimeoutMs);
    expect(replica.config.query_timeout).toBe(readerTimeoutMs);
    let pending = connected;
    if (stage === "query") {
      await expect(connected).resolves.toHaveProperty("result");
      expect(replica.settings?.values).toContain(`west:state:reader:${process.pid}`);
      pending = reader.query("SELECT blocked");
    }
    await vi.advanceTimersByTimeAsync(readerTimeoutMs);
    await expect(pending).resolves.toMatchObject({ error: { code: "ETIMEDOUT" } });
    expect(replica.connection.stream.destroy).toHaveBeenCalled();
    expect(reader.port.close).toHaveBeenCalled();
    await expect(writer.query("SELECT 1")).resolves.toHaveProperty("result");
    expect(clients[0]!.connection.stream.destroy).not.toHaveBeenCalled();
    expect(clients[0]!.queries.join(" ")).not.toMatch(/pg_is_in_recovery|transaction_read_only/);
  },
);
