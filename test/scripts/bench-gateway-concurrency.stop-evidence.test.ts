import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayBenchResponseError } from "../../scripts/lib/gateway-bench-probes.ts";
import { pollStopEvidence, type StopRead } from "../../scripts/lib/gateway-bench-stop-evidence.ts";
import { runGatewayStopBenchmark } from "../../scripts/lib/gateway-bench-stop.ts";
import type { GatewayReadinessDiagnostic } from "../helpers/openclaw-test-instance.js";

const io = vi.hoisted(() => ({
  query: vi.fn<(text: string) => Promise<{ rows: object[] }>>(),
  provider: undefined as undefined | ((req: object, res: object) => void),
  fixture: vi.fn(),
  stepHeldRelease: false,
  birth: vi.fn<(pid: number) => number | null>(),
}));

vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  return {
    ...timers,
    async setTimeout(ms: number, value?: unknown, options?: { signal?: AbortSignal }) {
      if (!io.stepHeldRelease) {
        return timers.setTimeout(ms, value, options);
      }
      if (ms === 40) {
        await timers.setImmediate();
      }
      return timers.setImmediate(value, options);
    },
  };
});

vi.mock("../../src/shared/pid-alive.ts", async (original) => ({
  ...(await original<typeof import("../../src/shared/pid-alive.ts")>()),
  getProcessStartTime: io.birth,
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
vi.mock("../../src/infra/runtime-worker-url.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/infra/runtime-worker-url.js")>()),
  resolveRuntimeWorkerUrl: () => new URL("../fixtures/bench-stop-profiling.mjs", import.meta.url),
}));
vi.mock("../../src/gateway/test-openai-responses-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gateway/test-openai-responses-model.js")>()),
  buildMockOpenAiResponsesProvider: () => ({
    modelRef: "test/model",
    providerId: "test",
    config: {},
  }),
}));
vi.mock("../helpers/openclaw-test-instance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../helpers/openclaw-test-instance.js")>()),
  createOpenClawTestInstance: () => io.fixture(),
}));

