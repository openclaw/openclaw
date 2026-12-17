import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayBenchResponseError } from "../../scripts/lib/gateway-bench-probes.ts";
import { runGatewayStopBenchmark } from "../../scripts/lib/gateway-bench-stop.ts";

const io = vi.hoisted(() => ({
  query: vi.fn<(text: string) => Promise<{ rows: object[] }>>(),
  provider: undefined as undefined | ((req: object, res: object) => void),
  fixture: vi.fn(),
}));

vi.mock("pg", () => ({
  Client: class extends EventEmitter {
    async connect() {}
    async end() {}
    query({ text }: { text: string }) {
      return io.query(text);
    }
  },
}));
vi.mock("node:http", async (original) => ({
  ...(await original<typeof import("node:http")>()),
  createServer: (handle: typeof io.provider) => {
    io.provider = handle;
    return {
      once() {},
      listen(_port: number, _host: string, done: () => void) {
        done();
      },
      address: () => ({ port: 1 }),
      closeAllConnections() {},
      close(done: () => void) {
        done();
      },
    };
  },
}));
vi.mock("../../src/infra/runtime-worker-url.js", () => ({
  resolveRuntimeWorkerUrl: () => new URL("../fixtures/bench-stop-profiling.mjs", import.meta.url),
}));
vi.mock("../../src/gateway/test-openai-responses-model.js", () => ({
  buildMockOpenAiResponsesProvider: () => ({
    modelRef: "test/model",
    providerId: "test",
    config: {},
  }),
}));
vi.mock("../helpers/openclaw-test-instance.js", () => ({
  createOpenClawTestInstance: () => io.fixture(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  io.query.mockReset();
});
type Fault =
  | "stale-waiter"
  | "wrong-event"
  | "stats-reset"
  | "drain-error"
  | "admission-refusal"
  | "lost-after-issue"
  | "foreign-provider"
  | "historical-marker"
  | "assistant-continuation"
  | "preclosed-provider";
async function runFault(fault: Fault) {
  const dir = await mkdtemp("/tmp/session-stop-");
  const nonce = "a".repeat(32);
  const streamStarted = Promise.withResolvers<void>();
  const response = Object.assign(new EventEmitter(), {
    end() {},
    writeHead() {
      return this;
    },
    write() {
      streamStarted.resolve();
    },
    writableFinished: false,
  });
  const fixture = {
    child: { pid: 123, exitCode: 0, signalCode: null },
    env: {},
    url: "http://127.0.0.1:1",
    gatewayToken: "fixture",
    startGateway: vi.fn(),
    cleanup: vi.fn(),
  };
  io.fixture.mockResolvedValue(fixture);
  vi.stubEnv("OPENCLAW_BENCH_PRIVATE_DIR", dir);
  vi.stubEnv(
    "OPENCLAW_BENCH_POSTGRES_CONNECTION",
    "postgresql://postgres@127.0.0.1:1/session_proof",
  );
  let run = "",
    key = "",
    schema = "",
    stopped = false,
    released = false,
    drainReads = 0,
    snapshotCount = 0,
    waiterReads = 0;
  let rejectLost: ((error: Error) => void) | undefined;
  const calls: string[] = [];
  io.query.mockImplementation(async (sql) => {
    const rows = (() => {
      if (sql.includes("session_proof_owner")) {
        return [{ nonce }];
      }
      if (sql.includes("server_version")) {
        return [{ version: "16", planning: "on", utility: "on" }];
      }
      if (sql.startsWith("CREATE ROLE")) {
        schema = sql.split('"')[1]!.replace(/_gateway$/, "_agent");
        return [];
      }
      if (sql.includes("pg_roles")) {
        return [{ oid: "1" }];
      }
      if (sql.includes("information_schema")) {
        return [{ table_schema: schema }];
      }
      if (sql.includes("stats_reset")) {
        return [
          {
            reset: ++snapshotCount === 2 && fault === "stats-reset" ? "new" : "initial",
            dealloc: 0,
          },
        ];
      }
      if (sql.includes("FROM pg_stat_statements ")) {
        return [];
      }
      if (sql.includes("current_session_id AS sid")) {
        return [
          {
            sid: "s1",
            status: released && stopped ? "killed" : null,
            run: released && stopped ? run : null,
            writer: run,
          },
        ];
      }
      if (sql.includes("pg_backend_pid()")) {
        return [{ pid: 11 }];
      }
      if (sql.includes("transcript_event_identities")) {
        return released
          ? [{ session_id: "s2", event_id: fault === "wrong-event" ? "wrong" : "m2" }]
          : [];
      }
      if (sql.includes("pg_blocking_pids")) {
        waiterReads++;
        if (fault === "admission-refusal") {
          // A second query is a deterministic failure, not a wall-clock oracle.
          if (waiterReads > 1) {
            throw new Error("setup poll continued after definitive refusal");
          }
          return [];
        }
        return fault === "stale-waiter" && stopped
          ? []
          : [{ pid: 12, blockers: [11], insert: true, wait_event: "test", waited_ms: 1 }];
      }
      if (sql === "ROLLBACK") {
        calls.push("rollback");
        released = true;
        return [];
      }
      if (sql === "BEGIN") {
        return [];
      }
      throw new Error("Unexpected SQL kind");
    })();
    return { rows };
  });
  try {
    await writeFile(path.join(dir, "nonce"), nonce);
    const result = await runGatewayStopBenchmark({
      entry: path.resolve("dist/entry.js"),
      gatewayRuntime: process.execPath,
      gatewayCpus: undefined,
      holdMs: 0,
      warm: false,
      timeoutMs: 2000,
      connect: async ({ onEvent }) => ({
        close() {},
        waitClosed: async () => {},
        setDeadlineAt() {},
        request: async <T>(method: string, raw: unknown) => {
          calls.push(method);
          const p = raw as Record<string, string>;
          let value: unknown;
          switch (method) {
            case "sessions.create":
              value = { sessionId: p.key!.endsWith("-other") ? "s2" : "s1" };
              break;
            case "chat.send":
              run = p.idempotencyKey!;
              key = p.sessionKey!;
              {
                const user = (text: string) => ({
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text }],
                });
                const input =
                  fault === "foreign-provider"
                    ? [user("auxiliary request")]
                    : fault === "assistant-continuation"
                      ? [user(p.message!), { role: "assistant", content: [] }]
                      : fault === "historical-marker"
                        ? [user(p.message!), user("another turn")]
                        : [user(p.message!)];
                const req = Object.assign(Readable.from([JSON.stringify({ input })]), {
                  method: "POST",
                  url: "/v1/responses",
                });
                io.provider!(req, response);
                if (fault === "preclosed-provider") {
                  await streamStarted.promise;
                  response.emit("close");
                }
              }
              value = { runId: run, status: "started" };
              break;
            case "chat.inject":
              if (fault === "admission-refusal") {
                throw Object.assign(new GatewayBenchResponseError("injection was refused"), {
                  cause: {
                    code: "UNAVAILABLE",
                    details: { method: "chat.inject", reason: "gateway-suspending" },
                  },
                });
              }
              if (fault === "lost-after-issue") {
                return await new Promise<T>((_, reject) => {
                  rejectLost = reject;
                });
              }
              value = { messageId: "m2" };
              break;
            case "chat.abort":
              stopped = true;
              rejectLost?.(new Error("transport closed"));
              response.emit("close");
              onEvent({
                event: "chat",
                payload: { runId: run, sessionKey: key, state: "aborted" },
              });
              value = { aborted: true, runIds: [run] };
              break;
            case "gateway.suspend.prepare":
              value = { suspensionId: "test" };
              break;
            case "gateway.suspend.status":
              if (++drainReads === 1) {
                value = {
                  status: "draining",
                  writeCustody: [{ phase: "session-transcript", count: 1, privateText: "omit-me" }],
                  privateText: "omit-me",
                };
              } else if (fault === "drain-error") {
                throw new Error("status transport closed");
              } else {
                value = { status: "ready", writeCustody: [] };
              }
              break;
            case "gateway.suspend.resume":
              value = {};
              break;
            default:
              throw new Error("Unexpected RPC");
          }
          return value as T;
        },
      }),
    });
    expect(fixture.cleanup).toHaveBeenCalledTimes(1);
    const foreign = [
      "foreign-provider",
      "historical-marker",
      "assistant-continuation",
      "preclosed-provider",
    ].includes(fault);
    if (!foreign) {
      expect(calls.filter((call) => call === "rollback")).toHaveLength(1);
    }
    expect(result.samples).toHaveLength(1);
    if (fault !== "admission-refusal" && !foreign) {
      expect(result.samples[0]).toMatchObject({ abortedEvents: 1, providerCloses: 1 });
    }
    return { sample: result.samples[0]!, calls, waiterReads };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.skipIf(process.platform !== "linux")(
  "retains exact SQL release bounds and durable reads even when the witness failed",
  async () => {
    const { sample } = await runFault("stale-waiter");
    expect(sample.failures.map((x) => x.error)).toContainEqual(expect.stringMatching(/witness/i));
    const rollback = sample.queryRecords!.find((x) => x.operation === "release-holder")!;
    expect(rollback.outcome).toBe("ok");
    expect(sample.timestamps.releaseIssued).toBe(rollback.issuedAt);
    expect(sample.timestamps.releaseCompleted).toBe(rollback.completedAt);
    expect(sample.durableReads.at(-1)?.matched).toBe(true);
  },
);
it.skipIf(process.platform !== "linux")(
  "retains the independent inject reply when its SQL correlation fails",
  async () => {
    const { sample } = await runFault("wrong-event");
    expect(sample.failures.map((x) => x.operation)).toContain("append-correlation");
    expect(sample).toMatchObject({ appendReply: { sessionId: "s2", messageId: "m2" } });
    expect(sample.appendCorrelation).toBeUndefined();
  },
);
it.skipIf(process.platform !== "linux")(
  "retains both work snapshots and a closed observation window on statistics reset",
  async () => {
    const { sample } = await runFault("stats-reset");
    expect(sample.failures.map((x) => x.error)).toContainEqual(
      expect.stringMatching(/statistics identity changed/i),
    );
    expect(sample.postgresSnapshots).toMatchObject({
      before: { reset: "initial" },
      after: { reset: "new" },
    });
    expect(sample.window!.end).toBeGreaterThanOrEqual(sample.window!.begin);
    expect(sample.postgres).toBeUndefined();
  },
);
it.skipIf(process.platform !== "linux")(
  "retains structural drain observations preceding an RPC failure",
  async () => {
    const { sample } = await runFault("drain-error");
    expect(sample).toMatchObject({
      drainReads: [
        {
          matched: false,
          value: { status: "draining", writeCustody: [{ phase: "session-transcript", count: 1 }] },
        },
        { matched: false, error: expect.stringContaining("status transport closed") },
      ],
    });
    expect(JSON.stringify(sample)).not.toContain("omit-me");
    expect(sample.timestamps.ready).toBeUndefined();
  },
);
it.skipIf(process.platform !== "linux")(
  "ends setup polls on a definitive admission refusal without issuing Stop",
  async () => {
    const { sample, calls, waiterReads } = await runFault("admission-refusal");
    expect(waiterReads).toBeLessThanOrEqual(1);
    expect(calls).not.toContain("chat.abort");
    expect(sample.failures[0]?.error).toContain("injection was refused");
    expect(sample.timestamps.issue).toBeUndefined();
  },
);
it.skipIf(process.platform !== "linux")(
  "keeps the target poll alive after a lost injection reply following Stop issue",
  async () => {
    const { sample } = await runFault("lost-after-issue");
    expect(sample.failures.map((x) => x.operation)).toContain("inject");
    expect(sample.durableReads.at(-1)?.matched).toBe(true);
    expect(sample.timestamps.appendReply).toBeUndefined();
    expect(sample.providerStreamAtIssue).toBe(1);
    expect(sample.providerClosures).toMatchObject([
      {
        streamId: sample.providerStreamAtIssue,
        matched: true,
        selectedAtIssue: true,
        premature: true,
        phase: "observation",
      },
    ]);
  },
);

it
  .skipIf(process.platform !== "linux")
  .each(["foreign-provider", "historical-marker", "assistant-continuation"] as const)(
  "does not attribute a singleton %s response to the Stop turn",
  async (fault) => {
    const { sample, calls } = await runFault(fault);
    expect(calls).not.toContain("chat.abort");
    expect(sample.providerCloses).toBe(0);
    expect(sample.failures.map((f) => f.error)).toContainEqual(
      expect.stringMatching(/target turn/i),
    );
    expect(JSON.stringify(sample)).not.toContain("auxiliary request");
  },
);

it.skipIf(process.platform !== "linux")(
  "does not attribute a provider close before Stop issue",
  async () => {
    const { sample, calls } = await runFault("preclosed-provider");
    expect(calls).not.toContain("chat.abort");
    expect(sample.providerCloses).toBe(0);
    expect(sample).not.toHaveProperty("providerStreamAtIssue");
    expect(sample.providerClosures).toMatchObject([
      { phase: "setup", matched: true, selectedAtIssue: false },
    ]);
  },
);
