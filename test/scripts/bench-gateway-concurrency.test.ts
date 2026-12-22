import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { Profiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { createServer as createRawServer, type Socket } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { testing } from "../../scripts/bench-gateway-concurrency.ts";
import { summarizeMockInferenceRequest } from "../../scripts/e2e/lib/mock-inference-facts.ts";
import { createActivitySummaryDiagnostics } from "../../scripts/lib/gateway-bench-activity-summary.ts";
import {
  createLiveGatewayEvidence,
  LIVE_GATEWAY_MODEL,
  LIVE_GATEWAY_MODEL_ID,
  redactLiveBenchmarkText,
} from "../../scripts/lib/gateway-bench-live.ts";
import {
  GatewayBenchResponseError,
  readGatewayMemory,
} from "../../scripts/lib/gateway-bench-probes.ts";
import {
  controlGatewayProfile,
  measureGatewayCpuUsage,
  readGatewayCpuProfile,
  readGatewayHeapProfile,
} from "../../scripts/lib/gateway-bench-profile.ts";
import {
  assertStopWarmupEvidence,
  latestCompletedStopRead,
  observeIndependentStopAppend,
  withStopQueryEvidence,
  type StopQueryRecord,
  type StopRead,
  classifyStopProviderClose,
  observeStopReply,
  pollStopEvidence,
  releaseStopLock,
  stopReadCoverage,
  StopDatabase,
  StopObservationGroup,
} from "../../scripts/lib/gateway-bench-stop-evidence.ts";
import {
  diffPostgresWork,
  normalizePostgresWork,
  selectStopHostWindow,
} from "../../scripts/lib/gateway-bench-stop-metrics.ts";
import { createStopCpuProfileObserver } from "../../scripts/lib/gateway-bench-stop-profile.mts";
import { GatewayBenchWorkerProfiler } from "../../scripts/lib/gateway-bench-worker-profile.ts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { withTempDir } from "../../src/test-utils/temp-dir.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";

const testNodeExecPath = resolveTestNodeExecPath();

type BenchmarkRun = Parameters<typeof testing.summarizeRuns>[0][number];

function createBenchmarkRun(overrides: Partial<BenchmarkRun> = {}): BenchmarkRun {
  return {
    controlPlane: [],
    controlUi: [],
    cpuUsage: {
      pid: 1,
      startMonotonicMicros: 1_000,
      endMonotonicMicros: 101_000,
      wallMs: 100,
      process: { userMs: 48, systemMs: 16, totalMs: 64 },
      mainThread: { userMs: 32, systemMs: 8, totalMs: 40 },
    },
    durationMs: 10,
    freshConnection: { error: null, latencyMs: 25, ok: true },
    history: [],
    memory: {
      after: { atMs: 10, heapTotalMb: 120, heapUsedMb: 80, rssMb: 200 },
      before: { atMs: 0, heapTotalMb: 100, heapUsedMb: 60, rssMb: 180 },
      peakRssMb: 210,
    },
    messageSubscriptions: [],
    messageSubscriptionsDuringLoad: [],
    mockRequests: testing.summarizeMockRequests(
      [0, 0, 0, 0, 1, 1].map((responses, index) =>
        testing.parseMockRequests(
          {
            id: "fixture",
            ingress: { responses, chatCompletions: 0, embeddings: 0, other: 0 },
            selections: { model: 0, global: 0, automaticTool: 0, automaticText: responses },
          },
          index * 2,
          index * 2 + 1,
        ),
      ),
    ),
    turnEvidence: { toolTurns: 0, observerModelDigestTurns: 0 },
    providerRequests: testing.summarizeProviderRequests([], 0, 0),
    turnAccounting: { launched: 8, terminalOk: 8, verified: 8 },
    agentWarmup: {
      durationMs: 0,
      launched: 0,
      terminalOk: 0,
      verified: 0,
      beforeOrdinal: 0,
      afterOrdinal: 0,
      turnEvidence: { toolTurns: 0, observerModelDigestTurns: 0 },
    },
    probeWarmup: { durationMs: 2, samples: [] },
    pluginMetadataScans: { count: 0, durationMs: null, totalDurationMs: 0 },
    readyz: [],
    sessionSeedDurationMs: 2,
    sessionsList: [],
    sessionUpdates: [],
    setupDurationMs: 3,
    turnCount: 8,
    turnsDurationMs: 5,
    ...overrides,
  };
}

describe("gateway concurrency benchmark script", () => {
  it.skipIf(process.platform !== "linux")(
    "caps Control UI defaults to the requested cohort",
    () => {
      for (const total of [1, 10, 50]) {
        const options = testing.parseOptions([
          "--control-ui-clients",
          String(total),
          "--resource-cgroup",
          "/synthetic/cgroup",
          "--transpiler-cache",
          "/synthetic/cache",
          "--runs",
          "1",
          "--warmup",
          "0",
        ]);
        expect(options.controlUiLoad).toMatchObject({
          totalClients: total,
          activeClients: Math.min(25, total),
          drivers: Math.min(4, total),
        });
      }
    },
  );

  it("rejects Gateway memory caps outside the Control UI workload", () => {
    expect(() => testing.parseOptions(["--gateway-memory-gib", "2"])).toThrow(
      "Control UI load options require --control-ui-clients",
    );
  });

  it.skipIf(process.platform !== "linux")("accepts only the 2 and 4 GiB capacity profiles", () => {
    const ui = [
      "--control-ui-clients",
      "1",
      "--resource-cgroup",
      "/synthetic/cgroup",
      "--transpiler-cache",
      "/synthetic/cache",
      "--runs",
      "1",
    ];
    for (const gib of ["2", "4"]) {
      expect(
        testing.parseOptions([...ui, "--gateway-memory-gib", gib]).controlUiLoad?.memoryLimitBytes,
      ).toBe(Number(gib) * 1024 ** 3);
    }
    expect(() => testing.parseOptions([...ui, "--gateway-memory-gib", "3"])).toThrow(
      "--gateway-memory-gib must be 2 or 4",
    );
  });

  describe("passive activity-summary diagnostics", () => {
    const create = () => createActivitySummaryDiagnostics(performance.now());
    const recapLog = (error: unknown = "Activity recap timed out") =>
      JSON.stringify({
        subsystem: "gateway/activity-summary",
        message: "Activity recap deferred",
        error,
        retryScheduled: false,
        agentId: "fixture-agent",
        time: "2026-09-22T00:00:00.000Z",
      });

    it("is explicit mock-only opt-in and changes only synthetic logging", async () => {
      expect(testing.parseOptions([]).activitySummaryDiagnostics).toBe(false);
      expect(
        testing.parseOptions(["--activity-summary-diagnostics"]).activitySummaryDiagnostics,
      ).toBe(true);
      expect(() =>
        testing.parseOptions(["--provider", "openai", "--activity-summary-diagnostics"]),
      ).toThrow("requires the mock provider");
      await withTempDir("gateway-recap-config-", async (root) => {
        const write = (enabled: boolean) =>
          testing.buildConfig(root, 12345, 1, 0, 0, ["main"], "mock", enabled);
        const normal = JSON.parse(await readFile(write(false), "utf8"));
        const diagnostic = JSON.parse(await readFile(write(true), "utf8"));
        expect(normal.logging).toBeUndefined();
        expect(diagnostic.logging).toEqual({ consoleLevel: "debug", consoleStyle: "json" });
        delete diagnostic.logging;
        expect(diagnostic).toEqual(normal);
      });
    });

    it("joins opaque identities while preserving absent, invalid, and late summary observations", () => {
      const capture = create();
      const row = {
        key: "fixture-session",
        agentId: "fixture-agent",
        sessionId: "fixture-session",
        activitySummary: { state: "updating", text: "private recap", updatedAt: 10 },
      };
      capture.setPhase("warmup");
      capture.onProbe({
        sessions: [
          row,
          { key: row.key },
          { key: row.key, activitySummary: { state: "secret-invalid-state", updatedAt: -1 } },
        ],
      });
      capture.setPhase("load");
      capture.onEvent({
        event: "agent",
        seq: 2,
        payload: {
          stream: "lifecycle",
          runId: "fixture-run",
          sessionKey: row.key,
          data: { phase: "end", extra: "private" },
        },
      });
      capture.setPhase("shutdown");
      capture.onEvent({
        event: "sessions.changed",
        seq: 3,
        payload: {
          ...row,
          sessionKey: row.key,
          reason: "activity-summary",
          activitySummary: { state: "current", text: "private recap", updatedAt: 12 },
        },
      });
      const nested = {
        sessionKey: row.key,
        agentId: row.agentId,
        activitySummary: { state: "stale", text: "older private recap" },
        session: { key: row.key, activitySummary: { state: "current", updatedAt: 20 } },
      };
      capture.onEvent({ event: "sessions.changed", payload: nested });
      capture.onEvent({
        event: "sessions.changed",
        payload: { ...nested, session: { key: row.key } },
      });
      const result = capture.finish();
      const probes = result.records.filter((record) => record.source === "probe");
      const event = result.records.find((record) => record.source === "event")!;
      expect(probes[0]).toMatchObject({
        state: "updating",
        hasText: true,
        updatedAt: 10,
        phase: "warmup",
        summaryPresent: true,
      });
      expect(probes[1]).toMatchObject({ state: null, hasText: null, summaryPresent: false });
      expect(probes[2]).toMatchObject({ state: null, updatedAt: null, summaryPresent: true });
      expect(event).toMatchObject({ phase: "shutdown", seq: 3, state: "current", updatedAt: 12 });
      expect(event.session).toBe(probes[0]!.session);
      expect(event.sessionId).not.toBe(event.session);
      expect(result.records.find((record) => record.source === "lifecycle")).toMatchObject({
        lifecycle: "end",
        session: event.session,
      });
      const projections = result.records.filter((record) => record.projection === "session");
      expect(projections).toMatchObject([
        { projection: "session", state: "current", updatedAt: 20 },
        { projection: "session", summaryPresent: false, state: null },
      ]);
      expect(projections[0]!.session).toBe(projections[1]!.session);
      expect(result.invalidFields).toBe(1);
      expect(result.delivery).toContain("missing events do not identify");
      expect(result.phaseClock).toContain("observation arrival");
      expect(result.instrumentation).toContain("not comparable performance evidence");
      for (const privateText of [
        "fixture-session",
        "fixture-agent",
        "fixture-run",
        "private recap",
        "secret-invalid-state",
      ]) {
        expect(JSON.stringify(result)).not.toContain(privateText);
      }
      const other = create();
      other.onProbe({ sessions: [row] });
      expect(other.finish().records.find((record) => record.source === "probe")!.session).not.toBe(
        event.session,
      );
    });

    it("frames streams separately and retains only closed error facts", () => {
      const capture = create();
      const secret = "synthetic-credential at /private/fixture/secret 😀";
      const line = Buffer.from(recapLog(secret) + "\n");
      const split = line.indexOf(Buffer.from("😀")) + 1;
      capture.onOutput("stdout", line.subarray(0, split));
      capture.onOutput("stderr", Buffer.from(recapLog() + "\n"));
      capture.onOutput("stdout", line.subarray(split));
      capture.onOutput(
        "stderr",
        Buffer.from(
          JSON.stringify({
            subsystem: "gateway",
            message: "Activity summary publication failed",
            error: {},
          }) + "\n",
        ),
      );
      capture.onOutput(
        "stderr",
        Buffer.from(recapLog().replace("gateway/activity-summary", "foreign") + "\n"),
      );
      const result = capture.finish();
      const logs = result.records.filter((record) => record.source === "log");
      expect(logs).toHaveLength(3);
      expect(logs[0]).toMatchObject({
        errorKind: "timeout",
        retryScheduled: false,
        errorPresent: true,
        emittedAt: 1790035200000,
      });
      expect(logs[1]).toMatchObject({ errorKind: "unclassified", errorPresent: true });
      expect(logs[1]!.errorFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(logs[2]).toMatchObject({
        errorKind: "unavailable",
        errorPresent: true,
        errorFingerprint: null,
      });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain("/private/");
      expect(result.truncated).toBe(false);
    });

    it("discards oversized line continuations and reports incomplete or malformed evidence", () => {
      const capture = create();
      capture.onOutput("stdout", Buffer.from("x".repeat(16 * 1024 + 1)));
      capture.onOutput("stdout", Buffer.from(recapLog() + "\n"));
      capture.onOutput("stdout", Buffer.from(recapLog() + "\n"));
      capture.onOutput("stderr", Buffer.from('{"broken":\n'));
      capture.onOutput("stderr", Buffer.from(recapLog()));
      const result = capture.finish();
      expect(result.records.filter((record) => record.source === "log")).toHaveLength(1);
      expect(result).toMatchObject({
        oversizedLogLines: 1,
        malformedLogLines: 1,
        incompleteLogLines: 1,
        truncated: true,
      });
    });

    it("caps projected records and bytes, including otherwise valid observations", () => {
      const capture = create();
      for (let index = 0; index < 600; index += 1) {
        capture.onProbe({
          sessions: [
            {
              key: "fixture-session",
              sessionId: "fixture-id",
              agentId: "fixture-agent",
              activitySummary: { state: "current", updatedAt: 1, text: "ignored" },
            },
          ],
        });
      }
      const result = capture.finish();
      expect(result.dropped).toBeGreaterThan(0);
      expect(result.records.length).toBeLessThanOrEqual(result.limits.records);
      expect(result.bytes).toBeLessThanOrEqual(result.limits.bytes);
      expect(result.bytes).toBe(
        result.records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0),
      );
      expect(result.truncated).toBe(true);
      const phases = create();
      for (let index = 0; index < 600; index += 1) {
        phases.setPhase("load");
      }
      expect(phases.finish()).toMatchObject({ dropped: 89, records: expect.any(Array) });
      const bytes = create();
      for (let index = 0; index < 600; index += 1) {
        bytes.onEvent({
          event: "sessions.changed",
          seq: index,
          payload: {
            sessionKey: "fixture-session",
            sessionId: "fixture-id",
            agentId: "fixture-agent",
            reason: "activity-summary",
            activitySummary: {
              state: "unavailable",
              updatedAt: 1_790_035_200_000,
              text: "ignored",
            },
          },
        });
      }
      const byteBounded = bytes.finish();
      expect(byteBounded.records.length).toBeLessThan(byteBounded.limits.records);
      expect(byteBounded.bytes).toBeLessThanOrEqual(byteBounded.limits.bytes);
      expect(byteBounded.dropped).toBeGreaterThan(0);
    });

    it("keeps readiness output internal and prevents diagnostic failure-tail leakage", async () => {
      const capture = create();
      const child = spawn(testNodeExecPath, [
        "-e",
        'console.log("startup trace: sidecars.ready synthetic-private-value"); console.error("synthetic-private-value");',
      ]);
      const output = testing.captureChildOutput(child, capture.onOutput);
      await once(child, "close");
      expect(output.readOutput()).toContain("startup trace: sidecars.ready");
      const failure = testing.formatRunFailure(
        new Error("nested synthetic-private-value"),
        output,
        { readOutput: () => "mock synthetic-private-value" },
      );
      expect(failure).not.toContain("synthetic-private-value");
      expect(failure).toContain("raw output omitted");
    });

    it("omits private paths when diagnostic startup fails before a child exists", async () => {
      await withTempDir("gateway-recap-failure-", async (root) => {
        const output = path.join(root, "report.json");
        const result = spawnSync(
          testNodeExecPath,
          [
            "scripts/bench-gateway-concurrency.ts",
            "--activity-summary-diagnostics",
            "--entry",
            "/private/fixture/diagnostic-secret/entry.js",
            "--gateway-runtime",
            "/private/fixture/runtime-secret/bun",
            "--output",
            output,
            "--json",
          ],
          { encoding: "utf8", env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root } },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Activity-summary diagnostic benchmark failed");
        expect(result.stderr).toContain("[bench-gateway-concurrency] FAILED (exit 1)");
        const written = await readFile(output, "utf8");
        expect(JSON.parse(result.stdout)).toEqual(JSON.parse(written));
        expect(JSON.parse(written)).toMatchObject({
          mode: "mock-activity-summary-diagnostics",
          gatewayRuntime: "[omitted in activity-summary diagnostics mode]",
          runs: [],
          failedAttempt: { status: "failure", cleanup: { rootRemoved: true } },
        });
        expect(`${written}${result.stdout}${result.stderr}`).not.toContain("diagnostic-secret");
        expect(`${written}${result.stdout}${result.stderr}`).not.toContain("runtime-secret");
      });
    });

    it("observes the existing probe response without another RPC or request-shape change", async () => {
      const order: string[] = [];
      const server = createHttpServer((req, res) => {
        order.push(req.url!);
        res.end(req.url === "/readyz" ? "{}" : "<html></html>");
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      assert(address && typeof address !== "string");
      const capture = create();
      try {
        const sample = await testing.sampleGateway({
          deadlineAt: performance.now() + 5000,
          runStartedAt: performance.now(),
          port: address.port,
          activitySummaryDiagnostics: capture,
          rpc: async <T>(method: string, params: unknown) => {
            order.push(method);
            expect(params).toEqual({});
            return { sessions: [{ key: "fixture-session" }] } as T;
          },
        });
        expect(order.toSorted()).toEqual(["/", "/readyz", "sessions.list"]);
        expect(sample.sessionsList.ok).toBe(true);
        expect(capture.finish().records).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ source: "probe", summaryPresent: false, state: null }),
          ]),
        );
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });
  });

  it("scrubs an echoed live key at the child-output error and JSON boundaries", () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-live-key-for-test");
    try {
      const error = testing.formatRunFailure(
        new Error("synthetic-live-key-for-test"),
        {
          readOutput: () => "provider echoed synthetic-live-key-for-test",
          readStderrTail: () => "synthetic-live-key-for-test",
        },
        { readOutput: () => "" },
      );
      expect(redactLiveBenchmarkText(error)).not.toContain("synthetic-live-key-for-test");
      expect(redactLiveBenchmarkText(JSON.stringify({ error }))).toContain("[REDACTED]");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function liveTerminal(runId: string) {
    return {
      runId,
      status: "ok",
      terminalReply: { disposition: "visible", text: "LIVE_GATEWAY_OK_1" },
      terminalReceipt: {
        runId,
        sessionId: "live-session",
        turnId: "live-turn",
        requested: { provider: "openai", model: LIVE_GATEWAY_MODEL_ID },
        effective: {
          provider: "openai",
          model: LIVE_GATEWAY_MODEL_ID,
          responseModel: LIVE_GATEWAY_MODEL_ID,
        },
        terminalDisposition: "visible",
        successfulToolNames: [],
        rerouted: false,
      },
    };
  }

  it("rejects a missing live receipt through the shared turn entry point", async () => {
    const live = createLiveGatewayEvidence(["main"], 1);
    const accounting = { launched: 0, terminalOk: 0, verified: 0 };
    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      const request = params as { idempotencyKey: string; runId: string };
      if (method === "agent") {
        return { status: "accepted", runId: request.idempotencyKey } as T;
      }
      return { ...liveTerminal(request.runId), terminalReceipt: undefined } as T;
    };
    await expect(
      testing.runTurn(rpc, 0, performance.now() + 1000, false, { live, accounting }),
    ).rejects.toThrow("Live terminal");
    expect(accounting).toEqual({ launched: 1, terminalOk: 1, verified: 0 });
    expect(live.snapshot().turns[0]?.terminalVerified).toBe(false);
  });

  it("requires streamed, terminal, history, and persisted live evidence", async () => {
    await withTempDir("gateway-live-evidence-", async (root) => {
      const live = createLiveGatewayEvidence(["main"], 1);
      const accounting = { launched: 0, terminalOk: 0, verified: 0 };
      const message = { role: "assistant", content: [{ type: "text", text: "LIVE_GATEWAY_OK_1" }] };
      const rpc = async <T>(method: string, params: unknown): Promise<T> => {
        const request = params as { idempotencyKey: string; runId: string };
        if (method === "agent") {
          live.onEvent({
            event: "agent",
            payload: {
              runId: request.idempotencyKey,
              stream: "assistant",
              data: { delta: "LIVE_GATEWAY_OK_1" },
            },
          });
          live.onEvent({
            event: "chat",
            payload: { runId: request.idempotencyKey, state: "final", message },
          });
          return { status: "accepted", runId: request.idempotencyKey } as T;
        }
        if (method === "agent.wait") {
          return liveTerminal(request.runId) as T;
        }
        if (method === "chat.history") {
          return { sessionId: "live-session", messages: [message] } as T;
        }
        throw new Error(`Unexpected RPC ${method}`);
      };
      await testing.runTurn(rpc, 0, performance.now() + 1000, false, { live, accounting });
      await live.captureHistories(rpc);
      const agentDir = path.join(root, "state", "agents", "main", "agent");
      await mkdir(agentDir, { recursive: true });
      const database = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
      try {
        database.exec(
          "CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT)",
        );
        expect(live.finish(root).passed).toBe(false);
        database
          .prepare("INSERT INTO transcript_events VALUES (?, ?, ?)")
          .run("live-session", 1, JSON.stringify({ message }));
      } finally {
        database.close();
      }
      const proof = live.finish(root);
      expect(proof.passed).toBe(true);
      expect(proof.turns[0]).toMatchObject({
        historyMatches: 1,
        persistedMatches: 1,
        streamMatches: true,
        finalMatches: true,
      });
      live.onEvent({
        event: "chat",
        payload: { runId: proof.turns[0]?.runId, state: "final", message },
      });
      expect(live.finish(root).passed).toBe(false);
    });
  });

  it("partitions acknowledged ingress without attributing later selection events to the same phase", () => {
    expect(() => testing.parseMockRequests(undefined, 0, 1)).toThrow("identity");
    const snapshots = [0, 2, 5, 7, 15, 19].map((responses, index) => {
      const producer = {
        id: "mock-one",
        ingress: { responses, chatCompletions: 0, embeddings: index * 2, other: index },
        selections: { model: index, global: 0, automaticTool: 0, automaticText: index },
      };
      const snapshot = testing.parseMockRequests(producer, index * 10, index * 10 + 2);
      producer.ingress.responses += 1;
      producer.selections.model += 1;
      expect(snapshot.ingress.responses).toBe(responses);
      expect(snapshot.selections.model).toBe(index);
      return snapshot;
    });
    const result = testing.summarizeMockRequests(snapshots);
    expect(result.ingress).toEqual({
      startupAndWarmup: { responses: 2, chatCompletions: 0, embeddings: 2, other: 1 },
      setup: { responses: 3, chatCompletions: 0, embeddings: 2, other: 1 },
      agentWarmup: { responses: 2, chatCompletions: 0, embeddings: 2, other: 1 },
      loadBracket: { responses: 8, chatCompletions: 0, embeddings: 2, other: 1 },
      postLoad: { responses: 4, chatCompletions: 0, embeddings: 2, other: 1 },
      total: { responses: 19, chatCompletions: 0, embeddings: 10, other: 5 },
    });
    expect(result.selections).toEqual({ model: 5, global: 0, automaticTool: 0, automaticText: 5 });
    expect(() => testing.summarizeMockRequests(snapshots.slice(1))).toThrow("incomplete");
    const finalSnapshot = snapshots[5];
    assert(finalSnapshot);
    for (const change of [
      { id: "replacement" },
      { beforeMs: 0 },
      { ingress: { ...finalSnapshot.ingress, responses: 1 } },
      { selections: { ...finalSnapshot.selections, model: 0 } },
    ]) {
      expect(() =>
        testing.summarizeMockRequests([...snapshots.slice(0, 5), { ...finalSnapshot, ...change }]),
      ).toThrow("regressed");
    }
  });

  it.each([false, true])(
    "records tool events before or after final observation (delayed: %s)",
    async (delayed) => {
      const evidence = testing.createTurnEvidence(true);
      let runId = "";
      let emitToolEvents = () => {};
      const rpc = async <T>(method: string, params: unknown): Promise<T> => {
        if (method === "agent") {
          const turn = params as { idempotencyKey: string; sessionKey: string };
          runId = turn.idempotencyKey;
          emitToolEvents = () => {
            for (const phase of ["start", "result"]) {
              evidence.onEvent({
                event: "session.tool",
                payload: {
                  runId,
                  sessionKey: turn.sessionKey,
                  data: {
                    phase,
                    name: "exec",
                    toolCallId: "call",
                    isError: false,
                    result: {
                      details: {
                        status: "completed",
                        exitCode: 0,
                        aggregated: "openclaw-draft-proof\n",
                      },
                    },
                  },
                },
              });
            }
          };
          if (!delayed) {
            emitToolEvents();
          }
          return { runId, status: "ok" } as T;
        }
        evidence.onEvent({
          event: "session.observer",
          payload: {
            runId,
            sessionKey: "agent:main:test",
            assessment: "Synthetic benchmark observation is valid.",
          },
        });
        return {
          ...successfulTerminal(true),
          runId,
          terminalReceipt: { ...successfulTerminal(true).terminalReceipt, runId },
        } as T;
      };
      await testing.runTurn(rpc, 0, performance.now() + 10_000, true, {
        sessionKey: "agent:main:test",
        evidence,
      });
      if (delayed) {
        emitToolEvents();
      }
      expect(evidence.finish()).toEqual({ toolTurns: 1, observerModelDigestTurns: 1 });
      expect(() =>
        evidence.onEvent({
          event: "session.tool",
          payload: {
            runId,
            sessionKey: "agent:main:test",
            data: { phase: "result", name: "exec", toolCallId: "call" },
          },
        }),
      ).not.toThrow();
      expect(() => evidence.finish()).toThrow("duplicated");
    },
  );

  it("separates warmed lifecycle totals while retaining late warmup validation", async () => {
    const evidence = testing.createTurnEvidence(true);
    const runs: string[] = [];
    const sessionKey = "agent:main:phase-test";
    const toolResult = (runId: string) => ({
      event: "session.tool",
      payload: {
        runId,
        sessionKey,
        data: {
          phase: "result",
          name: "exec",
          toolCallId: runId,
          isError: false,
          result: {
            details: { status: "completed", exitCode: 0, aggregated: "openclaw-draft-proof" },
          },
        },
      },
    });
    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      if (method === "agent") {
        const runId = (params as { idempotencyKey: string }).idempotencyKey;
        runs.push(runId);
        evidence.onEvent({
          event: "session.tool",
          payload: {
            runId,
            sessionKey,
            data: { phase: "start", name: "exec", toolCallId: runId },
          },
        });
        evidence.onEvent(toolResult(runId));
        evidence.onEvent({
          event: "session.observer",
          payload: {
            runId,
            sessionKey,
            assessment: "Synthetic benchmark observation is valid.",
          },
        });
        return { runId, status: "ok" } as T;
      }
      const runId = (params as { runId: string }).runId;
      return {
        ...successfulTerminal(true),
        runId,
        terminalReceipt: { ...successfulTerminal(true).terminalReceipt, runId },
      } as T;
    };
    for (const warmup of [true, false]) {
      await testing.runTurn(rpc, 0, performance.now() + 10_000, true, {
        sessionKey,
        evidence,
        warmup,
      });
    }
    expect(evidence.finish()).toEqual({ toolTurns: 1, observerModelDigestTurns: 1 });
    expect(evidence.finish("warmup")).toEqual({ toolTurns: 1, observerModelDigestTurns: 1 });
    evidence.onEvent(toolResult(runs[0]!));
    expect(() => evidence.finish()).toThrow("duplicated");
    expect(() => evidence.finish("warmup")).toThrow("duplicated");
  });

  it.each([{ disposition: "visible", text: "wrong" }])(
    "rejects absent or incorrect final reply evidence",
    (reply) => {
      const evidence = testing.createTurnEvidence(true);
      evidence.register("run", "session");
      expect(() => evidence.complete("run", reply)).toThrow("visible final");
      expect(() => evidence.finish()).toThrow();
    },
  );

  it("rejects a changed Gateway CPU entitlement during measurement", () => {
    const before = {
      pid: 1,
      atMonotonicMicros: 1,
      process: { user: 0, system: 0 },
      mainThread: { user: 0, system: 0 },
      cpuEnvironment: { availableParallelism: 2, affinity: "0-1" },
    };
    expect(() =>
      measureGatewayCpuUsage(before, {
        ...before,
        atMonotonicMicros: 2,
        cpuEnvironment: { availableParallelism: 32, affinity: "0-31" },
      }),
    ).toThrow("changed during measurement");
  });

  it("classifies clipped utility requests before quoted turn markers and retains unbound continuations", () => {
    const recap = summarizeMockInferenceRequest({
      instructions: "Write an Activity recap for someone scanning their tasks: what was done here",
      input: [{ role: "user", content: "benchmark stream 1." }],
    });
    expect(recap).toMatchObject({ purpose: "activity-recap" });
    expect(recap.turnIndex).toBeUndefined();
    const continuation = summarizeMockInferenceRequest({
      previous_response_id: "mock-response",
      input: [{ type: "function_call_output", output: "done" }],
    });
    expect(continuation).toMatchObject({
      purpose: "other",
      hasToolOutput: true,
      hasPreviousResponse: true,
    });
    const records = [recap, continuation].map((inferenceFacts, index) =>
      JSON.stringify({
        seq: index + 1,
        method: "POST",
        path: "/v1/responses",
        body: { truncated: true, byteLength: 300_000 },
        requestBytes: 300_000,
        inferenceFacts,
      }),
    );
    expect(testing.summarizeProviderRequests(records, 0, 2)).toMatchObject({
      load: { inference: 2, requestBytes: 600_000, unknownRequestBytes: 0 },
      loadPurposes: { "activity-recap": 1, other: 1 },
      loadTurns: [],
      unboundLoadInference: 2,
      unclassifiedLoadInference: 1,
      loadContinuations: { withPreviousResponse: 1, withToolOutput: 1, unboundToolOutput: 1 },
    });
    expect(
      summarizeMockInferenceRequest({
        messages: [
          {
            role: "system",
            content:
              "You judge the trajectory of a running AI agent session for an operator status surface.",
          },
          { role: "user", content: "benchmark stream 2." },
        ],
      }).purpose,
    ).toBe("session-observer");
  });

  it("binds Responses continuations through runtime context to the newest ordinary user", () => {
    for (const text of [
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nQuoted benchmark stream 99.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      "OpenClaw runtime context:\nQuoted benchmark stream 99.\nEnd OpenClaw runtime context.",
    ]) {
      for (const content of [text, [{ type: "input_text", text }]]) {
        const runtimeContext = { type: "message", role: "user", content };
        const input = [
          { role: "user", content: "benchmark stream 1." },
          { role: "assistant", content: "old answer" },
          {
            role: "user",
            content: [{ type: "input_text", text: "benchmark warmup tool stream 2." }],
          },
          runtimeContext,
          { type: "function_call_output", output: "done" },
        ];
        for (const turns of [input, [...input, runtimeContext]]) {
          expect(summarizeMockInferenceRequest({ input: turns })).toMatchObject({
            purpose: "benchmark-turn",
            benchmarkPhase: "warmup",
            turnIndex: 2,
            hasToolOutput: true,
          });
        }
        for (const boundaryContent of [
          "an ordinary newer request",
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nan incomplete carrier",
          "ordinary prefix\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\ncontext\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
          "OpenClaw runtime context:\nan incomplete carrier",
          "ordinary prefix\nOpenClaw runtime context:\ncontext\nEnd OpenClaw runtime context.",
          "OpenClaw runtime context:\ncontext\nEnd OpenClaw runtime context.\nordinary suffix",
        ]) {
          const facts = summarizeMockInferenceRequest({
            input: [...input, { role: "user", content: boundaryContent }, runtimeContext],
          });
          expect(facts.purpose).toBe("other");
          expect(facts.turnIndex).toBeUndefined();
          expect(facts.hasToolOutput).toBe(false);
        }
      }
    }
  });

  it.each([
    {
      name: "same-process warmup markers",
      records: [
        { input: [{ role: "user", content: "benchmark warmup stream 1." }] },
        {
          input: [{ role: "user", content: [{ type: "input_text", text: "benchmark stream 1." }] }],
        },
      ].map((body) => ({
        body: JSON.stringify(body),
        inferenceFacts: summarizeMockInferenceRequest(body),
      })),
      before: 1,
      after: 2,
      warmup: { beforeOrdinal: 0, afterOrdinal: 1 },
      expected: {
        setup: { inference: 0 },
        warmup: { inference: 1, byPurpose: { "benchmark-turn": 1 } },
        load: { inference: 1 },
        loadTurns: [{ turnIndex: 1, withoutToolOutput: 1, withToolOutput: 0 }],
      },
    },
    {
      name: "setup, embeddings, and timed model rounds",
      records: [
        { path: "/v1/responses", body: { input: [] } },
        { path: "/v1/embeddings", body: { input: "seeded transcript" } },
        {
          path: "/v1/responses",
          body: { input: [{ role: "user", content: "benchmark tool stream 1." }] },
        },
        {
          path: "/v1/responses",
          body: {
            input: [
              { role: "user", content: "benchmark tool stream 1." },
              { type: "function_call_output", output: "ok" },
            ],
          },
        },
        { path: "/v1/responses", body: { input: [{ role: "user", content: "background work" }] } },
      ].map(({ path: endpoint, body }) => ({ path: endpoint, body: JSON.stringify(body) })),
      before: 2,
      after: 4,
      expected: {
        setup: {
          total: 2,
          inference: 1,
          byEndpoint: { "POST /v1/responses": 1, "POST /v1/embeddings": 1 },
        },
        load: { total: 2, inference: 2 },
        afterLoad: { total: 1, inference: 1 },
        loadTurns: [{ turnIndex: 1, withoutToolOutput: 1, withToolOutput: 1 }],
        unclassifiedLoadInference: 0,
      },
    },
    {
      name: "unclassifiable inference arrivals",
      records: [
        { truncated: true, byteLength: 300_000, preview: "bounded evidence" },
        "[unparseable request body redacted: 42 bytes]",
        JSON.stringify({ input: [{ role: "user" }] }),
      ].map((body) => ({ body })),
      before: 0,
      after: 3,
      expected: {
        load: { total: 3, inference: 3 },
        loadTurns: [],
        unclassifiedLoadInference: 3,
      },
    },
  ])(
    "partitions provider requests for $name",
    ({ records: inputs, before, after, warmup, expected }) => {
      const records = inputs.map((record, index) =>
        JSON.stringify({
          method: "POST",
          path: "/v1/responses",
          seq: index + 1,
          ...record,
        }),
      );
      expect(testing.summarizeProviderRequests(records, before, after, warmup)).toMatchObject(
        expected,
      );
      if (warmup) {
        expect(() =>
          testing.summarizeProviderRequests(records, before, after, { ...warmup, afterOrdinal: 2 }),
        ).toThrow("warmup snapshots");
      } else if (before > 0) {
        expect(() => testing.summarizeProviderRequests(records.slice(1), before, after)).toThrow(
          "missing or repeated ordinal",
        );
        expect(() => testing.summarizeProviderRequests(records, after, before)).toThrow(
          "out of order",
        );
      }
    },
  );

  it.each([
    {
      name: "zero",
      fields: { externalBytes: 0, arrayBuffersBytes: 0 },
      expected: { externalMb: 0, arrayBuffersMb: 0 },
    },
  ])("preserves $name optional Gateway memory in MiB", async ({ fields, expected }) => {
    const rpc = vi.fn().mockResolvedValue({
      processMemory: {
        heapTotalBytes: 1_310_720,
        heapUsedBytes: 524_288,
        rssBytes: 3_145_728,
        ...fields,
      },
    });

    const sample = await readGatewayMemory(rpc, performance.now());

    expect(rpc).toHaveBeenCalledExactlyOnceWith("status", { includeChannelSummary: false });
    expect(sample).toEqual({
      atMs: expect.any(Number),
      heapTotalMb: 1.25,
      heapUsedMb: 0.5,
      rssMb: 3,
      ...expected,
    });
  });

  it("summarizes only observed optional memory values and complete growth pairs", () => {
    const memory = createBenchmarkRun().memory;
    const runs = [
      {
        before: { externalMb: 2, arrayBuffersMb: 1 },
        after: { externalMb: 5, arrayBuffersMb: 2 },
      },
      {
        before: { externalMb: 0, arrayBuffersMb: 0 },
        after: { externalMb: 0, arrayBuffersMb: 0 },
      },
      {
        before: { externalMb: 8, arrayBuffersMb: 3 },
        after: { externalMb: 6, arrayBuffersMb: 1.5 },
      },
      { before: { externalMb: 100 }, after: { arrayBuffersMb: 6 } },
      { before: { arrayBuffersMb: 8 }, after: { externalMb: 9 } },
      { before: {}, after: {} },
    ].map(({ before, after }) =>
      createBenchmarkRun({
        memory: {
          ...memory,
          before: { ...memory.before, ...before },
          after: { ...memory.after, ...after },
        },
      }),
    );

    expect(testing.summarizeRuns(runs)).toMatchObject({
      gatewayExternalMb: { count: 4, max: 9, p50: 5, p95: 9, p99: 9 },
      gatewayExternalGrowthMb: { count: 3, max: 3, p50: 0, p95: 3, p99: 3 },
      gatewayArrayBuffersMb: { count: 4, max: 6, p50: 1.5, p95: 6, p99: 6 },
      gatewayArrayBuffersGrowthMb: { count: 3, max: 1, p50: 0, p95: 1, p99: 1 },
    });
  });

  it("writes load CPU and collected allocations before child teardown, excluding startup", async () => {
    await withTempDir("gateway-heap-profile-", async (dir) => {
      const child = spawn(
        testNodeExecPath,
        [
          "--expose-gc",
          "--import",
          new URL("../../scripts/lib/gateway-bench-profile-preload.ts", import.meta.url).href,
          "--input-type=module",
          "--eval",
          `process.stdin.resume();
        function startupAllocations() {
          return Array.from({ length: 20000 }, (_, index) => Array(100).fill(index));
        }
        globalThis.startup = startupAllocations();
        globalThis.startup = null;
        gc();
        function loadAllocations() {
          return Array.from({ length: 20000 }, (_, index) => Array(100).fill(index));
        }
        function loadCpuWork() {
          const until = performance.now() + 250;
          while (performance.now() < until) {}
        }
        process.on("message", (message) => {
          if (message !== "allocate") return;
          loadCpuWork();
          globalThis.load = loadAllocations();
          globalThis.load = null;
          gc();
          gc();
          process.send("allocated");
        });
        process.send("ready");`,
        ],
        { stdio: ["pipe", "pipe", "pipe", "ipc"] },
      );
      const exited = once(child, "exit");
      try {
        const ready = await Promise.race([
          once(child, "message"),
          exited.then(() => {
            throw new Error("Heap profile fixture exited before ready");
          }),
        ]);
        expect(ready[0]).toBe("ready");
        const profilePath = `${dir}/load.heapprofile`;
        const cpuProfilePath = `${dir}/load.cpuprofile`;
        await controlGatewayProfile(child, "cpu", "start", cpuProfilePath);
        const allocated = once(child, "message");
        child.send("allocate");
        expect((await allocated)[0]).toBe("allocated");
        await controlGatewayProfile(child, "cpu", "stop", cpuProfilePath);
        await controlGatewayProfile(child, "heap", "start", profilePath);
        const heapAllocated = once(child, "message");
        child.send("allocate");
        expect((await heapAllocated)[0]).toBe("allocated");
        await controlGatewayProfile(child, "heap", "stop", profilePath);
        expect(child.exitCode).toBeNull();
        const cpuSummary = readGatewayCpuProfile(cpuProfilePath);
        expect(cpuSummary.sampleCount).toBeGreaterThan(0);
        const cpu: Profiler.Profile = JSON.parse(await readFile(cpuProfilePath, "utf8"));
        const functions = cpu.nodes.map((node) => node.callFrame.functionName);
        expect(functions).toContain("loadCpuWork");
        expect(functions).not.toContain("startupAllocations");
        const profile = readGatewayHeapProfile(profilePath);
        expect(profile.sampledAllocatedBytes).toBeGreaterThan(1_000_000);
        const stacks = profile.topAllocationSites.flatMap((site) => site.stack).join("\n");
        expect(stacks).toContain("loadAllocations");
        expect(stacks).not.toContain("startupAllocations");
      } finally {
        child.kill();
        await exited;
      }
    });
  });

  it("accepts a start barrier only for one reported fixed-duration mock run", () => {
    const controls = [
      ["--start-barrier", "/tmp/paired-release"],
      ["--output", "/tmp/paired-report.json"],
      ["--duration-ms", "600000"],
      ["--timeout-ms", "900000"],
      ["--runs", "1"],
      ["--warmup", "0"],
    ];
    expect(testing.parseOptions(controls.flat())).toMatchObject({
      startBarrier: "/tmp/paired-release",
      output: "/tmp/paired-report.json",
      durationMs: 600_000,
    });
    for (const omitted of ["--output", "--duration-ms"]) {
      expect(() =>
        testing.parseOptions(controls.filter(([flag]) => flag !== omitted).flat()),
      ).toThrow("--start-barrier requires");
    }
    for (const replacement of [
      ["--runs", "2"],
      ["--warmup", "1"],
      ["--provider", "openai"],
    ]) {
      expect(() =>
        testing.parseOptions([
          ...controls.filter(([flag]) => flag !== replacement[0]).flat(),
          ...replacement,
        ]),
      ).toThrow("Fixed-duration turns require");
    }
  });

  it("parses bounded mock and live benchmark controls without booting a gateway", () => {
    expect(testing.parseOptions([])).toMatchObject({
      gatewayRuntime: process.execPath,
      postgres: false,
      provider: "mock",
      turnsPerSession: 1,
      agentCount: 1,
      diagnosticsTimeline: true,
      probeRounds: undefined,
    });
    expect(testing.parseOptions(["--postgres"]).postgres).toBe(true);
    expect(
      testing.parseOptions([
        "--gateway-runtime",
        "/tmp/bun",
        "--gateway-cpus",
        "0,1",
        "--agent-warmup-turns",
        "1",
      ]),
    ).toMatchObject({ gatewayRuntime: "/tmp/bun", gatewayCpus: "0,1", agentWarmupTurns: 1 });
    const controls = [
      ["concurrency", "12", "concurrency", 12],
      ["probe-rounds", "20", "probeRounds", 20],
    ] as const;
    expect(
      testing.parseOptions([
        ...controls.flatMap(([flag, value]) => [`--${flag}`, value]),
        "--control-plane",
        "--tool-events",
        "--no-diagnostics-timeline",
        "--visible-observer",
        "--workspace-fanout",
        "--json",
      ]),
    ).toMatchObject({
      ...Object.fromEntries(controls.map((control) => [control[2], control[3]])),
      controlPlane: true,
      toolEvents: true,
      diagnosticsTimeline: false,
      visibleObserver: true,
      workspaceFanout: true,
      json: true,
    });
    const liveArgs = ["--provider", "openai", "--runs", "1", "--warmup", "0", "--concurrency", "1"];
    expect(
      testing.parseOptions([...liveArgs, "--load-cpu-prof-dir", "/tmp/profiles"]).provider,
    ).toBe("openai");
    for (const extra of [
      ["--tool-events"],
      ["--agent-warmup-turns", "1"],
      ["--stream-chunk-delay-ms", "1"],
      ["--heap-prof-dir", "/tmp/heap"],
    ]) {
      expect(() => testing.parseOptions([...liveArgs, ...extra])).toThrow("OpenAI requires");
    }
    for (const [args, error] of [
      [["--gateway-runtime", "bun\0"], "--gateway-runtime"],
      [["--agent-warmup-turns", "11"], "--agent-warmup-turns"],
      [["--gateway-cpus", "0-1"], "--gateway-cpus"],
      [["--provider", "other"], "--provider"],
      [
        ["--load-cpu-prof-dir", "/tmp/cpu", "--heap-prof-dir", "/tmp/heap"],
        "--load-cpu-prof-dir and --heap-prof-dir require separate benchmark runs",
      ],
      [["--concurrency", "65"], "--concurrency must be at most 64"],
      ...["0", "1.5", "129"].map((value) => [["--agent-count", value], "--agent-count"] as const),
      [["--agent-count", "9"], "--agent-count must not exceed the total session count"],
      [["--turns-per-session", "0"], "--turns-per-session"],
      [["--turns-per-session", "101"], "--turns-per-session must be at most 100"],
      [["--runs", "2", "--runs", "3"], "--runs was provided more than once"],
      [["--wat"], "Unknown argument: --wat"],
      [["--plugin-count", "101"], "--plugin-count must be at most 100"],
      [["--session-count", "10001"], "--session-count must be at most 10000"],
      [["--history-burst", "33"], "--history-burst must be at most 32"],
      [["--session-updates", "100001"], "--session-updates must be at most 100000"],
      [["--probe-rounds", "0"], undefined],
      [["--probe-rounds", "2049"], "--probe-rounds must be at most 2048"],
      [
        ["--probe-rounds", "205", "--history-clients", "2", "--history-burst", "5"],
        "fixed history workload must not exceed 2048 requests per run",
      ],
      [["--session-count", "10000", "--history-messages", "500"], "synthetic history"],
      [
        ["--session-count", "1000", "--history-messages", "10", "--history-message-chars", "65536"],
        "synthetic history",
      ],
    ] as const) {
      expect(() => testing.parseOptions([...args])).toThrow(error);
    }
    for (const [args, expected] of [
      [["--agent-count", "128", "--session-count", "1000"], { agentCount: 128 }],
      [["--session-count", "10000"], { sessionCount: 10_000 }],
      [
        ["--load-cpu-prof-dir", "/tmp/gateway-load-cpu-profiles"],
        { loadCpuProfDir: "/tmp/gateway-load-cpu-profiles" },
      ],
    ] as const) {
      expect(testing.parseOptions([...args])).toMatchObject(expected);
    }
  });

  it.each([
    { values: [18, 22], total: 40, summary: { count: 2, max: 22, p50: 18, p95: 22, p99: 22 } },
  ])(
    "summarizes scan durations $values with nearest-rank percentiles",
    ({ values, total, summary }) => {
      expect(
        testing.summarizePluginMetadataScans([
          ...values.map((durationMs) => ({ durationMs, name: "plugins.metadata.scan" })),
          { durationMs: 9, name: "plugins.metadata.freeze" },
        ]),
      ).toEqual({ count: values.length, durationMs: summary, totalDurationMs: total });
    },
  );

  it("rejects incomplete timelines and counts load spans by emission time", async () => {
    await withTempDir("openclaw-concurrency-timeline-", async (root) => {
      const file = `${root}/timeline.jsonl`;
      expect(() => testing.readDiagnosticsTimelineSpans(file)).toThrow();
      await writeFile(file, "");
      expect(() => testing.readDiagnosticsTimelineSpans(file)).toThrow();
      await writeFile(file, '{"type":"span.end","name":"plugins.metadata.scan"');
      expect(() => testing.readDiagnosticsTimelineSpans(file)).toThrow();
      const spans = [999, 1_000, 1_500, 2_000, 2_001].map((timestamp) => ({
        schemaVersion: "openclaw.diagnostics.v1",
        type: "span.end",
        name: "plugins.metadata.scan",
        durationMs: 10,
        timestamp: new Date(timestamp).toISOString(),
      }));
      await writeFile(file, spans.map((span) => JSON.stringify(span)).join("\n") + "\n");

      expect(
        testing.summarizePluginMetadataScans(
          testing.readDiagnosticsTimelineSpans(file, { from: 1_000, through: 2_000 }),
        ),
      ).toMatchObject({ count: 3, totalDurationMs: 30 });
      await writeFile(file, JSON.stringify({ ...spans[0], timestamp: "invalid" }) + "\n");
      expect(() => testing.readDiagnosticsTimelineSpans(file)).toThrow("invalid diagnostics");
    });
  });

  it.each([
    ["readyz", "readyz"],
    ["controlUi", "Control UI"],
    ["sessionsList", "sessions.list"],
    ["history", "chat.history"],
    ["messageSubscriptionsDuringLoad", "sessions.messages.subscribe"],
    ["sessionUpdates", "sessions.patch"],
    ["controlPlane", "cron.status"],
  ] as const)("enforces the control budget for measured %s probes", (field, name) => {
    const options = testing.parseOptions(["--max-control-ms", "2000"]);
    const probe: BenchmarkRun["readyz"][number] = {
      atMs: 0,
      cpuCoreRatio: null,
      degraded: null,
      degradedSinceMs: null,
      delayP99Ms: null,
      delayMaxMs: null,
      error: null,
      latencyMs: 2_000,
      ok: true,
      status: 200,
      utilization: null,
    };
    const run = createBenchmarkRun(
      field === "controlPlane"
        ? { controlPlane: [Object.assign(probe, { method: name })] }
        : { [field]: [probe] },
    );
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([]);

    probe.latencyMs = field === "controlPlane" ? 2_001 : 2_576;
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([
      `Gateway ${name} probe exceeded 2000ms: ok=true latencyMs=${probe.latencyMs}.0 error=none`,
    ]);
    if (field === "controlPlane") {
      expect(testing.summarizeRuns([run], options).controlPlane[name]).toMatchObject({
        failedSamples: 0,
        latencyMs: { count: 1, max: 2001 },
      });
    }

    probe.latencyMs = 10;
    probe.ok = false;
    probe.error = "request failed";
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([
      `Gateway ${name} probe exceeded 2000ms: ok=false latencyMs=10.0 error=request failed`,
    ]);
    expect(testing.summarizeRuns([run]).budgetViolations).toEqual([]);
  });

  it("keeps setup probes outside the control budget and handshakes under their own budget", () => {
    const slowProbe = { atMs: 0, error: null, latencyMs: 5_000, ok: true };
    const slowReady = {
      ...slowProbe,
      cpuCoreRatio: null,
      degraded: null,
      degradedSinceMs: null,
      delayP99Ms: null,
      delayMaxMs: null,
      status: 200,
      utilization: null,
    };
    const run = createBenchmarkRun({
      freshConnection: slowProbe,
      messageSubscriptions: [slowProbe],
      probeWarmup: {
        durationMs: 10_000,
        samples: [{ controlUi: slowReady, readyz: slowReady, sessionsList: slowProbe }],
      },
      sessionSeedDurationMs: 10_000,
      setupDurationMs: 20_000,
      turnsDurationMs: 30_000,
    });
    const options = testing.parseOptions(["--max-control-ms", "2000"]);
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([]);
    options.maxHandshakeMs = 2_000;
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([
      "fresh Gateway connection exceeded 2000ms: ok=true latencyMs=5000.0 error=none",
    ]);
    run.freshConnection = { error: null, latencyMs: 2_000, ok: true };
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([]);
    run.freshConnection = { error: "unauthorized", latencyMs: 10, ok: false };
    expect(testing.summarizeRuns([run], options).budgetViolations).toEqual([
      "fresh Gateway connection exceeded 2000ms: ok=false latencyMs=10.0 error=unauthorized",
    ]);
  });

  it("bounds an accepted turn wait by its 2000 ms benchmark budget", async () => {
    const budgetMs = 2_000;
    const calls: Array<{ method: string; params: unknown; timeoutMs?: number }> = [];
    const rpc = async <T>(method: string, params: unknown, timeoutMs?: number): Promise<T> => {
      calls.push({ method, params, timeoutMs });
      return (
        method === "agent" ? { runId: "run-1", status: "accepted" } : { status: "timeout" }
      ) as T;
    };

    await expect(testing.runTurn(rpc, 0, performance.now() + budgetMs)).rejects.toThrow(
      "agent 1 did not complete",
    );

    const wait = calls.find((call) => call.method === "agent.wait");
    expect(wait?.params).toMatchObject({ runId: "run-1" });
    const serverTimeoutMs = (wait?.params as { timeoutMs?: unknown } | undefined)?.timeoutMs;
    expect(serverTimeoutMs).toBe(0);
    expect(wait?.timeoutMs).toEqual(expect.any(Number));
    expect(Number.isInteger(wait?.timeoutMs)).toBe(true);
    expect(wait?.timeoutMs).toBeGreaterThan(serverTimeoutMs as number);
    expect(wait?.timeoutMs).toBeLessThanOrEqual(budgetMs);
  });

  function successfulTerminal(toolEvents: boolean) {
    return {
      runId: "run-1",
      status: "ok",
      terminalReply: {
        disposition: "visible",
        text: toolEvents
          ? "OPENCLAW_E2E_DRAFTPROOF"
          : "OpenClaw gateway concurrency benchmark streaming response.",
      },
      terminalReceipt: {
        runId: "run-1",
        sessionId: "session-1",
        turnId: "turn-1",
        requested: { provider: "openai", model: "gpt-5.6-luna" },
        effective: {
          provider: "openai",
          model: "gpt-5.6-luna",
          responseModel: "gpt-5.6-luna",
        },
        terminalDisposition: "visible",
        successfulToolNames: toolEvents ? ["exec"] : [],
        rerouted: false,
      },
    };
  }

  it.each([{ initialStatus: "ok", toolEvents: false }])(
    "verifies terminal evidence after initial $initialStatus (tools: $toolEvents)",
    async ({ initialStatus, toolEvents }) => {
      const methods: string[] = [];
      const accounting = { launched: 0, terminalOk: 0, verified: 0 };
      const rpc = async <T>(method: string): Promise<T> => {
        methods.push(method);
        return (
          method === "agent"
            ? { status: initialStatus, runId: "run-1" }
            : successfulTerminal(toolEvents)
        ) as T;
      };
      await testing.runTurn(rpc, 0, performance.now() + 60_000, toolEvents, { accounting });
      expect(methods).toEqual(["agent", "agent.wait"]);
      expect(accounting).toEqual({ launched: 1, terminalOk: 1, verified: 1 });
    },
  );

  it.each([
    { name: "missing run identity", terminal: { runId: undefined, status: "ok" } },
    {
      name: "failed tool",
      terminal: {
        ...successfulTerminal(true),
        terminalReceipt: { ...successfulTerminal(true).terminalReceipt, successfulToolNames: [] },
      },
    },
  ])("does not count $name as verified work", async ({ terminal }) => {
    const accounting = { launched: 0, terminalOk: 0, verified: 0 };
    const rpc = async <T>(method: string): Promise<T> =>
      (method === "agent" ? { status: "accepted", runId: "run-1" } : terminal) as T;
    await expect(
      testing.runTurn(rpc, 0, performance.now() + 60_000, true, { accounting }),
    ).rejects.toThrow(
      terminal.runId !== "run-1"
        ? "agent.wait returned a different or missing benchmark run identity"
        : "terminal evidence failed",
    );
    expect(accounting).toEqual({ launched: 1, terminalOk: 1, verified: 0 });
  });

  it("advances parallel sessions independently while serializing their own turns", async () => {
    const starts: Array<{ sessionKey: string; idempotencyKey: string; message: string }> = [];
    const startedSessions: string[] = [];
    const createTurn = () => ({
      issued: createDeferred(),
      completed: createDeferred(),
    });
    const turns = [createTurn(), createTurn(), createTurn(), createTurn()] as const;
    const rpc = async <T>(method: string, params: unknown): Promise<T> => {
      if (method === "agent") {
        const request = params as (typeof starts)[number];
        starts.push(request);
        return { runId: request.idempotencyKey, status: "accepted" } as T;
      }
      const { runId } = params as { runId: string };
      const index = starts.findIndex((request) => request.idempotencyKey === runId);
      const turn = turns[index];
      if (!turn) {
        throw new Error(`Unexpected agent wait: ${runId}`);
      }
      turn.issued.resolve();
      await turn.completed.promise;
      return {
        runId,
        status: "ok",
        terminalReply: { disposition: "visible", text: "OPENCLAW_E2E_DRAFTPROOF" },
        terminalReceipt: {
          runId,
          sessionId: "session",
          turnId: runId,
          effective: { provider: "openai", model: "gpt-5.6-luna" },
          terminalDisposition: "visible",
          successfulToolNames: ["exec"],
          rerouted: false,
        },
      } as T;
    };
    const [fastSession, slowSession] = ["fast", "slow"].map((sessionKey, index) =>
      testing.runSessionTurns(rpc, index, performance.now() + 60_000, {
        onStarted: () => startedSessions.push(sessionKey),
        sessionKey,
        toolEvents: true,
        turnsPerSession: 2,
      }),
    );
    await Promise.all([turns[0].issued.promise, turns[1].issued.promise]);
    expect(starts.map((request) => request.sessionKey)).toEqual(["fast", "slow"]);

    turns[0].completed.resolve();
    await turns[2].issued.promise;
    expect(starts.map((request) => request.sessionKey)).toEqual(["fast", "slow", "fast"]);
    turns[2].completed.resolve();
    expect(await fastSession).toBe(2);
    expect(startedSessions).toEqual(["fast", "slow"]);

    turns[1].completed.resolve();
    await turns[3].issued.promise;
    turns[3].completed.resolve();
    expect(await slowSession).toBe(2);
    expect(starts.map((request) => request.sessionKey)).toEqual(["fast", "slow", "fast", "slow"]);
    expect(startedSessions).toEqual(["fast", "slow"]);
    expect(new Set(starts.map((request) => request.idempotencyKey)).size).toBe(4);
    expect(new Set(starts.map((request) => request.message)).size).toBe(4);
  });

  it("gives each fixed history client its full request budget despite different response times", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const requests: string[][] = [[], []];
    const finished: number[] = [];
    try {
      const jobs = requests.map((clientRequests, client) =>
        testing
          .runProbeRounds({
            rounds: 3,
            deadlineAt: performance.now() + 60_000,
            cadenceMs: 10,
            cadenceFrom: "completion",
            runFirst: false,
            shouldContinue: () => false,
            stopped: () => false,
            runRound: async (round) => {
              await Promise.all(
                Array.from({ length: 2 }, async (_, request) => {
                  clientRequests.push(`${round}:${request}`);
                  await new Promise<void>((resolve) => {
                    setTimeout(resolve, client * 50);
                  });
                }),
              );
            },
          })
          .then((count) => {
            finished.push(client);
            return count;
          }),
      );
      await vi.advanceTimersByTimeAsync(35);
      expect(finished).toEqual([0]);
      expect(requests.map((items) => items.length)).toEqual([6, 2]);
      await vi.runAllTimersAsync();
      expect(await Promise.all(jobs)).toEqual([3, 3]);
      expect(requests).toEqual([
        ["0:0", "0:1", "1:0", "1:1", "2:0", "2:1"],
        ["0:0", "0:1", "1:0", "1:1", "2:0", "2:1"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses the next fixed probe round when the load deadline is exhausted", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const issued: number[] = [];
    try {
      await expect(
        testing.runProbeRounds({
          rounds: 2,
          deadlineAt: 10,
          cadenceMs: 100,
          cadenceFrom: "start",
          runFirst: true,
          shouldContinue: () => true,
          stopped: () => false,
          runRound: async (round) => {
            issued.push(round);
            now = 11;
          },
        }),
      ).rejects.toThrow("benchmark timed out while pacing gateway probes");
      expect(issued).toEqual([0]);
    } finally {
      clock.mockRestore();
    }
  });

  it("preserves adaptive first-round behavior", async () => {
    const issued: number[] = [];
    expect(
      await testing.runProbeRounds({
        deadlineAt: performance.now() + 60_000,
        cadenceMs: 100,
        cadenceFrom: "start",
        runFirst: true,
        shouldContinue: () => false,
        stopped: () => false,
        runRound: async (round) => {
          issued.push(round);
        },
      }),
    ).toBe(1);
    expect(issued).toEqual([0]);
  });

  it("joins an admitted fixed round but issues no further work after teardown starts", async () => {
    const admitted = createDeferred();
    const release = createDeferred();
    let stopped = false;
    const issued: number[] = [];
    const job = testing.runProbeRounds({
      rounds: 10,
      deadlineAt: performance.now() + 60_000,
      cadenceMs: 100,
      cadenceFrom: "completion",
      runFirst: false,
      shouldContinue: () => true,
      stopped: () => stopped,
      runRound: async (round) => {
        issued.push(round);
        admitted.resolve();
        await release.promise;
      },
    });
    await admitted.promise;
    stopped = true;
    release.resolve();
    expect(await job).toBe(1);
    expect(issued).toEqual([0]);
  });

  it("gives every gateway sample a fresh pre-warmup timeout budget", async () => {
    const deadlines: number[] = [];
    const sample = createBenchmarkRun();

    const runs = await testing.runBenchmarkSamples({
      now: (() => {
        const values = [1_000, 9_000];
        return () => values.shift() ?? 9_000;
      })(),
      options: testing.parseOptions([
        "--runs",
        "1",
        "--warmup",
        "1",
        "--timeout-ms",
        "5000",
        "--agent-count",
        "8",
      ]),
      runSample: async ({ deadlineAt, agentCount, concurrency, sessionCount, turnsPerSession }) => {
        expect({ agentCount, concurrency, sessionCount, turnsPerSession }).toEqual({
          agentCount: 8,
          concurrency: 8,
          sessionCount: 0,
          turnsPerSession: 1,
        });
        deadlines.push(deadlineAt);
        return { status: "success", run: sample };
      },
    });

    expect(deadlines).toEqual([6_000, 14_000]);
    expect(runs).toEqual({ runs: [sample], warmupRuns: [sample] });
  });

  it.each(["warmup", "measured"] as const)(
    "retains completed attempts and stops after a failed %s sample",
    async (phase) => {
      const warmup = createBenchmarkRun({ durationMs: 1 });
      const measured = createBenchmarkRun({ durationMs: 2 });
      const failed = {
        status: "failure" as const,
        errors: [{ phase: "diagnostics" as const, error: "timeline was incomplete" }],
        partialRun: createBenchmarkRun({ durationMs: 3 }),
        cleanup: { rootRemoved: true },
      };
      const completed = phase === "warmup" ? [warmup] : [warmup, measured];
      let calls = 0;
      const result = await testing.runBenchmarkSamples({
        options: testing.parseOptions(["--runs", "3", "--warmup", phase === "warmup" ? "2" : "1"]),
        runSample: async () => {
          const run = completed[calls++];
          return run ? { status: "success", run } : failed;
        },
      });
      expect(result).toEqual({
        warmupRuns: [warmup],
        runs: phase === "warmup" ? [] : [measured],
        failedAttempt: { ...failed, phase, index: 2 },
      });
      expect(calls).toBe(completed.length + 1);
    },
  );

  it("preserves HTTP and RPC failures in baseline probe diagnostics", async () => {
    const probeOrder: string[] = [];
    const server = createHttpServer((req, res) => {
      probeOrder.push(req.url ?? "missing-url");
      res.statusCode = req.url === "/readyz" ? 503 : 200;
      res.end(req.url === "/readyz" ? '{"status":"starting"}' : "not html");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected HTTP test server address");
    }
    try {
      const sample = await testing.sampleGateway({
        deadlineAt: performance.now() + 5_000,
        port: address.port,
        rpc: async () => {
          probeOrder.push("sessions.list");
          throw new Error("sessions.list failed: unauthorized");
        },
        runStartedAt: performance.now(),
      });

      expect(probeOrder.toSorted()).toEqual(["/", "/readyz", "sessions.list"]);
      expect(sample.readyz).toMatchObject({ error: null, ok: false, status: 503 });
      expect(sample.controlUi).toMatchObject({
        error: "response body did not contain <html",
        ok: false,
        status: 200,
      });
      expect(sample.sessionsList).toMatchObject({
        error: "sessions.list failed: unauthorized",
        ok: false,
      });
      const unicodeSample = await testing.sampleGateway({
        deadlineAt: performance.now() + 5_000,
        port: address.port,
        rpc: async () => {
          throw new Error(`${"x".repeat(499)}😀`);
        },
        runStartedAt: performance.now(),
      });
      expect(unicodeSample.sessionsList.error).toBe("x".repeat(499));
      const failure = testing.formatRunFailure(
        new Error(testing.formatProbeFailure(sample)),
        {
          readOutput: () => "gateway output",
          readStderrTail: () => testing.tailLines("old\nfirst retained\nlast retained\n", 2),
        },
        { readOutput: () => "mock output" },
      );
      expect(failure).toMatch(
        /readyz: ok=false status=503 latencyMs=\d+\.\d error=none\n {2}sessionsList: ok=false status=n\/a latencyMs=\d+\.\d error="sessions\.list failed: unauthorized"\n {2}controlUi: ok=false status=200 latencyMs=\d+\.\d error="response body did not contain <html"/u,
      );
      expect(failure).toContain("gateway stderr tail:\nfirst retained\nlast retained");
      expect(failure).not.toContain("old");

      const healthySlow = {
        controlUi: { ...sample.controlUi, error: null, latencyMs: 200, ok: true },
        readyz: { ...sample.readyz, latencyMs: 200, ok: true, status: 200 },
        sessionsList: { ...sample.sessionsList, error: null, latencyMs: 200, ok: true },
      };
      const healthyFast = {
        controlUi: { ...healthySlow.controlUi, latencyMs: 10 },
        readyz: { ...healthySlow.readyz, degraded: true, latencyMs: 10 },
        sessionsList: { ...healthySlow.sessionsList, latencyMs: 10 },
      };
      const healthySettled = {
        ...healthyFast,
        readyz: { ...healthyFast.readyz, degraded: false },
      };
      const samples = [sample, healthySlow, healthyFast, healthySettled];
      const warmed = await testing.warmGatewayProbes({
        deadlineAt: performance.now() + 5_000,
        retryDelayMs: 0,
        sample: async () => samples.shift() ?? healthyFast,
        targetMs: 100,
      });
      expect(warmed.samples).toHaveLength(4);
    } finally {
      server.close();
    }
  });

  it("bounds trickled response bodies by the benchmark deadline", async () => {
    const sockets = new Set<Socket>();
    let bodyChunksSent = 0;
    let serverEndedResponse = false;
    const server = createRawServer((socket) => {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n ",
        );
        bodyChunksSent += 1;
        const interval = setInterval(() => {
          socket.write(" ");
          bodyChunksSent += 1;
        }, 10);
        const endTimer = setTimeout(() => {
          serverEndedResponse = true;
          socket.end();
        }, 500);
        socket.once("close", () => {
          clearInterval(interval);
          clearTimeout(endTimer);
        });
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected raw HTTP test server address");
    }

    const startedAt = performance.now();
    try {
      await expect(
        testing.requestHttp({
          accept: "application/json",
          deadlineAt: startedAt + 150,
          path: "/readyz",
          port: address.port,
        }),
      ).rejects.toThrow("/readyz request timed out");
      expect(bodyChunksSent).toBeGreaterThan(1);
      expect(serverEndedResponse).toBe(false);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("reuses one connection for sequential successful HTTP samples", async () => {
    let connectionCount = 0;
    const server = createHttpServer((request, response) => {
      response.setHeader(
        "content-type",
        request.url === "/readyz" ? "application/json" : "text/html",
      );
      response.end(request.url === "/readyz" ? '{"status":"ok"}' : "<html></html>");
    });
    server.on("connection", () => {
      connectionCount += 1;
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected HTTP test server address");
      }
      const deadlineAt = performance.now() + 5_000;

      await testing.requestHttp({
        accept: "application/json",
        deadlineAt,
        path: "/readyz",
        port: address.port,
      });
      await testing.requestHttp({
        accept: "text/html",
        deadlineAt,
        path: "/",
        port: address.port,
      });

      expect(connectionCount).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it.skipIf(process.platform !== "linux").each([
    ["protocol", "gateway/protocol/index.js"],
    ["mock", "ENOENT"],
    ["missing-taskset", "ENOENT"],
    ["non-executable-taskset", "EACCES"],
    ["gateway-exit", "gateway did not become ready"],
    ["live-gateway-exit", "gateway did not become ready"],
  ])("cleans up the real sample after %s startup failure", async (fault, expectedError) => {
    await withTempDir("gateway-startup-failure-", async (dir) => {
      const runtime = `${dir}/runtime`;
      const bin = `${dir}/bin`;
      const entry = `${dir}/entry.mjs`;
      const recordPath = `${dir}/mock.json`;
      const preload = `${dir}/capture-spawn.mjs`;
      const liveFailure = fault === "live-gateway-exit";
      const output = `${dir}/result.json`;
      const configProofPath = `${dir}/emitted-config.json`;
      await mkdir(`${dir}/gateway/protocol`, { recursive: true });
      await mkdir(runtime);
      await mkdir(bin);
      if (fault !== "protocol") {
        await writeFile(`${dir}/gateway/protocol/index.js`, "exports.PROTOCOL_VERSION = 3;\n");
      }
      await writeFile(
        entry,
        `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(configProofPath)}, readFileSync(process.env.OPENCLAW_CONFIG_PATH));
${liveFailure ? "console.error(process.env.OPENAI_API_KEY);" : ""}process.exit(23);\n`,
      );
      if (fault === "non-executable-taskset") {
        await writeFile(`${bin}/taskset`, "not executable\n", { mode: 0o600 });
      }
      await writeFile(
        preload,
        `import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const mock = args[0] === "scripts/e2e/mock-openai-server.mjs";
  const child = spawn(mock && ${JSON.stringify(fault === "mock")} ? ${JSON.stringify(`${bin}/missing-node`)} : command, args, options);
  if (mock) writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ pid: child.pid ?? null }));
  return child;
};
syncBuiltinESMExports();\n`,
      );
      let mockPid: number | null = null;
      const mockAlive = () => {
        if (mockPid === null) {
          return false;
        }
        try {
          process.kill(-mockPid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            return false;
          }
          throw error;
        }
      };
      try {
        const result = spawnSync(
          testNodeExecPath,
          [
            "--import",
            preload,
            "scripts/bench-gateway-concurrency.ts",
            "--entry",
            entry,
            "--concurrency",
            "1",
            "--runs",
            "1",
            "--warmup",
            "0",
            "--output",
            output,
            "--json",
            ...(liveFailure ? ["--provider", "openai"] : []),
            ...(fault.includes("taskset") ? ["--gateway-cpus", "0"] : []),
          ],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              PATH: bin,
              TMPDIR: runtime,
              TMP: runtime,
              TEMP: runtime,
              ...(liveFailure ? { OPENAI_API_KEY: "synthetic-live-startup-secret" } : {}),
            },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        if (liveFailure || fault === "protocol") {
          await expect(readFile(recordPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          mockPid = (JSON.parse(await readFile(recordPath, "utf8")) as { pid: number | null }).pid;
        }
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(expectedError);
        if (liveFailure) {
          const sidecar = await readFile(`${output}.failure.json`, "utf8");
          expect(JSON.parse(sidecar)).toMatchObject({
            mode: "live-openai-agent",
            status: "failed",
            liveProof: { requestedTurns: 1, turns: [] },
          });
          expect(sidecar).not.toContain("synthetic-live-startup-secret");
        }
        const written = await readFile(output, "utf8");
        const report = JSON.parse(written);
        expect(JSON.parse(result.stdout)).toEqual(report);
        expect(report).toMatchObject({
          mode: liveFailure ? "live-openai-agent" : "mock-streaming-agent",
          runs: [],
          warmupRuns: [],
          failedAttempt: {
            status: "failure",
            phase: "measured",
            index: 1,
            cleanup: { rootRemoved: true },
            errors: expect.arrayContaining([
              { phase: "workload", error: expect.stringContaining(expectedError) },
            ]),
          },
        });
        if (liveFailure) {
          expect(report.failedAttempt.partialRun.liveProof).toMatchObject({
            requestedTurns: 1,
            turns: [],
          });
          expect(`${written}${result.stdout}${result.stderr}`).not.toContain(
            "synthetic-live-startup-secret",
          );
        }
        if (fault === "protocol") {
          expect(report.failedAttempt.partialRun).toMatchObject({
            readyz: [],
            sessionsList: [],
            freshConnection: null,
            cpuUsage: null,
            memory: { before: null, after: null, peakRssMb: null },
            probeWarmup: { durationMs: null, samples: [] },
          });
          expect(report.failedAttempt.partialRun.gatewayProcess?.pid).toBeUndefined();
          expect(report.failedAttempt.mockProviderProcess?.pid).toBeUndefined();
        }
        if (fault === "gateway-exit" || liveFailure) {
          const config = JSON.parse(await readFile(configProofPath, "utf8"));
          expect(config.agents.defaults.maxConcurrent).toBe(1);
          if (liveFailure) {
            expect(Object.keys(config.agents.entries)).toEqual(["main"]);
            expect(config.models.providers.openai.apiKey).toEqual({
              source: "env",
              provider: "default",
              id: "OPENAI_API_KEY",
            });
            expect(config.models.providers.openai.baseUrl).toBe("https://api.openai.com/v1");
            expect(config.agents.defaults.model.primary).toBe(LIVE_GATEWAY_MODEL);
            expect(config.agents.defaults.utilityModel).toBe(LIVE_GATEWAY_MODEL);
            expect(config.agents.defaults.thinkingDefault).toBe("off");
            expect(config.agents.defaults.models[LIVE_GATEWAY_MODEL].params.maxTokens).toBe(128);
            expect(config.cron).toEqual({ enabled: false });
            expect(config.tools).toEqual({ deny: ["*"] });
          } else {
            expect(config.models.providers.openai.baseUrl).toMatch(
              /^http:\/\/127\.0\.0\.1:\d+\/v1$/u,
            );
            expect(config.agents.defaults.model.primary).toBe("openai/gpt-5.6-luna");
          }
        }
        expect(result.stderr).not.toContain("Unhandled 'error' event");
        expect(result.stderr.trim().split("\n").at(-1)).toBe(
          "[bench-gateway-concurrency] FAILED (exit 1)",
        );
        expect(mockAlive()).toBe(false);
        expect(await readdir(runtime)).toEqual([]);
      } finally {
        if (mockAlive()) {
          process.kill(-mockPid!, "SIGKILL");
          await vi.waitFor(() => expect(mockAlive()).toBe(false));
        }
      }
    });
  });

  it("isolates PostgreSQL runs with an env connection reference while keeping SQLite the default", async () => {
    await withTempDir("gateway-postgres-config-", async (root) => {
      const write = (postgres: boolean) => {
        const configPath = testing.buildConfig(root, 12345, 64, 0, 0, ["main"], "mock");
        if (postgres) {
          testing.configurePostgresBenchConfig(configPath);
        }
        return configPath;
      };
      const sqlite = JSON.parse(await readFile(write(false), "utf8"));
      expect(sqlite.database).toBeUndefined();
      const first = JSON.parse(await readFile(write(true), "utf8"));
      const second = JSON.parse(await readFile(write(true), "utf8"));
      expect(first.database).toEqual({
        engine: "postgres",
        postgres: {
          connection: {
            source: "env",
            provider: "default",
            id: "OPENCLAW_BENCH_POSTGRES_CONNECTION",
          },
          schemaPrefix: expect.stringMatching(/^[a-z_][a-z0-9_]{0,26}$/u),
        },
      });
      expect(second.database.postgres.schemaPrefix).not.toBe(first.database.postgres.schemaPrefix);
    });
  });

  it("loads the native TypeScript CLI for --help", () => {
    const result = spawnSync(testNodeExecPath, ["scripts/bench-gateway-concurrency.ts", "--help"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OpenClaw Gateway concurrency benchmark");
  });
});

it("cancels dispatch readiness promptly instead of waiting for a later ready event", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const interrupted = new Error("synthetic interruption");
    let reads = 0;
    const pending = testing
      .waitForGatewayDispatchReady(
        () => {
          controller.abort(interrupted);
          return ++reads === 1 ? "" : "startup trace: sidecars.ready ";
        },
        Infinity,
        controller.signal,
      )
      .then(
        () => false,
        () => true,
      );
    await vi.runAllTimersAsync();
    expect(await pending).toBe(true);
    expect(reads).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

describe("Stop benchmark options", () => {
  it("requires retained output for a separate diagnostic CPU capture", () => {
    expect(() => testing.parseOptions(["--stop-cpu-profile"])).toThrow();
    expect(() =>
      testing.parseOptions(["--stop-cancel", "--postgres", "--stop-cpu-profile"]),
    ).toThrow();
    expect(
      testing.parseOptions([
        "--stop-cancel",
        "--postgres",
        "--stop-cpu-profile",
        "--output",
        "/tmp/stop-profile.json",
      ]).stopCancellation,
    ).toEqual({ holdMs: 1750, warm: false, cpuProfile: true });
  });

  it("keeps ordinary benchmark defaults unchanged", () => {
    expect(testing.parseOptions([]).stopCancellation).toBeUndefined();
  });
  it("selects one fixed private PostgreSQL case", () => {
    expect(testing.parseOptions(["--stop-cancel", "--postgres"]).stopCancellation).toEqual({
      holdMs: 1750,
      warm: false,
    });
  });
  it("supports immediate release and an independently reported warmup", () => {
    expect(
      testing.parseOptions([
        "--stop-cancel",
        "--postgres",
        "--stop-hold-ms",
        "0",
        "--stop-cancel-warm",
      ]).stopCancellation,
    ).toEqual({ holdMs: 0, warm: true });
  });
  it.each([
    ["--stop-hold-ms", "1"],
    ["--stop-cancel-warm"],
    ["--stop-cancel"],
    ["--stop-cancel", "--postgres", "--runs", "2"],
    ["--stop-cancel", "--postgres", "--warmup", "1"],
    ["--stop-cancel", "--postgres", "--stop-hold-ms", "5001"],
    ["--stop-cancel", "--postgres", "--provider", "openai"],
    ["--stop-cancel", "--postgres", "--control-plane"],
  ])("rejects mixed or unbounded Stop inputs: %j", (...args) => {
    expect(() => testing.parseOptions(args)).toThrow();
  });
});

describe("Stop benchmark phase accounting", () => {
  const row = {
    queryid: "1",
    query: "SELECT private_payload FROM private_table",
    calls: 2,
    rows: 3,
    plan_ms: 1,
    exec_ms: 4,
  };
  const snapshot = () => normalizePostgresWork(123, "fixed-reset", 0, [row]);

  it("retains only structural counters and keeps overlapping layers non-additive", () => {
    const before = snapshot();
    const after = normalizePostgresWork(123, "fixed-reset", 0, [
      { ...row, calls: 3, rows: 5, plan_ms: 2, exec_ms: 7 },
      { queryid: "2", query: "COMMIT", calls: 1, rows: 0, plan_ms: 0, exec_ms: 1 },
      {
        queryid: "3",
        query: "SELECT pg_advisory_xact_lock(123)",
        calls: 1,
        rows: 1,
        plan_ms: 0,
        exec_ms: 5,
      },
    ]);
    const result = diffPostgresWork(before, after);
    expect(result).toEqual({
      statements: [
        { queryId: "1", kind: "read", calls: 1, rows: 2, planMs: 1, execMs: 3 },
        { queryId: "2", kind: "commit", calls: 1, rows: 0, planMs: 0, execMs: 1 },
        { queryId: "3", kind: "advisory", calls: 1, rows: 1, planMs: 0, execMs: 5 },
      ],
      coverage: { complete: false, missing: ["write"], scope: expect.any(String) },
      explicitCommitOnly: true,
      executionIncludesServerWaits: true,
      additiveAcrossLayers: false,
    });
    expect(JSON.stringify({ before, after, result })).not.toMatch(
      /private_payload|private_table|SELECT|COMMIT/,
    );
  });

  it.each([
    ["reset", { reset: "changed" }],
    ["role", { roleOid: 124 }],
    ["eviction", { dealloc: 1 }],
    ["disappeared", { statements: [] }],
    [
      "counter",
      {
        statements: [
          { queryId: "1", kind: "read" as const, calls: 1, rows: 3, planMs: 1, execMs: 4 },
        ],
      },
    ],
  ])("rejects incomplete statistics: %s", (_name, change) => {
    const before = snapshot();
    expect(() => diffPostgresWork(before, { ...before, ...change })).toThrow();
  });

  it("rejects malformed or duplicate statement counters", () => {
    for (const rows of [[row, row], [{ ...row, calls: -1 }], [{ ...row, exec_ms: Number.NaN }]]) {
      expect(() => normalizePostgresWork(123, "reset", 0, rows)).toThrow();
    }
  });

  function capture() {
    return {
      schemaVersion: 1,
      pid: 246,
      threadId: 0,
      isMainThread: true,
      dropped: 0,
      invalid: 0,
      sampleIntervalMs: 100,
      events: [
        { channel: "openclaw.agent-database.reservation", atMonotonicMicros: 150, queueWaitMs: 2 },
      ],
      resources: [
        {
          atMonotonicMicros: 100,
          cpu: { user: 20, system: 10 },
          mainThreadCpu: { user: 10, system: 5 },
          rssBytes: 200,
        },
        {
          atMonotonicMicros: 200,
          cpu: { user: 50, system: 20 },
          mainThreadCpu: { user: 30, system: 8 },
          rssBytes: 400,
        },
        {
          atMonotonicMicros: 300,
          cpu: { user: 60, system: 25 },
          mainThreadCpu: { user: 35, system: 10 },
          rssBytes: 350,
        },
      ],
    };
  }
  it("reports an enclosing sampled resource window, not exact critical-path costs", () => {
    expect(selectStopHostWindow(capture(), 246, 110, 210)).toMatchObject({
      events: [{ queueWaitMs: 2 }],
      cpuMicros: { user: 40, system: 15 },
      mainThreadCpuMicros: { user: 25, system: 5 },
      sampledPeakRssBytes: 400,
      enclosingSampleWindow: { begin: 100, end: 300 },
      requestedWindow: { begin: 110, end: 210 },
    });
  });
  it("distinguishes absent worker timing and wide resource brackets from coverage", () => {
    expect(selectStopHostWindow(capture(), 246, 110, 210).coverage).toMatchObject({
      complete: false,
      missing: ["openclaw.worker.task.queueMs"],
    });
    const both = capture();
    const input = {
      ...both,
      events: [
        ...both.events,
        { channel: "openclaw.worker.task", atMonotonicMicros: 160, queueMs: 0 },
      ],
    };
    expect(selectStopHostWindow(input, 246, 110, 210).coverage.complete).toBe(true);
    const wide = {
      ...input,
      resources: input.resources.map((point, index) =>
        Object.assign({}, point, { atMonotonicMicros: index * 300_000 }),
      ),
    };
    expect(selectStopHostWindow(wide, 246, 110, 210).coverage.missing).toContain(
      "resource-sampling-gap",
    );
  });
  it.each([
    ["pid", { pid: 247 }],
    ["worker", { threadId: 1 }],
    ["loss", { dropped: 1 }],
    ["invalid", { invalid: 1 }],
    ["interval", { sampleIntervalMs: 0 }],
    ["events", { events: [] }],
    ["resources", { resources: [] }],
  ])("rejects incomplete host capture: %s", (_name, change) => {
    expect(() => selectStopHostWindow({ ...capture(), ...change }, 246, 110, 210)).toThrow();
  });
  it("rejects missing or regressing resource counters", () => {
    const missing = capture();
    expect(() =>
      selectStopHostWindow(
        {
          ...missing,
          resources: missing.resources.map((r) => Object.assign({}, r, { mainThreadCpu: null })),
        },
        246,
        110,
        210,
      ),
    ).toThrow();
    const regressed = capture();
    regressed.resources[1]!.cpu.user = 1;
    expect(() => selectStopHostWindow(regressed, 246, 110, 210)).toThrow();
    expect(() => selectStopHostWindow(capture(), 246, 50, 210)).toThrow();
    expect(() => selectStopHostWindow(capture(), 246, 110, 400)).toThrow();
  });
});

it.skipIf(process.platform !== "linux")(
  "keys the exit capture to the observer's process birth",
  async () => {
    const root = await mkdtemp("/tmp/session-stop-");
    const directory = path.join(root, "observations");
    try {
      await mkdir(directory);
      const result = spawnSync(
        testNodeExecPath,
        [
          "--import",
          "./scripts/lib/gateway-bench-stop-observer.mts",
          "--input-type=module",
          "-e",
          'import { getProcessStartTime } from "./src/shared/pid-alive.ts"; console.log(JSON.stringify({ pid: process.pid, start: getProcessStartTime(process.pid) }));',
        ],
        {
          env: { ...process.env, NODE_OPTIONS: "", OPENCLAW_BENCH_STOP_OBSERVATIONS: directory },
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const { pid, start } = JSON.parse(result.stdout);
      expect(start).toBeGreaterThan(0);
      const capture = JSON.parse(
        await readFile(path.join(directory, `${pid}-${start}-0.json`), "utf8"),
      );
      expect(capture).toMatchObject({ pid, threadId: 0, isMainThread: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
it.skipIf(process.platform !== "linux")(
  "profiles nested workers once despite repeated preload imports",
  async () => {
    const root = await mkdtemp("/tmp/session-stop-");
    try {
      const result = spawnSync(testNodeExecPath, ["test/fixtures/bench-stop-profiling.mjs", root], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const captured = JSON.parse(result.stdout.trim());
      expect(captured.complete).toBe(true);
      expect(captured.joined).toBe(true);
      expect(
        captured.stopped.capture.workers.map((worker: { threadId: number }) => worker.threadId),
      ).toEqual(expect.arrayContaining([captured.ids.outer, captured.ids.inner]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

function testReleaseHolder(onRollback: () => Promise<void>) {
  const queries: StopQueryRecord[] = [];
  return {
    queries,
    async query(operation: string, sql: string) {
      expect([operation, sql]).toEqual(["release-holder", "ROLLBACK"]);
      const record: StopQueryRecord = {
        operation,
        connection: "holder",
        issuedAt: performance.now(),
        completedAt: 0,
        outcome: "pending",
        cleanup: false,
      };
      queries.push(record);
      await onRollback();
      record.outcome = "ok";
      record.completedAt = performance.now();
    },
  };
}

describe("Stop benchmark evidence validity", () => {
  it("reports missing counter and worker classes instead of measured zero", () => {
    const empty = normalizePostgresWork(1, "reset", 0, []);
    expect(diffPostgresWork(empty, empty).coverage).toMatchObject({
      complete: false,
      missing: ["read", "write", "advisory", "commit"],
    });
  });
  it("distinguishes a received refusal from timeout or disconnection", async () => {
    const positive = await observeStopReply(
      Promise.resolve({ ok: true, aborted: true, runIds: ["run"] }),
      "run",
    );
    expect(positive).toMatchObject({ kind: "positive", ok: true, receivedAt: expect.any(Number) });
    for (const request of [
      () => Promise.resolve({ ok: true, aborted: false, runIds: [] }),
      () => Promise.reject(new GatewayBenchResponseError("refused")),
    ]) {
      expect(await observeStopReply(request(), "run")).toMatchObject({
        kind: "negative",
        ok: false,
        receivedAt: expect.any(Number),
      });
    }
    for (const error of [new Error("timeout"), new Error("disconnected")]) {
      const result = await observeStopReply(Promise.reject(error), "run");
      expect(result).toMatchObject({ kind: "no-reply", ok: false, settledAt: expect.any(Number) });
      expect(result.receivedAt).toBeUndefined();
    }
  });
  it("waits for durable startup and keeps both query bounds", async () => {
    const reads: Array<{
      issuedAt: number;
      completedAt: number;
      matched: boolean;
      value?: string;
    }> = [];
    let invocation = 0;
    const value = await pollStopEvidence({
      read: async () => (++invocation === 1 ? "pending" : "run"),
      accepts: (row) => row === "run",
      reads,
      signal: new AbortController().signal,
      deadlineAt: performance.now() + 1_000,
    });
    expect(value).toBe("run");
    expect(reads.map((read) => read.matched)).toEqual([false, true]);
    for (const read of reads) {
      expect(read.completedAt).toBeGreaterThanOrEqual(read.issuedAt);
    }
    expect(reads[1]!.issuedAt).toBeGreaterThanOrEqual(reads[0]!.completedAt);
  });
  it("marks a baseline polling gap across release indeterminate", () => {
    const sparse = [
      { issuedAt: 1, completedAt: 3, matched: false },
      { issuedAt: 1800, completedAt: 1801, matched: true },
    ];
    expect(stopReadCoverage(sparse, 0, 1750).baselineCoverage).toBe("indeterminate");
    const covered = Array.from({ length: 88 }, (_, i) => ({
      issuedAt: 20 * i,
      completedAt: 20 * i + 2,
      matched: false,
    }));
    covered.push({ issuedAt: 1760, completedAt: 1762, matched: true });
    expect(stopReadCoverage(covered, 0, 1750)).toMatchObject({
      baselineCoverage: "covered-bound-only",
      lastNegativeBeforeRelease: { issuedAt: 1740 },
      commitObservationBounds: { after: 1740, by: 1762 },
      exactCommitTime: false,
    });
    expect(
      stopReadCoverage([{ issuedAt: 30, completedAt: 32, matched: true }], 0, 1750)
        .candidateVisibleBeforeRelease,
    ).toBe(true);
    expect(stopReadCoverage([], 0, 1750).baselineCoverage).toBe("indeterminate");
  });
  it("preserves injection failure and joins a pending observation", async () => {
    const group = new StopObservationGroup(new AbortController().signal);
    const pending = createDeferred();
    let joined = false;
    const injection = group.start("inject", async () => {
      throw new Error("original injection failure");
    });
    void group.start("pending-row", async () => {
      await pending.promise;
      joined = true;
    });
    await expect(injection).rejects.toThrow("original injection failure");
    expect(group.signal.aborted).toBe(true);
    let finished = false;
    const completion = group.settle().then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    pending.resolve();
    await completion;
    expect(joined).toBe(true);
    expect(group.failures[0]).toMatchObject({
      operation: "inject",
      error: expect.stringContaining("original injection failure"),
    });
  });
  it("releases on schedule independently of a pending diagnostic read", async () => {
    const read = createDeferred();
    let readSettled = false;
    const diagnostic = read.promise.then(() => {
      readSettled = true;
    });
    const timestamps: Record<string, number> = {};
    let released = false;
    await releaseStopLock({
      scheduledAt: performance.now(),
      signal: new AbortController().signal,
      timestamps,
      holder: testReleaseHolder(async () => {
        released = true;
      }),
    });
    expect(released).toBe(true);
    expect(readSettled).toBe(false);
    expect(timestamps.releaseCompleted).toBeGreaterThanOrEqual(timestamps.releaseIssued!);
    read.resolve();
    await diagnostic;
  });
  it.each([
    [undefined, 1, false, "setup"],
    [2, 1, false, "setup"],
    [2, 3, false, "observation"],
    [2, 4, true, "cleanup"],
  ] as const)("attributes provider close %s/%s/%s", (issue, at, cleanup, expected) => {
    expect(classifyStopProviderClose(issue, at, cleanup)).toBe(expected);
  });

  it("owns a PostgreSQL socket aborted before connection begins", async () => {
    const controller = new AbortController();
    const database = new StopDatabase(
      "postgresql://postgres@127.0.0.1:1/session_proof",
      "not-connected",
      controller.signal,
      performance.now() + 1000,
    );
    controller.abort(new Error("fixture cancelled before connect"));
    await expect(database.connect()).rejects.toThrow("fixture cancelled before connect");
    await database.close();
  });
  it("cancels a PostgreSQL handshake and joins the connection", async () => {
    const handshake = createDeferred<{ peer: Socket; closed: Promise<void> }>();
    const peers = new Set<Socket>();
    const server = createRawServer((peer) => {
      peers.add(peer);
      const closed = createDeferred();
      peer.once("close", () => {
        peers.delete(peer);
        closed.resolve();
      });
      peer.on("data", (chunk: Buffer) => {
        if (chunk.length > 0) {
          handshake.resolve({ peer, closed: closed.promise });
        }
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const controller = new AbortController();
    const deadlineAt = performance.now() + 1000;
    const deadline = AbortSignal.timeout(Math.max(0, Math.ceil(deadlineAt - performance.now())));
    const database = new StopDatabase(
      `postgresql://postgres@127.0.0.1:${address.port}/session_proof`,
      "test",
      controller.signal,
      deadlineAt,
    );
    try {
      const connection = database.connect();
      const { peer, closed } = await withinTest(
        awaitGateBeforeSettlement(
          handshake.promise,
          connection,
          "connected without a server reply",
        ),
        deadline,
      );
      expect(peer.destroyed).toBe(false);
      controller.abort();
      await withinTest(
        Promise.all([
          expect(connection).rejects.toThrow(/^Stop database invocation deadline$/),
          closed,
        ]),
        deadline,
      );
      expect(performance.now()).toBeLessThan(deadlineAt);
    } finally {
      for (const peer of peers) {
        peer.destroy();
      }
      try {
        await database.close();
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    }
  });
});

describe("Stop benchmark independent evidence", () => {
  it.each(["delayed", "lost"] as const)(
    "observes a durable append with a %s RPC reply",
    async (mode) => {
      const reply = createDeferred<{ messageId: string }>();
      const existing = { session_id: "session", event_id: "existing" };
      const added = { session_id: "session", event_id: "new" };
      const reads: StopRead<(typeof added)[]>[] = [];
      const append = observeIndependentStopAppend({
        sessionId: "session",
        before: [existing],
        read: async () => [existing, added],
        reply: reply.promise,
        reads,
        signal: new AbortController().signal,
        deadlineAt: performance.now() + 1000,
      });
      expect(await append.visible).toEqual([added]);
      expect(reads).toHaveLength(1);
      expect(reads[0]).toMatchObject({ matched: true, value: [added] });
      expect(reads[0]!.completedAt).toBeGreaterThanOrEqual(reads[0]!.issuedAt);
      if (mode === "lost") {
        const failure = expect(append.correlated).rejects.toThrow("reply lost");
        reply.reject(new Error("reply lost"));
        await failure;
        expect(reads[0]!.matched).toBe(true);
      } else {
        reply.resolve({ messageId: "new" });
        expect(await append.correlated).toBe("new");
      }
    },
  );

  it.each(["wrong-reply", "wrong-session", "multiple-new"] as const)(
    "rejects an uncorrelated append: %s",
    async (mode) => {
      const rows =
        mode === "multiple-new"
          ? [
              { session_id: "session", event_id: "one" },
              { session_id: "session", event_id: "two" },
            ]
          : [{ session_id: mode === "wrong-session" ? "other" : "session", event_id: "one" }];
      const append = observeIndependentStopAppend({
        sessionId: "session",
        before: [],
        read: async () => rows,
        reply: Promise.resolve({ messageId: mode === "wrong-reply" ? "wrong" : "one" }),
        reads: [],
        signal: new AbortController().signal,
        deadlineAt: performance.now() + 1000,
      });
      await expect(append.correlated).rejects.toThrow();
    },
  );

  it("selects the latest completed waiter read, not an earlier matching one", () => {
    const held = { issuedAt: 1, completedAt: 2, matched: true, value: ["waiter"] };
    const gone = { issuedAt: 3, completedAt: 4, matched: false, value: [] };
    const pending = { issuedAt: 5, completedAt: 0, matched: false };
    expect(latestCompletedStopRead([held, gone, pending], 6)).toBe(gone);
    const failed = { issuedAt: 5, completedAt: 6, matched: false, error: "read failed" };
    expect(latestCompletedStopRead([held, gone, failed], 7)).toBe(failed);
    expect(latestCompletedStopRead([held, gone], 3)).toBe(held);
    expect(latestCompletedStopRead([pending], 6)).toBeUndefined();
  });

  it.each([
    null,
    {},
    { ok: true, aborted: true, runIds: ["other"] },
    { ok: true, aborted: true, runIds: ["run", "other"] },
    { ok: true, aborted: true, runIds: ["run", "run"] },
    { ok: true, aborted: false, runIds: ["other"] },
    { ok: true, aborted: true, runIds: [] },
  ])("does not admit an invalid target response as a refusal: %j", async (response) => {
    expect(await observeStopReply(Promise.resolve(response), "run")).toMatchObject({
      kind: "invalid-response",
      ok: false,
      receivedAt: expect.any(Number),
    });
  });

  it.each([
    { ok: false, aborted: true, runIds: ["run"] },
    { aborted: true, runIds: ["run"] },
    { ok: false, aborted: false, runIds: [] },
    { aborted: false, runIds: [] },
    { ok: "true", aborted: true, runIds: ["run"] },
  ])("rejects a contradictory or missing Stop success marker: %j", async (response) => {
    expect(await observeStopReply(Promise.resolve(response), "run")).toMatchObject({
      kind: "invalid-response",
      ok: false,
      receivedAt: expect.any(Number),
    });
  });

  it("retains bounded Stop acknowledgment evidence without foreign payloads", async () => {
    for (const [payload, kind, ids] of [
      [{ ok: true, aborted: true, runIds: ["run"] }, "positive", ["run"]],
      [{ ok: true, aborted: false, runIds: [] }, "negative", []],
      [
        { ok: true, aborted: true, runIds: ["run", "foreign", "run"] },
        "invalid-response",
        ["run", null],
      ],
    ] as const) {
      const reply = await observeStopReply(
        Promise.resolve({ ...payload, privateText: "omit-me" }),
        "run",
      );
      expect(reply).toMatchObject({
        kind,
        received: {
          ok: true,
          aborted: payload.aborted,
          runIdCount: payload.runIds.length,
          runIds: ids,
        },
      });
      expect(JSON.stringify(reply)).not.toMatch(/foreign|omit-me/);
    }
    const dropped = await observeStopReply(Promise.reject(new Error("disconnected")), "run");
    expect(dropped).not.toHaveProperty("received");
  });

  const readyWarmup = () => ({
    failures: [],
    cleanupFailures: [],
    reply: { kind: "positive" as const, ok: true, settledAt: 1, receivedAt: 1 },
    postgres: { coverage: { complete: true } },
    host: { coverage: { complete: true } },
    timestamps: { releaseScheduled: 1000, releaseIssued: 1001, releaseCompleted: 1002 },
  });
  it("admits a fully attributed successful warmup", () => {
    expect(() => assertStopWarmupEvidence(readyWarmup())).not.toThrow();
  });
  it.each([
    { postgres: undefined },
    { postgres: { coverage: { complete: false } } },
    { host: undefined },
    { host: { coverage: { complete: false } } },
    { failures: ["setup failure"] },
    { cleanupFailures: ["cleanup failure"] },
    { reply: { kind: "invalid-response" as const, ok: false, settledAt: 1 } },
  ])("blocks the measured dispatch after an inadequate warmup: %j", (change) => {
    const measured = vi.fn();
    const continueRun = () => {
      assertStopWarmupEvidence({ ...readyWarmup(), ...change });
      measured();
    };
    expect(continueRun).toThrow();
    expect(measured).not.toHaveBeenCalled();
  });

  it.each(["schema-identity", "target-row", "statistics-snapshot"])(
    "retains partial SQL evidence after %s fails during setup",
    async (operation) => {
      const initial = new Error("original setup failure");
      const queries: StopQueryRecord[] = [];
      const record = vi.fn();
      await expect(
        withStopQueryEvidence({
          begin: 1,
          sources: [{ queries }],
          record,
          run: async () => {
            queries.push({
              connection: "observer",
              operation: "previous",
              issuedAt: 1,
              completedAt: 2,
              outcome: "ok",
              cleanup: false,
            });
            try {
              queries.push({
                connection: "observer",
                operation,
                issuedAt: 3,
                completedAt: 4,
                outcome: "error",
                cleanup: false,
              });
              throw initial;
            } finally {
              queries.push({
                connection: "holder",
                operation: "cleanup",
                issuedAt: 5,
                completedAt: 6,
                outcome: "ok",
                cleanup: true,
              });
            }
          },
        }),
      ).rejects.toBe(initial);
      expect(record).toHaveBeenCalledExactlyOnceWith({
        queryRecords: queries,
        queryScope: { begin: 1, end: expect.any(Number), description: expect.any(String) },
      });
    },
  );
});

it("keeps issued target polling bounded and alive after a lost injection reply", async () => {
  const invocation = new AbortController();
  const group = new StopObservationGroup(invocation.signal);
  const lost = createDeferred();
  const target = createDeferred();
  const reads: StopRead<boolean>[] = [];
  const injection = group.start("inject", () => lost.promise, { cancelPeersOnFailure: false });
  const observed = group.start("durable-terminal", () =>
    pollStopEvidence({
      read: async () => {
        await target.promise;
        return true;
      },
      accepts: Boolean,
      reads,
      signal: group.signal,
      deadlineAt: performance.now() + 1000,
    }),
  );
  lost.reject(new Error("injection reply lost"));
  try {
    await expect(injection).rejects.toThrow("injection reply lost");
    expect(group.signal.aborted).toBe(false);
  } finally {
    target.resolve();
    await group.settle();
  }
  await expect(observed).resolves.toBe(true);
  expect(reads).toHaveLength(1);
  expect(reads[0]?.matched).toBe(true);
  expect(group.failures).toEqual([{ operation: "inject", error: "Error: injection reply lost" }]);
  invocation.abort();
  expect(group.signal.aborted).toBe(true);
});

it.each([
  [undefined, 1000, 1000],
  [1000, undefined, 1000],
  [1000, 1000, undefined],
  [Number.NaN, 1000, 1000],
  [1000, Infinity, 1000],
  [1000, 1000, Number.NaN],
  [1000, 1251, 1252],
  [1000, 749, 750],
  [1000, 1000, 1251],
  [1000, 1000, 999],
])(
  "does not dispatch after invalid warmup release bounds %j",
  (releaseScheduled, releaseIssued, releaseCompleted) => {
    const dispatch = vi.fn();
    expect(() => {
      assertStopWarmupEvidence({
        failures: [],
        cleanupFailures: [],
        reply: { kind: "positive", ok: true, settledAt: 900 },
        postgres: { coverage: { complete: true } },
        host: { coverage: { complete: true } },
        timestamps: { releaseScheduled, releaseIssued, releaseCompleted },
      });
      dispatch();
    }).toThrow();
    expect(dispatch).not.toHaveBeenCalled();
  },
);
it.each([
  [-250, 0],
  [250, 250],
  [0, 250],
  [0, 0],
])("admits inclusive warmup release bounds %j", (issueDelay, ackDelay) => {
  expect(() =>
    assertStopWarmupEvidence({
      failures: [],
      cleanupFailures: [],
      reply: { kind: "positive", ok: true, settledAt: 900 },
      postgres: { coverage: { complete: true } },
      host: { coverage: { complete: true } },
      timestamps: {
        releaseScheduled: 1000,
        releaseIssued: 1000 + issueDelay,
        releaseCompleted: 1000 + issueDelay + ackDelay,
      },
    }),
  ).not.toThrow();
});

it.each([false, true])(
  "unwinds partially started Stop profiles before replying (cleanup failure: %s)",
  async (cleanupFails) => {
    await withTempDir("stop-profile-start-", async (directory) => {
      const release = createDeferred();
      using workerStart = vi
        .spyOn(GatewayBenchWorkerProfiler.prototype, "start")
        .mockRejectedValue(new Error("worker start refusal"));
      using workerStop = vi
        .spyOn(GatewayBenchWorkerProfiler.prototype, "stop")
        .mockImplementation(async () => {
          await release.promise;
          if (cleanupFails) {
            throw new Error("worker cleanup failure");
          }
        });
      using connected = vi.spyOn(Session.prototype, "connect");
      using posted = vi.spyOn(Session.prototype, "post");
      using disconnected = vi.spyOn(Session.prototype, "disconnect");
      const observer = createStopCpuProfileObserver(directory);
      const replyPath = path.join(directory, `${process.pid}.profile-reply.json`);
      await writeFile(
        path.join(directory, `${process.pid}.profile-request.json`),
        JSON.stringify({ sequence: 1, action: "start" }),
      );
      let done = false;
      const poll = observer.poll().finally(() => {
        done = true;
      });
      try {
        await expect.poll(() => workerStop.mock.calls.length > 0 || done).toBe(true);
        expect(workerStart).toHaveBeenCalledTimes(1);
        expect(workerStop).toHaveBeenCalledTimes(1);
        expect(done).toBe(false);
        await expect(readFile(replyPath)).rejects.toMatchObject({ code: "ENOENT" });
        release.resolve();
        await poll;
        const reply = JSON.parse(await readFile(replyPath, "utf8"));
        expect(reply).toMatchObject({ ok: false, sequence: 1 });
        expect(reply.error).toContain("worker start refusal");
        if (cleanupFails) {
          expect(reply.error).toContain("worker cleanup failure");
        }
        expect(
          posted.mock.calls.filter(
            ([method]: readonly [string, ...unknown[]]) => method === "Profiler.stop",
          ),
        ).toHaveLength(1);
        expect(disconnected).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
        await poll;
        for (const session of connected.mock.contexts) {
          assert(session instanceof Session);
          if (!disconnected.mock.contexts.includes(session)) {
            await session.post("Profiler.stop").catch(() => {});
            session.disconnect();
          }
        }
      }

      await writeFile(
        path.join(directory, `${process.pid}.profile-request.json`),
        JSON.stringify({ sequence: 2, action: "stop" }),
      );
      await observer.poll();
      expect(JSON.parse(await readFile(replyPath, "utf8"))).toMatchObject({
        ok: false,
        error: "CPU profile has not started",
      });
      expect(
        posted.mock.calls.filter(
          ([method]: readonly [string, ...unknown[]]) => method === "Profiler.stop",
        ),
      ).toHaveLength(1);
    });
  },
);

it("admits warmup from the release helper's completed acknowledgment", async () => {
  const timestamps: Record<string, number> = { releaseScheduled: performance.now() };
  const release = vi.fn(async () => {});
  await releaseStopLock({
    scheduledAt: timestamps.releaseScheduled!,
    signal: new AbortController().signal,
    timestamps,
    holder: testReleaseHolder(release),
  });
  expect(release).toHaveBeenCalledTimes(1);
  expect(() =>
    assertStopWarmupEvidence({
      failures: [],
      cleanupFailures: [],
      reply: { kind: "positive", ok: true, settledAt: 1 },
      postgres: { coverage: { complete: true } },
      host: { coverage: { complete: true } },
      timestamps,
    }),
  ).not.toThrow();
  expect(timestamps.releaseCompleted).toBeGreaterThanOrEqual(timestamps.releaseIssued!);
});

it.each([false, true])(
  "joins profile stop before replying (main failure: %s)",
  async (mainFails) => {
    await withTempDir("stop-profile-settlement-", async (directory) => {
      const release = createDeferred();
      using workerStart = vi
        .spyOn(GatewayBenchWorkerProfiler.prototype, "start")
        .mockResolvedValue();
      using workerStop = vi
        .spyOn(GatewayBenchWorkerProfiler.prototype, "stop")
        .mockImplementation(async () => {
          await release.promise;
          throw new Error("worker stop failure");
        });
      using connected = vi.spyOn(Session.prototype, "connect");
      using disconnected = vi.spyOn(Session.prototype, "disconnect");
      const observer = createStopCpuProfileObserver(directory);
      const requestPath = path.join(directory, `${process.pid}.profile-request.json`);
      const replyPath = path.join(directory, `${process.pid}.profile-reply.json`);
      await writeFile(requestPath, JSON.stringify({ sequence: 1, action: "start" }));
      await observer.poll();
      expect(JSON.parse(await readFile(replyPath, "utf8"))).toMatchObject({
        sequence: 1,
        ok: true,
      });
      expect(workerStart).toHaveBeenCalledTimes(1);
      const session = connected.mock.contexts[0];
      assert(session instanceof Session);
      if (mainFails) {
        session.disconnect();
      }
      const beforeDisconnects = disconnected.mock.calls.length;
      await writeFile(requestPath, JSON.stringify({ sequence: 2, action: "stop" }));
      let done = false;
      const poll = observer.poll().finally(() => {
        done = true;
      });
      try {
        await expect.poll(() => workerStop.mock.calls.length).toBe(1);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(done).toBe(false);
        expect(JSON.parse(await readFile(replyPath, "utf8"))).toMatchObject({ sequence: 1 });
        expect(disconnected).toHaveBeenCalledTimes(beforeDisconnects);
        release.resolve();
        await poll;
        const reply = JSON.parse(await readFile(replyPath, "utf8"));
        expect(reply).toMatchObject({ sequence: 2, ok: false });
        expect(reply.error).toContain("worker stop failure");
        if (mainFails) {
          expect(reply.error).toMatch(/not connected/i);
        } else {
          const main = JSON.parse(
            await readFile(path.join(directory, `${process.pid}.main.cpuprofile`), "utf8"),
          );
          expect(Array.isArray(main.nodes)).toBe(true);
          expect(main.nodes.length).toBeGreaterThan(0);
        }
        expect(disconnected).toHaveBeenCalledTimes(beforeDisconnects + 1);
      } finally {
        release.resolve();
        await poll;
        if (!disconnected.mock.contexts.includes(session)) {
          await session.post("Profiler.stop").catch(() => {});
          session.disconnect();
        }
      }
    });
  },
);

function syntheticInspectorWorkers(
  workers: readonly {
    id: number;
    title: string;
    late?: boolean;
    startError?: string;
    stopError?: string;
    beforeStop?: () => Promise<void>;
  }[],
) {
  const post: unknown = Reflect.get(Session.prototype, "post");
  assert(typeof post === "function");
  return vi.spyOn(Session.prototype, "post").mockImplementation(function (
    this: Session,
    method: string,
    ...args: unknown[]
  ) {
    if (method === "NodeWorker.enable") {
      for (const worker of workers) {
        if (worker.late) {
          continue;
        }
        this.emit("NodeWorker.attachedToWorker", {
          params: {
            sessionId: String(worker.id),
            workerInfo: { workerId: String(worker.id), title: worker.title },
          },
        });
      }
      return Promise.resolve({});
    }
    if (method === "NodeWorker.sendMessageToWorker") {
      const frame = args[0] as { sessionId: string; message: string };
      const message = JSON.parse(frame.message) as { method: string; id: number };
      const worker = workers.find((item) => String(item.id) === frame.sessionId);
      assert(worker);
      const stopping =
        message.method === "Profiler.stop" || message.method === "HeapProfiler.stopSampling";
      const starting =
        message.method === "Profiler.start" || message.method === "HeapProfiler.startSampling";
      const error = stopping ? worker.stopError : starting ? worker.startError : undefined;
      const result =
        message.method === "HeapProfiler.stopSampling"
          ? { profile: { head: { id: 1, selfSize: 0, children: [] }, samples: [] } }
          : message.method === "Profiler.stop"
            ? { profile: { nodes: [{ id: 1 }], samples: [] } }
            : {};
      const reply = () => {
        this.emit("NodeWorker.receivedMessageFromWorker", {
          params: {
            sessionId: frame.sessionId,
            message: JSON.stringify(
              error ? { id: message.id, error: { message: error } } : { id: message.id, result },
            ),
          },
        });
        return {};
      };
      return stopping && worker.beforeStop
        ? worker.beforeStop().then(reply)
        : Promise.resolve(reply());
    }
    return Reflect.apply(post, this, [method, ...args]);
  });
}

async function withStopProfileCommands(
  directory: string,
  run: (
    send: (action: "start" | "stop", sequence: number) => Promise<{ ok: boolean; error?: string }>,
  ) => Promise<void>,
) {
  const obs = createStopCpuProfileObserver(directory);
  const name = path.join(directory, `${process.pid}.profile-`);
  await run(async (action, sequence) => {
    await writeFile(name + "request.json", JSON.stringify({ action, sequence }));
    await obs.poll();
    return JSON.parse(await readFile(name + "reply.json", "utf8"));
  });
}

it.each([false, true])(
  "retains all manifest worker failures in the Stop reply (main failed: %s)",
  async (mainFails) => {
    await withTempDir("stop-profile-manifest-", async (directory) => {
      using workerTransport = syntheticInspectorWorkers([
        { id: 13, title: "[worker 13] fixture", stopError: "synthetic worker recording failed" },
        { id: 27, title: "[worker 27] fixture", stopError: "synthetic artifact write failed" },
      ]);
      using connected = vi.spyOn(Session.prototype, "connect");
      await withStopProfileCommands(directory, async (send) => {
        expect(await send("start", 1)).toMatchObject({ ok: true });
        expect(workerTransport).toHaveBeenCalledWith("NodeWorker.enable", {
          waitForDebuggerOnStart: false,
        });
        const session = connected.mock.contexts[0];
        assert(session instanceof Session);
        try {
          if (mainFails) {
            session.disconnect();
          }
          const reply = await send("stop", 2);
          const manifest = JSON.parse(
            await readFile(path.join(directory, `${process.pid}.cpu.workers.json`), "utf8"),
          );
          expect(manifest.workers).toMatchObject([
            { threadId: 13, error: "synthetic worker recording failed" },
            { threadId: 27, error: "synthetic artifact write failed" },
          ]);
          expect(reply.ok).toBe(false);
          if (mainFails) {
            expect(reply.error).toMatch(/not connected/i);
          } else {
            const main = JSON.parse(
              await readFile(path.join(directory, `${process.pid}.main.cpuprofile`), "utf8"),
            );
            expect(Array.isArray(main.nodes)).toBe(true);
            expect(main.nodes.length).toBeGreaterThan(0);
          }
          expect(reply.error).toMatch(/13.*synthetic worker recording failed/);
          expect(reply.error).toMatch(/27.*synthetic artifact write failed/);
        } finally {
          session.disconnect();
        }
      });
    });
  },
);

it("rejects a partial worker profile start before acknowledging capture", async () => {
  await withTempDir("stop-profile-partial-", async (directory) => {
    using workerTransport = syntheticInspectorWorkers([{ id: 91, title: "unidentified worker" }]);
    await withStopProfileCommands(directory, async (send) => {
      const started = await send("start", 1);
      try {
        expect(workerTransport).toHaveBeenCalledWith("NodeWorker.enable", {
          waitForDebuggerOnStart: false,
        });
        expect(started.ok).toBe(false);
        expect(started.error).toMatch(/native thread identity is unavailable/);
      } finally {
        if (started.ok) {
          await send("stop", 2);
        }
      }
    });
  });
});

it.each(["cpu", "heap"] as const)(
  "keeps ordinary %s startup best effort and captures a late worker",
  async (kind) => {
    await withTempDir("ordinary-worker-profile-", async (directory) => {
      using transport = syntheticInspectorWorkers([
        { id: 41, title: "[worker 41] initial", startError: "synthetic initial sampling refusal" },
        { id: 42, title: "[worker 42] initial" },
        { id: 43, title: "[worker 43] late", late: true },
      ]);
      const inspector = new Session();
      const workers = new GatewayBenchWorkerProfiler(inspector);
      const destination = path.join(directory, "ordinary");
      inspector.connect();
      try {
        await expect(
          workers.start(kind, destination, kind === "heap" ? { samplingIntervalBytes: 8192 } : {}),
        ).resolves.toBeUndefined();
        expect(transport).toHaveBeenCalledWith("NodeWorker.enable", {
          waitForDebuggerOnStart: false,
        });
        inspector.emit("NodeWorker.attachedToWorker", {
          params: { sessionId: "43", workerInfo: { workerId: "43", title: "[worker 43] late" } },
        });
        await workers.stop(kind);
        const manifest = JSON.parse(await readFile(destination + ".workers.json", "utf8"));
        expect(manifest).toMatchObject({
          kind,
          workers: [
            { threadId: 41, error: "synthetic initial sampling refusal" },
            { threadId: 42, completed: true },
            { threadId: 43, completed: true },
          ],
        });
        if (kind === "heap") {
          expect(manifest.samplingIntervalBytes).toBe(8192);
        }
        for (const recording of manifest.workers.slice(1)) {
          const profile = JSON.parse(await readFile(recording.profilePath, "utf8"));
          if (kind === "heap") {
            expect(profile.head).toMatchObject({ id: 1, selfSize: 0, children: [] });
            expect(profile).not.toHaveProperty("nodes");
          } else {
            expect(profile.nodes).toHaveLength(1);
            expect(profile).not.toHaveProperty("head");
          }
        }
      } finally {
        await workers.stop(kind);
        inspector.disconnect();
      }
    });
  },
);

it("joins a healthy worker before reporting another worker's startup refusal", async () => {
  await withTempDir("partial-worker-profile-cleanup-", async (directory) => {
    const release = createDeferred();
    let stopping = false;
    using transport = syntheticInspectorWorkers([
      { id: 51, title: "[worker 51] fixture", startError: "synthetic startup refusal" },
      {
        id: 52,
        title: "[worker 52] fixture",
        beforeStop: async () => {
          stopping = true;
          await release.promise;
        },
        stopError: "synthetic cleanup refusal",
      },
    ]);
    using disconnected = vi.spyOn(Session.prototype, "disconnect");
    await withStopProfileCommands(directory, async (send) => {
      let replied = false;
      const start = send("start", 1).finally(() => {
        replied = true;
      });
      try {
        await expect.poll(() => stopping || replied).toBe(true);
        expect(stopping).toBe(true);
        expect(replied).toBe(false);
        expect(disconnected).not.toHaveBeenCalled();
        expect(transport).toHaveBeenCalledWith("NodeWorker.enable", {
          waitForDebuggerOnStart: false,
        });
        await expect(
          readFile(path.join(directory, `${process.pid}.profile-reply.json`)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        release.resolve();
        const outcome = await start;
        if (outcome.ok) {
          await send("stop", 2);
        }
      }
      const result = await start;
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/51.*synthetic startup refusal/);
      expect(result.error).toMatch(/52.*synthetic cleanup refusal/);
      expect(disconnected).toHaveBeenCalledTimes(1);
    });
  });
});

it("rejects issue-to-issue polling gaps even with dense completion times", () => {
  const reads = [
    { issuedAt: 0, completedAt: 90, matched: false },
    ...[110, 130, 150, 170, 190].map((issuedAt) => ({
      issuedAt,
      completedAt: issuedAt + 1,
      matched: false,
    })),
    { issuedAt: 210, completedAt: 211, matched: true },
  ];
  expect(stopReadCoverage(reads, 0, 195)).toMatchObject({
    baselineCoverage: "indeterminate",
    maximumIssueGapMs: 110,
    maximumPollGapMs: 90,
  });
});

it.each([
  { reads: [{ issuedAt: 1539, completedAt: 1540, matched: true }], expected: { L: 0, U: 40 } },
  {
    reads: [
      { issuedAt: 1510, completedAt: 1512, matched: false },
      { issuedAt: 1520, completedAt: 1522, matched: true },
    ],
    expected: { L: 10, U: 22 },
  },
])(
  "exports Stop-relative bounds while retaining absolute reads: $expected",
  ({ reads, expected }) => {
    expect(stopReadCoverage(reads, 1500, 1750)).toMatchObject({
      stopRelativeCommitBounds: expected,
      commitObservationBounds: { after: expected.L + 1500, by: expected.U + 1500 },
    });
  },
);