afterEach(() => {
  io.stepHeldRelease = false;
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
  | "preclosed-provider"
  | "missing-active-writer"
  | "foreign-active-writer"
  | "foreign-lifecycle-run"
  | "poll-active-lifecycle"
  | "poll-foreign-writer"
  | "poll-blank-revision"
  | "startup-blank-revision"
  | "poll-successor-revision"
  | "final-successor-revision"
  | "foreign-abort"
  | "rpc-abort"
  | "final-active-lifecycle"
  | "final-foreign-writer"
  | "late-terminal"
  | "target-read-failure"
  | "extra-post-release"
  | "valid-held"
  | "late-release-issue"
  | "late-release-ack"
  | "append-read-failure"
  | "waiter-read-failure"
  | "early-inject-reply"
  | "early-append-row"
  | "stale-post-release"
  | "wrong-append-role";
const timeoutMs = 2_000;
const steppedClockStart = 1_000;
function readinessAttempt(
  pid: number,
  outcome: "ready" | "child-exit",
  startedAtMs: number,
): GatewayReadinessDiagnostic {
  const probe =
    outcome === "ready"
      ? {
          attempt: 1,
          phase: "complete" as const,
          elapsedMs: 5,
          status: 200,
          ready: true,
          endpoint: "/startupz" as const,
          startupStatus: "started" as const,
        }
      : null;
  return {
    probe: "GET /readyz",
    settlementProbe: "GET /startupz",
    outcome,
    startedAtMs,
    deadlineMs: 500,
    elapsedMs: 5,
    child: { pid, exitCode: probe ? null : 1, signalCode: null },
    attempts: probe ? 1 : 0,
    probes: probe ? [{ ...probe, startedAtMs, deadlineMs: 500 }] : [],
    omittedProbes: 0,
    lastProbe: probe,
    lastFailedResponse: null,
    logs: probe ? null : { stdout: "", stderr: "private fixture diagnostic" },
  };
}

async function runStopFixture(
  fault: Fault,
  terminalDeadlineOffsetMs?: 0 | 1,
  startup: { attempts: GatewayReadinessDiagnostic[]; reject?: boolean; onDispatch?: () => void } = {
    attempts: [readinessAttempt(123, "ready", 100)],
  },
) {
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
  io.birth.mockReturnValue(222);
  let eventMicros = 0;
  const child = { pid: 123, exitCode: null as number | null, signalCode: null };
  const fixture = {
    child: undefined as typeof child | undefined,
    readiness: [] as GatewayReadinessDiagnostic[],
    env: {},
    url: "http://127.0.0.1:1",
    gatewayToken: "fixture",
    startGateway: vi.fn(async () => {
      fixture.readiness.push(...startup.attempts);
      if (startup.reject) {
        throw new Error("fixture refused startup");
      }
      fixture.child = child;
    }),
    cleanup: vi.fn(async () => {
      if (startup.attempts.length > 1 && !startup.reject) {
        const resource = (atMonotonicMicros: number) => ({
          atMonotonicMicros,
          rssBytes: 100,
          cpu: { user: 1, system: 0 },
          mainThreadCpu: { user: 1, system: 0 },
        });
        const capture = {
          schemaVersion: 1,
          pid: 123,
          threadId: 0,
          isMainThread: true,
          sampleIntervalMs: 100,
          dropped: 0,
          invalid: 0,
          resources: [resource(0), resource(Number.MAX_SAFE_INTEGER)],
          events: [{ atMonotonicMicros: eventMicros, operation: "ready-child" }],
        };
        for (const [name, dropped] of [
          ["123-111-0.json", 1],
          ["123-0.json", 1],
          ["123-222-0.json", 0],
        ] as const) {
          await writeFile(
            path.join(dir, "observations", name),
            JSON.stringify({ ...capture, dropped }),
          );
        }
      }
      child.exitCode = 0;
      fixture.child = undefined;
    }),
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
  const mismatchedStartup = [
    "missing-active-writer",
    "foreign-active-writer",
    "foreign-lifecycle-run",
    "startup-blank-revision",
  ].includes(fault);
  let startupQueries = 0;
  let rejectLost: ((error: Error) => void) | undefined;
  const calls: string[] = [];
  const releaseObserved = Promise.withResolvers<void>();
  let injected = false;
  let appendFailed = false;
  let waiterFailed = false;
  let positives = 0;
  let terminalReads = 0;
  let targetFailed = false;
  io.stepHeldRelease = fault === "target-read-failure" || terminalDeadlineOffsetMs !== undefined;
  let clockOffset = 0;
  const nativeNow = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(
    () => (io.stepHeldRelease ? steppedClockStart : nativeNow()) + clockOffset,
  );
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
        if (mismatchedStartup && !injected && ++startupQueries > 1) {
          throw new Error("end mismatched startup control");
        }
        if (fault === "target-read-failure" && stopped && !released) {
          targetFailed = true;
          throw new Error("target observer unavailable");
        }
        const killed =
          released &&
          stopped &&
          (fault !== "append-read-failure" || appendFailed) &&
          (fault !== "waiter-read-failure" || waiterFailed);
        const firstTerminal = killed && ++terminalReads === 1;
        if (firstTerminal && fault === "late-terminal") {
          clockOffset = timeoutMs + (terminalDeadlineOffsetMs ?? 0);
        }
        const activeWriter =
          fault === "missing-active-writer"
            ? null
            : fault === "foreign-active-writer" ||
                (firstTerminal && fault === "poll-foreign-writer") ||
                (drainReads > 0 && fault === "final-foreign-writer")
              ? "other"
              : killed && !drainReads
                ? null
                : run;
        const lifecycleRunId =
          fault === "foreign-lifecycle-run"
            ? "other"
            : !killed ||
                (firstTerminal && fault === "poll-active-lifecycle") ||
                (drainReads > 0 && fault === "final-active-lifecycle")
              ? run
              : null;
        return [
          {
            sid: "s1",
            status: killed ? "killed" : null,
            run: released && stopped ? run : null,
            writer: sql.includes("'activeWriterRunId' AS writer") ? activeWriter : lifecycleRunId,
            ...(sql.includes(`'lifecycleRunId' AS "lifecycleRunId"`) ? { lifecycleRunId } : {}),
            ...(sql.includes(`'lifecycleRevision' AS "lifecycleRevision"`)
              ? {
                  lifecycleRevision:
                    fault === "startup-blank-revision" ||
                    (firstTerminal && fault === "poll-blank-revision")
                      ? " "
                      : (firstTerminal && fault === "poll-successor-revision") ||
                          (drainReads > 0 && fault === "final-successor-revision")
                        ? "rev2"
                        : "rev1",
                }
              : {}),
          },
        ];
      }
      if (sql.includes("pg_backend_pid()")) {
        return [{ pid: 11 }];
      }
      if (sql.includes("transcript_event_identities")) {
        if (fault === "append-read-failure" && stopped) {
          appendFailed = true;
          throw new Error("append observer unavailable");
        }
        if (released || (fault === "early-append-row" && injected)) {
          if (
            fault === "wrong-append-role" &&
            sql.includes("transcript_events") &&
            /message_role\s*=\s*'assistant'/.test(sql) &&
            /event_type\s*=\s*'message'/.test(sql)
          ) {
            clockOffset = timeoutMs;
            return [];
          }
          if (fault === "extra-post-release" && positives++ > 0) {
            return ["m1", "m2", "extra"].map((event_id) => ({ session_id: "s2", event_id }));
          }
          if (fault === "extra-post-release") {
            return ["m1", "m2"].map((event_id) => ({ session_id: "s2", event_id }));
          }
          if (fault === "stale-post-release" && positives++ > 0) {
            return [];
          }
          return [{ session_id: "s2", event_id: fault === "wrong-event" ? "wrong" : "m2" }];
        }
        return fault === "extra-post-release" ? [{ session_id: "s2", event_id: "m1" }] : [];
      }
      if (sql.includes("pg_blocking_pids")) {
        waiterReads++;
        if (fault === "waiter-read-failure" && stopped) {
          waiterFailed = true;
          throw new Error("waiter observer unavailable");
        }
        if (fault === "admission-refusal") {
          // A second query is a deterministic failure, not a wall-clock oracle.
          if (waiterReads > 1) {
            throw new Error("setup poll continued after definitive refusal");
          }
          return [];
        }
        return fault === "stale-waiter" && stopped
          ? []
          : [
              {
                pid: 12,
                blockers: [11],
                insert: true,
                wait_event: "test",
                waited_ms: targetFailed ? 2 : 1,
              },
            ];
      }
      if (sql === "ROLLBACK") {
        calls.push("rollback");
        released = true;
        if (fault === "late-release-ack") {
          clockOffset += 300;
        }
        releaseObserved.resolve();
        return [];
      }
      if (sql === "BEGIN") {
        if (terminalDeadlineOffsetMs !== undefined) {
          clockOffset = timeoutMs - 20;
        }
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
      holdMs: [
        "valid-held",
        "target-read-failure",
        "append-read-failure",
        "waiter-read-failure",
        "early-inject-reply",
        "early-append-row",
        "stale-post-release",
        "wrong-append-role",
      ].includes(fault)
        ? 40
        : 0,
      warm: false,
      timeoutMs,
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
              startup.onDispatch?.();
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
              injected = true;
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
              if (fault !== "early-inject-reply") {
                await releaseObserved.promise;
              }
              value = { messageId: "m2" };
              break;
            case "chat.abort":
              stopped = true;
              eventMicros = Number(process.hrtime.bigint() / 1_000n);
              if (fault === "late-release-issue") {
                clockOffset += 300;
              }
              rejectLost?.(new Error("transport closed"));
              response.emit("close");
              onEvent({
                event: "chat",
                payload: {
                  runId: run,
                  sessionKey: key,
                  state: "aborted",
                  ...(fault === "foreign-abort"
                    ? { stopReason: "disconnect" }
                    : fault === "rpc-abort"
                      ? { stopReason: "rpc" }
                      : {}),
                },
              });
              value = { ok: true, aborted: true, runIds: [run] };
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
    return { result, calls, waiterReads, mismatchedStartup };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runFault(fault: Fault, terminalDeadlineOffsetMs?: 0 | 1) {
  const { result, calls, waiterReads, mismatchedStartup } = await runStopFixture(
    fault,
    terminalDeadlineOffsetMs,
  );
  const foreign = [
    "foreign-provider",
    "historical-marker",
    "assistant-continuation",
    "preclosed-provider",
  ].includes(fault);
  if (!foreign && !mismatchedStartup) {
    expect(calls.filter((call) => call === "rollback")).toHaveLength(1);
  }
  expect(result.samples).toHaveLength(1);
  if (fault !== "admission-refusal" && !foreign && !mismatchedStartup) {
    expect(result.samples[0]).toMatchObject({ abortedEvents: 1, providerCloses: 1 });
  }
  return { result, sample: result.samples[0]!, calls, waiterReads };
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

it
  .skipIf(process.platform !== "linux")
  .each([
    "missing-active-writer",
    "foreign-active-writer",
    "foreign-lifecycle-run",
    "startup-blank-revision",
  ] as const)("does not admit mismatched durable startup: %s", async (fault) => {
  const { sample, calls } = await runFault(fault);
  expect(calls).not.toContain("chat.inject");
  expect(calls).not.toContain("chat.abort");
  expect(sample.startupReads[0]).toMatchObject({
    matched: false,
    value: {
      writer:
        fault === "missing-active-writer"
          ? null
          : fault === "foreign-active-writer"
            ? "other"
            : sample.runId,
      lifecycleRunId: fault === "foreign-lifecycle-run" ? "other" : sample.runId,
    },
  });
  expect(sample.timestamps.issue).toBeUndefined();
  expect(sample.failures).toContainEqual({
    operation: "sample",
    error: expect.stringContaining("end mismatched startup control"),
  });
});

it.skipIf(process.platform !== "linux")(
  "records fresh post-release assistant correlation on a held append",
  async () => {
    const { sample } = await runFault("valid-held");
    expect(sample.before).toMatchObject({ writer: sample.runId, lifecycleRunId: sample.runId });
    expect(sample.failures).toEqual([]);
    expect(sample.durableReads.at(-1)).toMatchObject({
      matched: true,
      value: { sid: "s1", status: "killed", run: sample.runId, writer: null, lifecycleRunId: null },
    });
    expect(sample.final).toMatchObject({ writer: sample.runId, lifecycleRunId: null });
    expect(sample).toMatchObject({
      appendCorrelation: { messageId: "m2", matched: true },
      appendPostReleaseReads: [{ matched: true, value: [{ session_id: "s2", event_id: "m2" }] }],
    });
  },
);

it.skipIf(process.platform !== "linux").each(["late-release-issue", "late-release-ack"] as const)(
  "rejects a measured %s while retaining SQL release timestamps",
  async (fault) => {
    const { sample } = await runFault(fault);
    expect(sample.phase).toBe("sample");
    expect(sample.failures).toContainEqual({
      operation: "release-admission",
      error: expect.stringMatching(/release .*outside bound/i),
    });
    const rollback = sample.queryRecords!.find((query) => query.operation === "release-holder")!;
    expect(rollback.outcome).toBe("ok");
    expect(sample.timestamps.releaseIssued).toBe(rollback.issuedAt);
    expect(sample.timestamps.releaseCompleted).toBe(rollback.completedAt);
  },
);

it
  .skipIf(process.platform !== "linux")
  .each(["append-read-failure", "waiter-read-failure"] as const)(
  "keeps an issued target observation alive after %s",
  async (fault) => {
    const { sample } = await runFault(fault);
    expect(sample.failures.map((entry) => entry.error)).toContainEqual(
      expect.stringContaining("observer unavailable"),
    );
    expect(sample.durableReads.at(-1)).toMatchObject({
      matched: true,
      value: { status: "killed", run: sample.runId },
    });
    expect(sample.timestamps.releaseCompleted).toBeGreaterThanOrEqual(
      sample.timestamps.releaseIssued!,
    );
  },
);

it.skipIf(process.platform !== "linux").each(["early-inject-reply", "early-append-row"] as const)(
  "rejects %s as contradictory held-append evidence",
  async (fault) => {
    const { sample } = await runFault(fault);
    expect(sample.failures).toContainEqual({
      operation: "append-post-release",
      error: expect.stringMatching(/before release/i),
    });
    expect(sample.appendReply).toEqual({ sessionId: "s2", messageId: "m2" });
    expect(sample).toMatchObject({ appendPostReleaseReads: [{ matched: true }] });
    expect(sample.timestamps.releaseCompleted).toBeGreaterThanOrEqual(
      sample.timestamps.releaseIssued!,
    );
  },
);

it.skipIf(process.platform !== "linux")(
  "rejects a post-release row missing after first visibility",
  async () => {
    const { sample } = await runFault("stale-post-release");
    expect(sample.appendCorrelation).toEqual({ messageId: "m2", matched: true });
    expect(sample.failures).toContainEqual({
      operation: "append-post-release",
      error: expect.stringMatching(/post-release assistant/i),
    });
    expect(sample).toMatchObject({ appendPostReleaseReads: [{ matched: false, value: [] }] });
  },
);

it.skipIf(process.platform !== "linux")(
  "does not correlate a non-assistant transcript identity",
  async () => {
    const { sample } = await runFault("wrong-append-role");
    expect(sample.appendReply).toEqual({ sessionId: "s2", messageId: "m2" });
    expect(sample.appendCorrelation).toBeUndefined();
    expect(sample.appendReads.every((read) => !read.matched)).toBe(true);
    const releasedAt = sample.timestamps.releaseCompleted!;
    expect(
      sample.appendReads.filter(
        (read) => read.issuedAt >= releasedAt && !read.error && read.completedAt >= read.issuedAt,
      ),
    ).toContainEqual(expect.objectContaining({ matched: false, value: [] }));
    expect(sample.failures).toContainEqual({
      operation: "append-correlation",
      error: "Error: Stop observation deadline exceeded",
    });
  },
);

it
  .skipIf(process.platform !== "linux")
  .each([
    "poll-active-lifecycle",
    "poll-foreign-writer",
    "poll-blank-revision",
    "poll-successor-revision",
  ] as const)("keeps observing after a contradictory killed row: %s", async (fault) => {
  const { sample } = await runFault(fault);
  const terminal = sample.durableReads.filter((read) => read.value?.status === "killed");
  expect(terminal).toMatchObject([
    {
      matched: false,
      value: {
        run: sample.runId,
        ...(fault === "poll-active-lifecycle"
          ? { lifecycleRunId: sample.runId }
          : fault === "poll-blank-revision"
            ? { lifecycleRevision: " " }
            : fault === "poll-successor-revision"
              ? { lifecycleRevision: "rev2" }
              : { writer: "other" }),
      },
    },
    { matched: true, value: { run: sample.runId, lifecycleRunId: null, writer: null } },
  ]);
  expect(sample.timestamps.durable).toBe(terminal[1]!.completedAt);
  expect(sample.failures).toEqual([]);
});

it
  .skipIf(process.platform !== "linux")
  .each(["final-active-lifecycle", "final-foreign-writer", "final-successor-revision"] as const)(
  "rejects contradictory final ownership after an independently valid poll: %s",
  async (fault) => {
    const { sample } = await runFault(fault);
    expect(sample.durableReads.at(-1)).toMatchObject({
      matched: true,
      value: { lifecycleRunId: null, writer: null },
    });
    expect(sample.final).toMatchObject({
      status: "killed",
      run: sample.runId,
      ...(fault === "final-active-lifecycle"
        ? { lifecycleRunId: sample.runId }
        : fault === "final-successor-revision"
          ? { lifecycleRevision: "rev2" }
          : { writer: "other" }),
    });
    expect(sample.failures).toContainEqual({
      operation: "sample",
      error: expect.stringContaining("terminal ownership"),
    });
    expect(sample.cleanupFailures).toEqual([]);
  },
);

it.skipIf(process.platform !== "linux")(
  "retains but does not qualify a late positive terminal completion",
  async () => {
    const { sample } = await runFault("late-terminal");
    const positive = sample.durableReads.find((read) => read.matched)!;
    expect(positive.value).toMatchObject({
      run: sample.runId,
      status: "killed",
      lifecycleRunId: null,
    });
    expect(positive.completedAt - positive.issuedAt).toBeGreaterThanOrEqual(2000);
    expect(sample.timestamps.durable).toBeUndefined();
    expect(sample.failures).toContainEqual({
      operation: "durable-terminal",
      error: expect.stringMatching(/deadline/i),
    });
    expect(sample.queryRecords).toContainEqual(
      expect.objectContaining({ operation: "release-holder", outcome: "ok" }),
    );
  },
);

it.skipIf(process.platform !== "linux").each([0, 1] as const)(
  "derives cleanup coverage only through the inclusive terminal deadline (offset %i ms)",
  async (offset) => {
    const { sample, result } = await runFault("late-terminal", offset);
    const positive = sample.durableReads.at(-1)!;
    const negative = sample.durableReads.findLast((read) => !read.matched)!;
    const issue = sample.timestamps.issue!;
    const release = sample.timestamps.releaseIssued!;
    const deadline = steppedClockStart + timeoutMs;
    expect(positive).toMatchObject({ matched: true, completedAt: deadline + offset });
    expect(positive.issuedAt).toBeLessThan(deadline);
    expect(negative.completedAt).toBeLessThanOrEqual(release);
    expect(release - negative.issuedAt).toBeLessThanOrEqual(100);
    const coverage = sample.durableCoverage!;
    expect(coverage.maximumPollGapMs).toBeLessThanOrEqual(100);
    expect(coverage.maximumIssueGapMs).toBeLessThanOrEqual(100);
    expect(coverage.lastNegativeBeforeRelease).toEqual(negative);
    expect(sample.cleanupFailures).toEqual([]);
    expect(result.gatewayExit).toEqual({ exitCode: 0, signal: null });
    expect(result.cleanup).toEqual({
      gatewayJoined: true,
      providerClosed: true,
      clientClosed: true,
      observerClosed: true,
    });
    if (offset === 0) {
      expect(sample.timestamps.durable).toBe(deadline);
      expect(coverage).toMatchObject({
        firstPositive: positive,
        baselineCoverage: "covered-bound-only",
        commitObservationBounds: { after: negative.issuedAt, by: deadline },
        stopRelativeCommitBounds: { L: negative.issuedAt - issue, U: deadline - issue },
      });
    } else {
      expect(result.valid).toBe(false);
      expect(sample.failures).toContainEqual({
        operation: "durable-terminal",
        error: expect.stringMatching(/deadline/i),
      });
      expect(sample.timestamps.durable).toBeUndefined();
      expect(coverage).toMatchObject({
        firstPositive: null,
        baselineCoverage: "indeterminate",
        commitObservationBounds: null,
        stopRelativeCommitBounds: null,
        candidateVisibleBeforeRelease: false,
      });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "retains independent waiter history through rollback after target observer failure",
  async () => {
    const { sample } = await runFault("target-read-failure");
    expect(sample.failures).toContainEqual({
      operation: "durable-terminal",
      error: expect.stringContaining("target observer unavailable"),
    });
    expect(sample.releaseWitness).toMatchObject({
      matched: true,
      value: [{ pid: 12, blockers: [11], waited_ms: 2 }],
    });
    expect(sample.waiterReads).toContain(sample.releaseWitness);
    expect(sample.queryRecords).toContainEqual(
      expect.objectContaining({ operation: "release-holder", outcome: "ok" }),
    );
  },
);

it.skipIf(process.platform !== "linux")(
  "rejects an extra post-release assistant row despite reply correlation",
  async () => {
    const { sample } = await runFault("extra-post-release");
    expect(sample.appendCorrelation).toEqual({ messageId: "m2", matched: true });
    expect(sample.appendPostReleaseReads).toMatchObject([
      { matched: false, value: [{ event_id: "m1" }, { event_id: "m2" }, { event_id: "extra" }] },
    ]);
    expect(sample.failures).toContainEqual({
      operation: "append-post-release",
      error: expect.stringMatching(/post-release assistant/i),
    });
    expect(sample.cleanupFailures).toEqual([]);
  },
);

it("preserves an independent cancellation during the evidence poll delay", async () => {
  const controller = new AbortController();
  const reason = new Error("peer observation failed");
  const reads: StopRead<boolean>[] = [];
  const poll = pollStopEvidence({
    read: async () => {
      setImmediate(() => controller.abort(reason));
      return false;
    },
    accepts: Boolean,
    reads,
    signal: controller.signal,
    deadlineAt: Infinity,
  });
  await expect(poll).rejects.toBe(reason);
  expect(reads[0]).toMatchObject({ matched: false, value: false });
});

it.each([100, 101])(
  "checks the recorded completion against the inclusive deadline: %i",
  async (completion) => {
    let now = 99;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const reads: StopRead<boolean>[] = [];
    const polled = pollStopEvidence({
      read: async () => {
        now = completion;
        return true;
      },
      accepts: Boolean,
      reads,
      signal: new AbortController().signal,
      deadlineAt: 100,
    });
    if (completion === 100) {
      await expect(polled).resolves.toBe(true);
    } else {
      await expect(polled).rejects.toThrow(/deadline/i);
    }
    expect(reads).toEqual([{ issuedAt: 99, completedAt: completion, matched: true, value: true }]);
  },
);

it.skipIf(process.platform !== "linux").each([false, true])(
  "binds the Stop process generation before dispatch (restart: %s)",
  async (restart) => {
    const ready = readinessAttempt(123, "ready", 150);
    const attempts = restart ? [readinessAttempt(123, "child-exit", 100), ready] : [ready];
    const { result, calls } = await runStopFixture("valid-held", undefined, {
      attempts,
      onDispatch: () => {
        ready.child.pid = 999;
        ready.startedAtMs = 499;
      },
    });
    expect(calls).toContain("chat.abort");
    expect(result.samples[0]?.reply?.ok).toBe(true);
    expect(result.gatewayGeneration).toEqual({ attempt: restart ? 2 : 1, pid: 123 });
    if (restart) {
      expect(result.samples[0]?.host?.events).toContainEqual(
        expect.objectContaining({ operation: "ready-child" }),
      );
    }
    const settled = { pid: 123, outcome: "ready", startedAtMs: 150, deadlineMs: 500, elapsedMs: 5 };
    const retired = {
      pid: 123,
      outcome: "child-exit",
      startedAtMs: 100,
      deadlineMs: 500,
      elapsedMs: 5,
    };
    expect(result.gatewayReadiness).toEqual(restart ? [retired, settled] : [settled]);
  },
);

it.skipIf(process.platform !== "linux").each([
  { label: "no recorded attempt", attempts: [] },
  { label: "different ready child", attempts: [readinessAttempt(456, "ready", 150)] },
  { label: "retired child only", attempts: [readinessAttempt(123, "child-exit", 100)] },
  {
    label: "two ready generations sharing a PID",
    attempts: [readinessAttempt(123, "ready", 100), readinessAttempt(123, "ready", 150)],
  },
  {
    label: "overlapping readiness with a reused PID",
    attempts: [readinessAttempt(123, "child-exit", 149), readinessAttempt(123, "ready", 150)],
  },
])("refuses to measure an unbound Stop process generation: $label", async ({ attempts }) => {
  const { result, calls } = await runStopFixture("valid-held", undefined, { attempts });
  expect(result.valid).toBe(false);
  expect(result.errors).toContainEqual(expect.stringMatching(/process generation/i));
  expect(result.gatewayGeneration).toBeUndefined();
  expect(result.samples).toEqual([]);
  expect(result.phases).not.toContain("client-connected");
  expect(calls).not.toContain("chat.abort");
});

it.skipIf(process.platform !== "linux")(
  "reports refused readiness without selecting a Stop process generation",
  async () => {
    const { result, calls } = await runStopFixture("valid-held", undefined, {
      attempts: [readinessAttempt(123, "child-exit", 100)],
      reject: true,
    });
    expect(result.valid).toBe(false);
    expect(result.gatewayGeneration).toBeUndefined();
    expect(result.gatewayReadiness).toEqual([
      { pid: 123, outcome: "child-exit", startedAtMs: 100, deadlineMs: 500, elapsedMs: 5 },
    ]);
    expect(JSON.stringify(result)).not.toContain("private fixture diagnostic");
    expect(result.samples).toEqual([]);
    expect(calls).not.toContain("chat.abort");
  },
);

it.skipIf(process.platform !== "linux").each(["foreign-abort", "rpc-abort"] as const)(
  "attributes public cancellation by explicit cause: %s",
  async (fault) => {
    const { result } = await runStopFixture(fault);
    const sample = result.samples[0]!;
    expect(sample.providerCloses).toBe(1);
    if (fault === "foreign-abort") {
      expect(sample.abortedEvents).toBe(0);
      expect(sample.timestamps.publicAborted).toBeUndefined();
      expect(sample.failures).toContainEqual({
        operation: "public-cancellation",
        error: expect.stringMatching(/deadline/i),
      });
    } else {
      expect(sample.abortedEvents).toBe(1);
      expect(sample.timestamps.publicAborted).toBeDefined();
    }
  },
);
