import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { teamShapeStressUnarchivedRootCount } from "../../scripts/perf/team-shape-sessions.ts";
import {
  startSreFaultModes,
  resolveRefusedCallStormOptions,
  usabilityMeasurementsForRun,
  probeEvidenceProblem,
} from "../../scripts/perf/team-shape-sre.ts";
import {
  createTeamStressFanoutReceipts,
  parseStressSpawnReceipt,
} from "../../scripts/perf/team-shape-stress-receipts.ts";
import {
  compareStressRuns,
  countStressRpcAttempt,
  summarizeStressRun,
  type StressRun,
} from "../../scripts/perf/team-shape-stress-report.ts";
import {
  parseStressOptions,
  comparisonProblem,
  evaluateStressRun,
  selectSreBaseline,
  isUntracedStressTiming,
  stressBuildDigest,
} from "../../scripts/perf/team-shape-stress.ts";
import {
  formatUsabilityTargets,
  judgeUsabilityTargets,
} from "../../scripts/perf/team-shape-usability-targets.ts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const pauses = vi.hoisted(() => ({
  override: undefined as ((ms: number) => Promise<void>) | undefined,
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (ms: number, value?: unknown, options?: import("node:timers").TimerOptions) =>
      pauses.override ? pauses.override(ms) : actual.setTimeout(ms, value, options),
  };
});
const temporary = useAutoCleanupTempDirTracker(afterEach);
const executeFile = promisify(execFile);

it("preserves separately rounded dashboard and explicit fixture cohorts", () => {
  expect([20, 27, 54, 100, 10_800].map(teamShapeStressUnarchivedRootCount)).toEqual([
    0, 1, 3, 4, 600,
  ]);
});

it("extracts only accepted child IDs and never puts rejected receipt bytes in diagnostics", () => {
  const ids = { runId: "1", childSessionKey: "agent:main:subagent:test" };
  const value = { ...ids, status: "accepted", context: "isolated", completionTarget: "parent" };
  for (const receipt of [value, { status: "completed", value }]) {
    expect(parseStressSpawnReceipt(JSON.stringify(receipt))).toEqual(ids);
  }
  for (const invalidIds of [
    { runId: "" },
    { runId: "  " },
    { childSessionKey: "agent:main:subagent:" },
    { childSessionKey: "agent:main:subagent:  " },
  ]) {
    expect(() => parseStressSpawnReceipt(JSON.stringify({ ...value, ...invalidIds }))).toThrow(
      "did not return an accepted native child",
    );
  }
  for (const text of ['{"private-sentinel":', '{"status":"private-sentinel"}']) {
    expect(() => parseStressSpawnReceipt(text)).toThrow(
      /^stress subagent spawn did not return an accepted native child$/,
    );
  }
});

it("allows a proven optional tool omission, but no loss for exact or full-body viewers", () => {
  const receipt = {
    sessionKey: "parent",
    messageId: "1",
    session: { hasActiveRun: true },
    message: {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call-1",
      isError: false,
      content: [{ type: "text", text: "fixture" }],
    },
  };
  function check(
    clients: number[],
    payload: Record<string, unknown> = receipt,
    event = "session.message",
  ) {
    const receipts = createTeamStressFanoutReceipts(3, [], {
      optionalRosterClient: (i) => i === 2,
    });
    receipts.trackForeground(["parent"], false);
    for (const index of clients) {
      receipts.observe(index, event, payload);
    }
    receipts.assertComplete();
  }
  expect(() => check([0, 1])).not.toThrow();
  for (const clients of [
    [0, 2],
    [1, 2],
    [0, 1, 2, 2],
  ]) {
    expect(() => check(clients)).toThrow("incomplete foreground fanout");
  }
  for (const payload of [
    { ...receipt, session: {} },
    { ...receipt, message: { ...receipt.message, isError: true } },
    { ...receipt, message: { ...receipt.message, toolName: "sessions_spawn" } },
    { ...receipt, message: { role: "user" } },
  ]) {
    expect(() => check([0, 1], payload)).toThrow("incomplete foreground fanout");
  }
  expect(() => check([0, 1], receipt, "sessions.changed")).toThrow("incomplete foreground fanout");
});

it("uses each session's subscription when checking a roster-only tool omission", () => {
  const receipts = createTeamStressFanoutReceipts(2, [], {
    optionalRosterClient: (i, key) => i === 0 && key === "child",
  });
  const receive = (index: number, key: string) =>
    receipts.observe(index, "session.message", {
      sessionKey: key,
      messageId: "1",
      session: { hasActiveRun: true },
      message: {
        role: "toolResult",
        toolName: "read",
        toolCallId: "call-1",
        isError: false,
        content: [{ type: "text", text: "fixture" }],
      },
    });
  receipts.trackForeground(["child"], false);
  receive(1, "child");
  expect(() => receipts.assertComplete()).not.toThrow();
  receipts.trackForeground(["parent"], false);
  receive(1, "parent");
  expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
});

it("rejects a bodyless envelope delivered to a required full-body viewer", () => {
  const receipts = createTeamStressFanoutReceipts(3, [], {
    optionalRosterClient: (i) => i === 2,
    requiresBody: (i) => i < 2,
  });
  receipts.trackForeground(["parent"], false);
  const common = { sessionKey: "parent", messageId: "one", session: { hasActiveRun: true } };
  receipts.observe(0, "session.message", {
    ...common,
    message: {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call-1",
      isError: false,
      content: [{ type: "text", text: "fixture" }],
    },
  });
  receipts.observe(1, "session.message", common);
  expect(() => receipts.assertComplete()).toThrow("bodyless");
});

it("allows omitted roster bodies but rejects malformed delivered error bodies", () => {
  for (const body of [undefined, { role: "toolResult", isError: true, content: [] }]) {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: (i) => i === 1,
      requiresBody: (i) => i === 0,
    });
    receipts.trackForeground(["parent"], false);
    const envelope = { sessionKey: "parent", messageId: "error", session: { hasActiveRun: true } };
    receipts.observe(0, "session.message", {
      ...envelope,
      message: {
        role: "toolResult",
        toolName: "read",
        toolCallId: "one",
        isError: true,
        content: [{ type: "text", text: "failed" }],
      },
    });
    receipts.observe(1, "session.message", { ...envelope, ...(body ? { message: body } : {}) });
    if (body) {
      expect(() => receipts.assertComplete()).toThrow("malformed");
    } else {
      expect(() => receipts.assertComplete()).not.toThrow();
    }
  }
});

it.each([{ content: [] }, { content: "" }, { content: [{ type: "text", text: "" }] }])(
  "requires structural error bodies even with empty content: %j",
  ({ content }) => {
    const message = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "empty-result",
      isError: true,
      content,
    };
    const envelope = {
      sessionKey: "parent",
      messageId: "empty-error",
      session: { hasActiveRun: true },
    };
    for (const delivered of [false, true]) {
      const receipts = createTeamStressFanoutReceipts(2, [], {
        requiresBody: () => true,
      });
      receipts.trackForeground(["parent"], false);
      receipts.observe(0, "session.message", { ...envelope, message });
      receipts.observe(1, "session.message", { ...envelope, ...(delivered ? { message } : {}) });
      if (delivered) {
        expect(() => receipts.assertComplete()).not.toThrow();
      } else {
        expect(() => receipts.assertComplete()).toThrow("bodyless");
      }
    }
  },
);
it("checks empty projections and optional-only delivery without trusting client zero", () => {
  const real = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "r",
    isError: false,
    content: [],
  };
  const wire = (message: unknown) => ({
    sessionKey: "child",
    messageId: "1",
    session: { hasActiveRun: true },
    message,
  });
  const check = (viewers: Array<[number, unknown]>, required: boolean) => {
    const receipts = createTeamStressFanoutReceipts(3, [], {
      optionalRosterClient: (i) => !required || i === 2,
      requiresBody: (i) => required && i < 2,
    });
    receipts.trackForeground(["child"], false);
    for (const [client, msg] of viewers) {
      receipts.observe(client, "session.message", wire(msg));
    }
    receipts.assertComplete();
  };
  const nonempty = { ...real, content: [{ type: "text", text: "fixture" }] };
  for (const text of ["", "different"]) {
    expect(() =>
      check(
        [
          [0, nonempty],
          [1, { ...real, content: [{ type: "text", text }] }],
        ],
        true,
      ),
    ).toThrow("body lost");
  }
  expect(() =>
    check(
      [
        [0, real],
        [1, real],
      ],
      true,
    ),
  ).not.toThrow();
  expect(() =>
    check(
      [
        [0, nonempty],
        [1, real],
      ],
      true,
    ),
  ).toThrow("body lost");
  expect(() =>
    check(
      [
        [0, real],
        [1, real],
        [2, nonempty],
      ],
      true,
    ),
  ).toThrow("body lost");
  for (const msg of [{}, { role: "assistant" }, { ...real, content: undefined }]) {
    expect(() =>
      check(
        [
          [0, real],
          [1, msg],
        ],
        true,
      ),
    ).toThrow("malformed");
  }
  expect(() => check([[2, real]], false)).not.toThrow();
  expect(() =>
    check(
      [
        [2, real],
        [2, real],
      ],
      false,
    ),
  ).toThrow();
  expect(() => check([[2, { ...real, isError: true }]], false)).toThrow();
});

it("does not headline PASS for missing required measurements or malformed restart deadlines", () => {
  const m = {
    chatSend: { count: 2, p99Ms: 2 },
    health: { count: 2, p99Ms: 2 },
    stop: { count: 2, p99Ms: 2 },
    eventLoop: { busyPercent: 1, p99Ms: 1, scope: "fixture" },
    rootRequests: {
      samples: [0, 60_000, 120_000].map((elapsedMs) => ({ elapsedMs, count: 1 })),
      quiesce: 1,
    },
  };
  const headline = (rows: ReturnType<typeof judgeUsabilityTargets>) =>
    formatUsabilityTargets("fixture", rows).split("\n")[0];
  expect(headline(judgeUsabilityTargets(m, m))).toBe("### fixture: PASS");
  expect(headline(judgeUsabilityTargets(m, {}))).toBe("### fixture: NOT MEASURED");
  expect(headline(judgeUsabilityTargets({ ...m, chatSend: undefined }, m))).toBe(
    "### fixture: NOT MEASURED",
  );
  const unavailable = judgeUsabilityTargets(
    { ...m, healthUnavailable: true, eventLoop: { ...m.eventLoop, busyPercent: 99 } },
    m,
  );
  expect(unavailable.find((row) => row.id === "T3a")?.verdict).toBe("FAIL");
  expect(unavailable.find((row) => row.id === "T2a")?.verdict).toBe("FAIL");
  expect(unavailable.find((row) => row.id === "T3b")?.verdict).toBe("PASS");
  const bad = { shutdownMs: 5, deadlineMs: Number.NaN, deadlineReached: false, exitCode: 0 };
  expect(headline(judgeUsabilityTargets({ ...m, restarts: [bad] }, m))).toBe(
    "### fixture: NOT MEASURED",
  );
});

it("detects a changed built chunk even when the entry and metadata are unchanged", async () => {
  const dir = temporary.make("team-stress-build-identity-");
  fs.writeFileSync(path.join(dir, "entry.js"), 'import "./chunk.js"');
  fs.writeFileSync(path.join(dir, "chunk.js"), "export default 1");
  const before = await stressBuildDigest(dir);
  expect(before).toMatch(/^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(dir, "chunk.js"), "export default 2");
  expect(await stressBuildDigest(dir)).not.toBe(before);
});

it("rejects a malformed health payload despite a successful transport envelope", async () => {
  const sampled = Promise.withResolvers<void>();
  const monitor = await startSreFaultModes({
    connectParams: {},
    paramsFor: () => ({}),
    probes: { intervalMs: 60_000, stopSessionKey: "idle-fixture" },
    createClient: () => ({
      close: () => {},
      waitOpen: async () => {},
      request: async (method) => {
        if (method === "chat.abort") {
          sampled.resolve();
        }
        const payload =
          method === "connect"
            ? { auth: { scopes: ["operator.read", "operator.admin"] } }
            : method === "chat.abort"
              ? { ok: true, aborted: false, runIds: [] }
              : method === "status"
                ? { shutdownBudget: { activeWork: { rootRequests: 0 } } }
                : {};
        return { type: "res", id: "fixture", ok: true, payload };
      },
    }),
  });
  monitor.beginMeasurementWindow(Date.now());
  await sampled.promise;
  await monitor.stop();
  expect((await monitor.summarize(0)).probes).toMatchObject({
    failure: "health probe: INVALID_HEALTH",
    byMethod: { health: { count: 0, p99Ms: null } },
  });
});

it("refuses an unaudited method before creating any client", async () => {
  const createClient = vi.fn((): never => {
    throw new Error("must not connect");
  });
  await expect(
    startSreFaultModes({
      createClient,
      connectParams: {},
      paramsFor: () => ({}),
      storm: {
        preset: null,
        baseConnections: 1,
        multiplier: 1,
        connections: 1,
        methods: ["fixture.mutate"],
        intervalMs: 1,
        scopes: [],
      },
    }),
  ).rejects.toThrow("audited read-only method");
  for (const spec of [
    { methods: ["workboard.boards.list"], scopes: ["fixture.privileged"] },
    { methods: ["workboard.boards.list", "workboard.boards.list"], scopes: [] },
  ]) {
    await expect(
      startSreFaultModes({
        createClient,
        connectParams: {},
        paramsFor: () => ({}),
        storm: {
          preset: null,
          baseConnections: 1,
          multiplier: 1,
          connections: 1,
          intervalMs: 1,
          ...spec,
        },
      }),
    ).rejects.toThrow(/unaudited requested scopes|audited read-only method/);
  }
  expect(createClient).not.toHaveBeenCalled();
});

it("rejects a connection that omits a requested replay scope before issuing calls", async () => {
  const methods: string[] = [];
  const monitor = await startSreFaultModes({
    storm: resolveRefusedCallStormOptions({ preset: "workboard-forbidden", connections: "1" }),
    connectParams: {},
    paramsFor: () => ({}),
    createClient: () => ({
      close: () => {},
      waitOpen: async () => {},
      request: async (method) => {
        methods.push(method);
        return { type: "res", id: "fixture", ok: true, payload: { auth: { scopes: [] } } };
      },
    }),
  });
  await monitor.stop();
  expect((await monitor.summarize(0)).storm).toMatchObject({
    valid: false,
    invalidReason: "unverified or unexpected connection privileges",
  });
  expect(methods).toEqual(["connect"]);
  await monitor.dispose();
});

it("rejects overflowing timer intervals before connecting", async () => {
  const createClient = vi.fn((): never => {
    throw new Error("must not connect");
  });
  for (const intervalMs of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    expect(() =>
      resolveRefusedCallStormOptions({
        preset: "workboard-forbidden",
        intervalMs: String(intervalMs),
      }),
    ).toThrow("Node timer");
    await expect(
      startSreFaultModes({
        createClient,
        connectParams: {},
        paramsFor: () => ({}),
        probes: { intervalMs, stopSessionKey: "fixture" },
      }),
    ).rejects.toThrow("Node timer");
    await expect(
      startSreFaultModes({
        createClient,
        connectParams: {},
        paramsFor: () => ({}),
        storm: {
          ...resolveRefusedCallStormOptions({ preset: "workboard-forbidden" })!,
          intervalMs,
        },
      }),
    ).rejects.toThrow("Node timer");
  }
  expect(createClient).not.toHaveBeenCalled();
});

it("retains more than 100,000 refusals without ending the requested replay", async () => {
  let clock = 1000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const monotonicNow = vi.spyOn(performance, "now").mockImplementation(() => clock);
  pauses.override = async (ms) => {
    clock += ms;
  };
  const enough = Promise.withResolvers<void>();
  let calls = 0;
  let recorder: Awaited<ReturnType<typeof startSreFaultModes>> | undefined;
  try {
    recorder = await startSreFaultModes({
      connectParams: {},
      paramsFor: () => ({}),
      storm: {
        preset: null,
        baseConnections: 1,
        multiplier: 1,
        connections: 1,
        methods: ["workboard.boards.list"],
        scopes: [],
        intervalMs: 1,
      },
      createClient: () => ({
        waitOpen: async () => {},
        close: () => {},
        request: async (method) => {
          if (method === "connect") {
            return { type: "res", id: "fixture", ok: true, payload: { auth: { scopes: [] } } };
          }
          if (++calls === 100_001) {
            clock += 5;
            enough.resolve();
          }
          return {
            type: "res",
            id: "fixture",
            ok: false,
            error: { code: "FORBIDDEN", message: "missing scope: operator.read" },
          };
        },
      }),
    });
    recorder.beginMeasurementWindow(clock);
    await enough.promise;
    await recorder.stop(clock);
    const summary = await recorder.summarize(0);
    expect(summary.storm?.calls).toBe(100_001);
    expect(summary.storm?.valid).toBe(true);
  } finally {
    await recorder?.dispose();
    pauses.override = undefined;
    now.mockRestore();
    monotonicNow.mockRestore();
  }
});

it("invalidates an early-cancelled replay and disposes every owned client without a quiet wait", async () => {
  const refused = Promise.withResolvers<void>();
  const badStop = Promise.withResolvers<void>();
  const closed: ReturnType<typeof vi.fn>[] = [];
  const recorder = await startSreFaultModes({
    connectParams: {},
    paramsFor: () => ({}),
    storm: {
      preset: null,
      baseConnections: 1,
      multiplier: 1,
      connections: 1,
      methods: ["workboard.boards.list"],
      scopes: [],
      intervalMs: 10_000,
    },
    probes: { intervalMs: 10_000, stopSessionKey: "fixture" },
    createClient: () => {
      const close = vi.fn();
      closed.push(close);
      return {
        close,
        waitOpen: async () => {},
        request: async (method, params) => {
          if (method === "connect") {
            return {
              type: "res",
              id: "fixture",
              ok: true,
              payload: { auth: { scopes: (params as { scopes: string[] }).scopes } },
            };
          }
          if (method === "workboard.boards.list") {
            refused.resolve();
            return {
              type: "res",
              id: "fixture",
              ok: false,
              error: { code: "FORBIDDEN", message: "missing scope: operator.read" },
            };
          }
          if (method === "chat.abort") {
            await refused.promise;
            badStop.resolve();
          }
          return {
            type: "res",
            id: "fixture",
            ok: true,
            payload:
              method === "health"
                ? { ok: true, ts: Date.now(), durationMs: 0 }
                : method === "status"
                  ? { shutdownBudget: { activeWork: { rootRequests: 0 } } }
                  : { ok: true, aborted: true, runIds: ["unexpected"] },
          };
        },
      };
    },
  });
  recorder.beginMeasurementWindow(Date.now());
  await badStop.promise;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await recorder.stop(Date.now() + 1000);
  await recorder.dispose();
  await recorder.dispose();
  const summary = await recorder.summarize(60_000);
  expect(summary.storm).toMatchObject({
    valid: false,
    invalidReason: "replay stopped before measurement cutoff",
  });
  expect(summary.probes?.rootRequests.quiesce).toBeNull();
  expect(closed.every((close) => close.mock.calls.length === 1)).toBe(true);
});

it("never treats setup-only replies as measured fault evidence", async () => {
  const request = vi.fn(async (method: string) => ({
    type: "res" as const,
    id: "fixture",
    ok: true,
    payload: method === "connect" ? { auth: { scopes: [] } } : {},
  }));
  const recorder = await startSreFaultModes({
    createClient: () => ({ request, waitOpen: async () => {}, close: () => {} }),
    connectParams: {},
    paramsFor: () => ({}),
    storm: {
      preset: null,
      baseConnections: 1,
      multiplier: 1,
      connections: 1,
      methods: ["workboard.boards.list"],
      intervalMs: 1,
      scopes: [],
    },
  });
  await recorder.stop();
  expect(request.mock.calls.map(([method]) => method)).toEqual(["connect"]);
  expect((await recorder.summarize(0)).storm).toMatchObject({
    calls: 0,
    valid: false,
    window: null,
  });
});

it("accounts for a call already issued when submissions stop", async () => {
  const issued = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ type: "res"; id: string; ok: boolean }>();
  let calls = 0;
  let closed = false;
  const recorder = await startSreFaultModes({
    connectParams: {},
    paramsFor: () => ({}),
    storm: {
      preset: null,
      baseConnections: 1,
      multiplier: 1,
      connections: 1,
      methods: ["workboard.boards.list"],
      intervalMs: 1,
      scopes: [],
    },
    createClient: () => ({
      waitOpen: async () => {},
      close: () => {
        closed = true;
        reply.reject(new Error("closed"));
      },
      request: async (method) => {
        if (method === "connect") {
          return { type: "res", id: "fixture", ok: true, payload: { auth: { scopes: [] } } };
        }
        calls++;
        issued.resolve();
        return reply.promise;
      },
    }),
  });
  recorder.beginMeasurementWindow(Date.now());
  await issued.promise;
  const stopping = recorder.stop();
  expect(closed).toBe(false);
  reply.resolve({ type: "res", id: "fixture", ok: true });
  await stopping;
  expect(closed).toBe(false);
  recorder.closeStormClients();
  expect(closed).toBe(true);
  expect(calls).toBe(1);
  expect((await recorder.summarize(0)).storm).toMatchObject({ calls: 1, valid: false });
});

it("never awards passing latency for failed probes or a Stop without positive idle evidence", () => {
  const resultDir = temporary.make("team-report-probes-");
  const run: StressRun = {
    resultDir,
    side: "candidate",
    pair: 1,
    mode: "timing",
    smoke: true,
    durationMs: 10000,
    workloadWindow: { start: 1, end: 10001 },
    metrics: { eventLoopP99Ms: 2, mainThreadCpuPercent: 5 },
    rpc: {
      "chat.send": { count: 1, p50Ms: 3, p95Ms: 3, p99Ms: 3, maxMs: 3 },
    },
    gc: {},
    stalls: { count: 0, totalMs: 0, maxMs: 0 },
    rpcMinutes: [],
    nativeOldGenerationSamples: [],
    memoryScope: "synthetic",
    workerHeaps: undefined,
  };
  const roots = { samples: [{ elapsedMs: 1, count: 0 }], quiesce: { afterMs: 60_000, count: 0 } };
  const good = (code: string) => ({ count: 2, p99Ms: 2, codes: { [code]: 2 } });
  const save = (health: unknown, stop: unknown, probeOverrides: Record<string, unknown> = {}) =>
    fs.writeFileSync(
      path.join(resultDir, "sre-faults.json"),
      JSON.stringify({
        format: "openclaw-team-sre-faults-v1",
        startedAtEpochMs: 1,
        stoppedAtEpochMs: 10001,
        probes: {
          intervalMs: 5000,
          window: run.workloadWindow,
          coverage: {
            health: {
              first: 2501,
              last: 7501,
              completed: 7503,
              longestGapMs: 5000,
              calls: 2,
              lastDurationMs: 2,
            },
            "chat.abort": {
              first: 2501,
              last: 7501,
              completed: 7503,
              longestGapMs: 5000,
              calls: 2,
              lastDurationMs: 2,
            },
          },
          byMethod: { health, "chat.abort": stop },
          rootRequests: roots,
          ...probeOverrides,
        },
      }),
    );
  expect(usabilityMeasurementsForRun(run).invalidFault).toBeTruthy();
  save(good("OK"), good("IDLE"));
  const baseline = usabilityMeasurementsForRun(run);
  expect(usabilityMeasurementsForRun({ ...run, mode: "allocation" }).invalidFault).toContain(
    "profiled",
  );
  expect(baseline.invalidFault).toBeUndefined();
  expect(baseline.stop).toEqual({ count: 2, p99Ms: 2 });
  const customWindow = { start: 1, end: 1001 };
  const customSpan = {
    first: 1,
    last: 501,
    completed: 503,
    longestGapMs: 498,
    calls: 2,
    lastDurationMs: 2,
  };
  expect(
    probeEvidenceProblem(
      {
        window: customWindow,
        intervalMs: 500,
        coverage: { health: customSpan, "chat.abort": customSpan },
        byMethod: {
          health: { count: 0, p99Ms: null, codes: { RPC_TRANSPORT: 2 } },
          "chat.abort": good("IDLE"),
        },
      },
      customWindow,
      500,
    ),
  ).toBeUndefined();
  for (const probes of [{ intervalMs: 500 }, { failure: "chat.abort probe: NOT_IDLE" }]) {
    save(good("OK"), good("IDLE"), probes);
    expect(usabilityMeasurementsForRun(run).invalidFault).toBeTruthy();
  }
  save(good("OK"), good("IDLE"));
  expect(
    evaluateStressRun(run, { probes: true, durationMs: 10000 }).comparisonIssue,
  ).toBeUndefined();
  for (const short of [
    { ...run, durationMs: 9999 },
    { ...run, workloadWindow: { start: 1, end: 10000 } },
  ]) {
    const evaluation = evaluateStressRun(short, { probes: true, durationMs: 10000 });
    expect(evaluation.comparisonIssue).toContain("requested duration");
    expect(evaluation.measurements?.invalidFault).toContain("requested duration");
  }
  const missingTiming = evaluateStressRun(
    { ...run, metrics: {} },
    { probes: true, durationMs: 10000 },
  );
  expect(missingTiming.comparisonIssue).toContain("missing event-loop");
  expect(missingTiming.measurements?.invalidFault).toBe(missingTiming.comparisonIssue);
  const cpuOnly = judgeUsabilityTargets(
    usabilityMeasurementsForRun({
      ...run,
      metrics: { ...run.metrics, eventLoopP99Ms: null, mainThreadCpuPercent: 99 },
    }),
    baseline,
  );
  expect(cpuOnly.find((row) => row.id === "T2a")?.verdict).toBe("FAIL");
  expect(cpuOnly.find((row) => row.id === "T2b")?.verdict).toBe("NOT MEASURED");
  const delayOnly = judgeUsabilityTargets(
    usabilityMeasurementsForRun({
      ...run,
      metrics: { ...run.metrics, eventLoopP99Ms: 1000, mainThreadCpuPercent: null },
    }),
    baseline,
  );
  expect(delayOnly.find((row) => row.id === "T2a")?.verdict).toBe("NOT MEASURED");
  expect(delayOnly.find((row) => row.id === "T2b")?.verdict).toBe("FAIL");
  const missingQuiet = JSON.parse(fs.readFileSync(path.join(resultDir, "sre-faults.json"), "utf8"));
  missingQuiet.probes.rootRequests = {
    samples: [
      { elapsedMs: 1, count: 1 },
      { elapsedMs: 4000, count: 2 },
      { elapsedMs: 9000, count: 3 },
    ],
    quiesce: { afterMs: 60000, count: null },
  };
  fs.writeFileSync(path.join(resultDir, "sre-faults.json"), JSON.stringify(missingQuiet));
  expect(
    judgeUsabilityTargets(usabilityMeasurementsForRun(run), baseline).find((row) =>
      row.id.startsWith("T5"),
    )?.verdict,
  ).toBe("FAIL");
  save({ count: 0, p99Ms: null, codes: { RPC_TRANSPORT: 1, INVALID_HEALTH: 1 } }, good("IDLE"));
  const mixed = usabilityMeasurementsForRun(run);
  const invalidButFailed = evaluateStressRun(
    { ...run, durationMs: 9999, metrics: {} },
    { probes: true, durationMs: 10000 },
  );
  expect(invalidButFailed.comparisonIssue).toBeTruthy();
  expect(invalidButFailed.measurements?.healthUnavailable).toBe(true);
  expect(
    judgeUsabilityTargets(invalidButFailed.measurements!, baseline).find((row) => row.id === "T3a")
      ?.verdict,
  ).toBe("FAIL");
  expect(mixed.invalidFault).toBeTruthy();
  expect(mixed.healthUnavailable).toBe(true);
  expect(judgeUsabilityTargets(mixed, baseline).find((row) => row.id === "T3a")?.verdict).toBe(
    "FAIL",
  );
  save(good("OK"), good("IDLE"));
  const incompleteRoots = JSON.parse(
    fs.readFileSync(path.join(resultDir, "sre-faults.json"), "utf8"),
  );
  incompleteRoots.probes.rootRequests = {
    samples: [
      { elapsedMs: 1, count: 1 },
      { elapsedMs: 2, count: null },
    ],
    quiesce: { afterMs: 60000, count: 20 },
  };
  fs.writeFileSync(path.join(resultDir, "sre-faults.json"), JSON.stringify(incompleteRoots));
  expect(
    judgeUsabilityTargets(usabilityMeasurementsForRun(run), baseline).find((row) =>
      row.id.startsWith("T5"),
    )?.verdict,
  ).toBe("FAIL");
  save(good("OK"), good("IDLE"));
  const slow = JSON.parse(fs.readFileSync(path.join(resultDir, "sre-faults.json"), "utf8"));
  slow.probes.byMethod.health = { count: 1, p99Ms: 10000, codes: { OK: 1 } };
  slow.probes.coverage.health = {
    first: 1,
    last: 1,
    completed: 10001,
    longestGapMs: 0,
    calls: 1,
    lastDurationMs: 10000,
  };
  fs.writeFileSync(path.join(resultDir, "sre-faults.json"), JSON.stringify(slow));
  expect(
    judgeUsabilityTargets(usabilityMeasurementsForRun(run), baseline).find(
      (row) => row.id === "T3a",
    )?.verdict,
  ).toBe("FAIL");
  save(good("OK"), good("IDLE"));
  const mismatch = usabilityMeasurementsForRun({
    ...run,
    workloadWindow: { start: 1, end: 600_001 },
  });
  expect(mismatch.invalidFault).toContain("does not match the workload window");
  for (const health of [
    { count: 0, p99Ms: null, codes: { RPC_TRANSPORT: 2 } },
    { count: 1, p99Ms: 3, codes: { OK: 1, RPC_ERROR: 1 } },
  ]) {
    save(health, good("IDLE"));
    const outage = usabilityMeasurementsForRun(run);
    expect(outage.invalidFault).toBeUndefined();
    expect(outage.healthUnavailable).toBe(true);
    const rows = judgeUsabilityTargets(outage, baseline);
    expect(rows.find((row) => row.id === "T3a")?.verdict).toBe("FAIL");
    expect(rows.find((row) => row.id === "T3b")?.verdict).toBe("PASS");
    const invalidFault = usabilityMeasurementsForRun(run, {
      preload: { mode: "unverified" as const, sha256: "a".repeat(64) },
    });
    expect(invalidFault.invalidFault).toBeTruthy();
    expect(
      judgeUsabilityTargets(invalidFault, baseline).find((row) => row.id === "T3a")?.verdict,
    ).toBe("FAIL");
  }
  save({ count: 1, p99Ms: 2, codes: { OK: 1, RPC_TRANSPORT: 1 } }, good("IDLE"));
  const staleError = JSON.parse(fs.readFileSync(path.join(resultDir, "sre-faults.json"), "utf8"));
  staleError.probes.coverage.health.last = 10002;
  staleError.probes.coverage.health.completed = 10004;
  fs.writeFileSync(path.join(resultDir, "sre-faults.json"), JSON.stringify(staleError));
  expect(usabilityMeasurementsForRun(run).healthUnavailable).toBeUndefined();
  for (const requested of [
    { storm: resolveRefusedCallStormOptions({ preset: "workboard-forbidden" }) },
    { preload: { mode: "unverified" as const, sha256: "a".repeat(64) } },
  ]) {
    expect(usabilityMeasurementsForRun(run, requested).invalidFault).toBeTruthy();
  }
  for (const [health, stop] of [
    [{ ...good("OK"), codes: { OK: 1, TRANSPORT: 1 } }, good("IDLE")],
    [good("OK"), good("OK")],
    [good("OK"), { count: 0, p99Ms: null, codes: { IDLE: 2 } }],
  ]) {
    save(health, stop);
    const measurements = usabilityMeasurementsForRun(run);
    expect(measurements.invalidFault).toBeTruthy();
    expect(judgeUsabilityTargets(measurements, baseline).map((row) => row.verdict)).not.toContain(
      "PASS",
    );
  }
});

it("withholds comparative output for missing or mismatched fault evidence", () => {
  const resultDir = temporary.make("team-comparison-evidence-");
  const run = { resultDir, workloadWindow: { start: 1, end: 4001 } };
  const storm = resolveRefusedCallStormOptions({
    preset: "workboard-forbidden",
    connections: "1",
  })!;
  expect(comparisonProblem(run, undefined)).toBeUndefined();
  expect(
    comparisonProblem(run, undefined, { mode: "unverified", sha256: "a".repeat(64) }, true),
  ).toContain("not verified");
  expect(comparisonProblem(run, storm)).toBeTruthy();
  const coverage = Object.fromEntries(
    storm.methods.map((method) => [
      method,
      {
        first: 1,
        last: 2001,
        completed: 2003,
        longestGapMs: 1998,
        totalWaitMs: 1998,
        totalRequestMs: 4,
        calls: 2,
        lastDurationMs: 2,
      },
    ]),
  );
  const valid = {
    ...storm,
    valid: true,
    window: run.workloadWindow,
    grantedScopes: storm.scopes,
    calls: 4,
    coverage,
    participants: [{ connection: 0, coverage }],
    byMethod: Object.fromEntries(
      storm.methods.map((method) => [
        method,
        {
          count: 2,
          p99Ms: 2,
          codes: { FORBIDDEN: 2 },
          messages: { "missing scope: operator.read": 2 },
        },
      ]),
    ),
  };
  const save = (evidence: unknown) =>
    fs.writeFileSync(
      path.join(resultDir, "sre-faults.json"),
      JSON.stringify({ format: "openclaw-team-sre-faults-v1", storm: evidence }),
    );
  save(valid);
  expect(comparisonProblem(run, storm)).toBeUndefined();
  expect(comparisonProblem(run, { ...storm, connections: 27 })).toContain("specification");
  for (const evidence of [
    { ...valid, valid: false },
    { ...valid, grantedScopes: [] },
    { ...valid, grantedScopes: ["operator.sessions.read", "operator.read"] },
    { ...valid, window: undefined },
    { ...valid, window: { start: 0, end: 1 } },
    { ...valid, calls: 0 },
    { ...valid, participants: [] },
    { ...valid, participants: [{ connection: 0, coverage: {} }] },
    {
      ...valid,
      participants: [
        {
          connection: 0,
          coverage: Object.fromEntries(
            storm.methods.map((method) => [
              method,
              {
                first: 1,
                last: 2001,
                completed: 2003,
                longestGapMs: 1998,
                calls: 1,
                lastDurationMs: 2,
              },
            ]),
          ),
        },
      ],
    },
  ]) {
    save(evidence);
    expect(comparisonProblem(run, storm)).toBeTruthy();
  }
});

it("selects the matching S0 arm and rejects unrelated or unverifiable campaigns", () => {
  const hash = "a".repeat(64);
  const build = {
    entrySha256: hash,
    distSha256: hash,
    buildInfo: {
      commit: "b".repeat(40),
      buildId: "synthetic",
      builtAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const arm = { mode: "timing", pair: 1, side: "candidate", control: false } as const;
  const options = {
    ...parseStressOptions(["--output", "/unused", "--sre-targets", "--now", "1"]),
    gatewayPreload: null,
    refusedCallStorm: null,
  };
  const current = {
    options,
    node: "synthetic",
    hostFingerprint: hash,
    harnessSourceTree: "c".repeat(40),
    builds: { candidate: build },
  };
  const m = {
    health: { count: 1, p99Ms: 2 },
    stop: { count: 1, p99Ms: 3 },
    eventLoop: { p99Ms: 4, busyPercent: 5, scope: "fixture" },
  };
  const source = {
    ...current,
    format: "openclaw-team-stress-v1",
    runs: [
      { ...arm, durationMs: 600_000, smoke: false, workloadWindow: { start: 1, end: 600_001 } },
    ],
    usabilityMeasurements: {
      "allocation-1-candidate": { ...m, stop: { count: 1, p99Ms: 100 } },
      "timing-1-candidate": m,
    },
  };
  expect(selectSreBaseline(source, current, arm)).toMatchObject(m);
  const profiledOptions = { ...options, workerHeapSnapshot: true };
  expect(isUntracedStressTiming(options, "timing")).toBe(true);
  expect(isUntracedStressTiming(profiledOptions, "timing")).toBe(false);
  expect(isUntracedStressTiming(options, "allocation")).toBe(false);
  expect(() =>
    selectSreBaseline(
      { ...source, options: profiledOptions },
      { ...current, options: profiledOptions },
      arm,
    ),
  ).toThrow("untraced timing");
  expect(() => selectSreBaseline({ ...source, options: profiledOptions }, current, arm)).toThrow(
    "--sre-baseline",
  );
  expect(() => selectSreBaseline(source, current, { ...arm, mode: "allocation" })).toThrow(
    "untraced timing",
  );
  expect(() =>
    selectSreBaseline(
      { ...source, options: { ...options, durationMs: 1_800_000 } },
      { ...current, options: { ...options, durationMs: 1_800_000 } },
      arm,
    ),
  ).toThrow("--sre-baseline");
  const longer = { ...current, options: { ...options, durationMs: 1_800_000 } };
  const longerSource = {
    ...source,
    ...longer,
    runs: [{ ...source.runs[0], workloadWindow: { start: 1, end: 1_800_001 } }],
  };
  expect(() => selectSreBaseline(longerSource, longer, arm)).toThrow("--sre-baseline");
  expect(
    selectSreBaseline(
      { ...longerSource, runs: [{ ...longerSource.runs[0], durationMs: 1_800_000 }] },
      longer,
      arm,
    ),
  ).toMatchObject(m);
  for (const invalid of [
    { ...source, hostFingerprint: undefined },
    { ...source, harnessSourceTree: "d".repeat(40) },
    { ...source, runs: [{ ...source.runs[0], workloadWindow: undefined }] },
    { ...source, runs: [{ ...source.runs[0], workloadWindow: { start: 1, end: 600_000 } }] },
    { ...source, builds: { candidate: { ...build, distSha256: "c".repeat(64) } } },
    { ...source, builds: { candidate: { ...build, entrySha256: "c".repeat(64) } } },
    { ...source, options: { ...options, refusedCallStorm: {} } },
    { ...source, options: { ...options, clients: options.clients + 1 } },
    { ...source, runs: [{ ...source.runs[0], mode: "allocation" }] },
    { ...source, runs: [...source.runs, ...source.runs] },
  ]) {
    expect(() => selectSreBaseline(invalid, current, arm)).toThrow("--sre-baseline");
  }
});

it("drains workload receipts despite background metadata, retaining late child and injection delivery", () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const receipts = createTeamStressFanoutReceipts(2, ["churn"]);
    receipts.trackForeground(["parent"], false);
    const child = { sessionKey: "child", messageId: "early" };
    receipts.observe(0, "session.message", child);
    now = 100;
    receipts.trackForeground(["child"], false);
    now = 900;
    receipts.observe(1, "session.message", child);
    now = 1100;
    expect(receipts.isDrained()).toBe(false);
    now = 1900;
    receipts.observe(0, "chat.metadata.changed", { agentId: "main" });
    receipts.observe(1, "sessions.changed", { sessionKey: "cron", reason: "updated" });
    expect(receipts.isDrained()).toBe(true);

    receipts.expectInjection("churn", "committed");
    now = 2900;
    const injection = { sessionKey: "churn", messageId: "committed" };
    receipts.observe(0, "session.message", injection);
    expect(receipts.isDrained(false)).toBe(false);
    receipts.observe(1, "session.message", injection);
    expect(receipts.isDrained(false)).toBe(true);
    expect(receipts.isDrained()).toBe(false);
    now = 3900;
    receipts.observe(1, "chat.metadata.changed", { agentId: "main" });
    expect(receipts.isDrained()).toBe(true);
    expect(() => receipts.assertComplete()).not.toThrow();
  } finally {
    clock.mockRestore();
  }
});

it("checks continuous workload receipts when a background fanout crosses the timing boundary", () => {
  const receipts = createTeamStressFanoutReceipts(2, ["churn"]);
  receipts.trackForeground(["foreground"]);
  let measuring = false;
  const timedMessages = [0, 0];
  const receive = (client: number, sessionKey: string, messageId: string) => {
    if (measuring) {
      timedMessages[client]!++;
    }
    receipts.observe(client, "session.message", { sessionKey, messageId });
  };
  receive(0, "cron", "background");
  receive(0, "foreground", "answer");
  measuring = true;
  receive(1, "cron", "background");
  receive(1, "foreground", "answer");
  for (const client of [0, 1]) {
    receive(client, "foreground", "answer");
    receipts.observe(client, "sessions.changed", {
      sessionKey: "foreground",
      reason: "updated",
      ts: 123,
    });
    receive(client, "churn", "committed");
  }
  receipts.expectInjection("churn", "committed");
  expect(timedMessages).toEqual([2, 4]);
  expect(() => receipts.assertComplete()).not.toThrow();
  receipts.trackForeground(["foreground"]);
  expect(() => receipts.assertComplete()).toThrow("missing foreground session.message");
});

it.each([false, true])(
  "checks early native child receipts selected after spawn acceptance (missing: %s)",
  (missing) => {
    const receipts = createTeamStressFanoutReceipts(2, []);
    receipts.observe(0, "sessions.changed", { sessionKey: "parent", reason: "created" });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      receipts.observe(client, "session.message", { sessionKey: "parent", messageId: "spawn" });
      if (!missing || client === 0) {
        receipts.observe(client, "session.message", { sessionKey: "child", messageId: "early" });
      }
    }
    receipts.trackForeground(["child"], false);
    if (missing) {
      expect(() => receipts.assertComplete()).toThrow('incomplete foreground fanout ["child"');
      return;
    }
    expect(() => receipts.assertComplete()).not.toThrow();
    receipts.observe(0, "session.message", { sessionKey: "next-child", messageId: "next" });
    receipts.observe(1, "session.message", { sessionKey: "next-child", messageId: "next" });
    receipts.trackForeground(["next-child"], false);
    expect(() => receipts.assertComplete()).not.toThrow();
  },
);

it.each(["one client", "all clients"])(
  "rejects a named committed injection omitted for %s",
  (missing) => {
    const receipts = createTeamStressFanoutReceipts(2, ["churn"]);
    if (missing === "one client") {
      receipts.observe(0, "session.message", { sessionKey: "churn", messageId: "committed" });
    }
    receipts.expectInjection("churn", "committed");
    expect(() => receipts.assertComplete()).toThrow(
      'incomplete chat.inject fanout ["churn","committed"]',
    );
  },
);

it.each([false, true])(
  "keeps an acknowledged injection pending until every client receives it (duplicate: %s)",
  (duplicate) => {
    const receipts = createTeamStressFanoutReceipts(2, ["churn"]);
    receipts.expectInjection("churn", "committed");
    const pending = ['["churn","committed"]'];
    expect(receipts.pendingInjections()).toEqual(pending);
    const payload = { sessionKey: "churn", messageId: "committed" };
    receipts.observe(0, "session.message", payload);
    if (duplicate) {
      receipts.observe(0, "session.message", payload);
    }
    expect(receipts.pendingInjections()).toEqual(pending);
    receipts.observe(1, "session.message", payload);
    expect(receipts.pendingInjections()).toEqual([]);
    if (duplicate) {
      expect(() => receipts.assertComplete()).toThrow("incomplete chat.inject fanout");
    } else {
      expect(() => receipts.assertComplete()).not.toThrow();
      expect(receipts.pendingInjections()).toEqual([]);
    }
  },
);

it.each(["session.message", "sessions.changed"])(
  "rejects different foreground %s deliveries even when aggregate counts match",
  (event) => {
    const receipts = createTeamStressFanoutReceipts(2, []);
    receipts.trackForeground(["foreground"]);
    for (const client of [0, 1]) {
      for (const kind of ["session.message", "sessions.changed"]) {
        receipts.observe(client, kind, {
          sessionKey: "foreground",
          messageId: kind === event ? `missing-on-peer-${client}` : "shared",
        });
      }
    }
    expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
  },
);

it("preserves built source bytes and native dynamic imports in the main isolate and workers", async () => {
  const root = temporary.make("team-stress-native-source-");
  fs.writeFileSync(path.join(root, "dependency.cjs"), "module.exports = {value: 42};");
  const source = 'export const load = () => import("./dependency.cjs");';
  fs.writeFileSync(path.join(root, "built.mjs"), source);
  const entry = path.join(root, "entry.mjs");
  fs.writeFileSync(
    entry,
    `import {Session} from "node:inspector/promises";
     import {Worker, isMainThread, parentPort} from "node:worker_threads";
     import {load} from "./built.mjs";
     const session = new Session();
     session.connect();
     let scriptId;
     session.on("Debugger.scriptParsed", ({params}) => {
       if (params.url === new URL("./built.mjs", import.meta.url).href) scriptId = params.scriptId;
     });
     await session.post("Debugger.enable");
     const {scriptSource} = await session.post("Debugger.getScriptSource", {scriptId});
     session.disconnect();
     const result = {source: scriptSource, value: (await load()).default.value};
     if (isMainThread) {
       const worker = new Worker(new URL(import.meta.url));
       worker.once("message", child => console.log(JSON.stringify({main: result, worker: child})));
     } else parentPort.postMessage(result);`,
  );
  const loader = new URL("../../scripts/perf/team-shape-stress-loader.mjs", import.meta.url);
  const { stdout } = await executeFile(
    resolveTestNodeExecPath(),
    ["--import", loader.href, entry],
    {
      cwd: root,
      timeout: 15_000,
    },
  );
  expect(JSON.parse(stdout)).toEqual({
    main: { source, value: 42 },
    worker: { source, value: 42 },
  });
});

it("loads source worker telemetry through built package exports without redirecting built imports", async () => {
  const root = temporary.make("team-stress-worker-telemetry-");
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist);
  for (const [name, subpath, symbol] of [
    ["normalization-core", "record-coerce", "isRecord"],
    ["worker-runtime", "lifecycle", "createRetainedOperation"],
  ]) {
    const pkg = path.join(root, "packages", name!);
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({
        name: `@openclaw/${name}`,
        type: "module",
        exports: { [`./${subpath}`]: `./dist/${subpath}.mjs` },
      }),
    );
    fs.writeFileSync(
      path.join(pkg, "dist", `${subpath}.mjs`),
      `export function ${symbol}() { throw new Error("No workers should need this operation"); }`,
    );
  }
  const worker = new URL("../../src/infra/worker-cpu.ts", import.meta.url);
  const loader = new URL("../../scripts/perf/team-shape-stress-loader.mjs", import.meta.url);
  const entry = path.join(dist, "entry.mjs");
  fs.writeFileSync(
    entry,
    `const {sampleTrackedWorkerMemory} = await import(${JSON.stringify(worker.href)});
     const builtImport = await import("@openclaw/normalization-core/record-coerce")
       .then(() => "incorrectly redirected", error => error.code);
     console.log(JSON.stringify({workers: sampleTrackedWorkerMemory().workerCount, builtImport}));`,
  );
  const { stdout } = await executeFile(
    resolveTestNodeExecPath(),
    ["--import", loader.href, entry],
    { cwd: root, timeout: 15_000 },
  );
  expect(JSON.parse(stdout)).toEqual({ workers: 0, builtImport: "ERR_MODULE_NOT_FOUND" });
});

it("loads each built entry's own package exports despite controller source aliases", async () => {
  const root = temporary.make("team-stress-build-roots-");
  fs.writeFileSync(path.join(root, "source.mjs"), 'export default "controller-source";');
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "stress-package": ["./source.mjs"] } } }),
  );
  const loader = new URL("../../scripts/perf/team-shape-stress-loader.mjs", import.meta.url);
  for (const side of ["base", "candidate"]) {
    const build = path.join(root, side);
    const pkg = path.join(build, "node_modules", "stress-package");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ type: "module", exports: "./compiled.mjs" }),
    );
    fs.writeFileSync(path.join(pkg, "compiled.mjs"), `export default ${JSON.stringify(side)};`);
    const entry = path.join(build, "entry.mjs");
    fs.writeFileSync(entry, 'import owner from "stress-package"; console.log(owner);');
    const { stdout } = await executeFile(
      resolveTestNodeExecPath(),
      ["--import", loader.href, entry],
      {
        cwd: root,
        env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") },
        timeout: 15_000,
      },
    );
    expect(stdout.trim()).toBe(side);
  }
});

it.each([" {", "{"])(
  "counts built policy preparation inside its measurement window (%s)",
  async (brace) => {
    const root = temporary.make("team-stress-policy-counts-");
    fs.writeFileSync(
      path.join(root, "operator-model-policy-fixture.mjs"),
      `export function prepareOperatorModelPolicy(value)${brace} prepareRefs(); return value; }
     export function restoreOperatorModelPolicySnapshot(value)${brace} return value; }
     function prepareRefs()${brace}}`,
    );
    const entry = path.join(root, "entry.mjs");
    fs.writeFileSync(
      entry,
      `import {prepareOperatorModelPolicy, restoreOperatorModelPolicySnapshot} from "./operator-model-policy-fixture.mjs";
     prepareOperatorModelPolicy("outside");
     process.emit("message", {channel: "team-shape-stress", action: "start"});
     if (prepareOperatorModelPolicy("inside") !== "inside") throw new Error("changed output");
     restoreOperatorModelPolicySnapshot({});
     process.emit("message", {channel: "team-shape-stress", action: "stop", output: ${JSON.stringify(root)}});`,
    );
    const loader = new URL("../../scripts/perf/team-shape-stress-loader.mjs", import.meta.url);
    await executeFile(resolveTestNodeExecPath(), ["--import", loader.href, entry], {
      cwd: root,
      env: { ...process.env, OPENCLAW_BENCH_OPERATOR_MODEL_POLICY_COUNTS: "1" },
      timeout: 15_000,
    });
    const result = JSON.parse(
      fs.readFileSync(path.join(root, "operator-model-policy-counts.json"), "utf8"),
    );
    expect(result.counts).toEqual({
      prepareOperatorModelPolicy: 1,
      restoreOperatorModelPolicySnapshot: 1,
      prepareRefs: 1,
      prepareSessionRowRecipient: 0,
    });
    expect(result.installed).toHaveLength(3);
  },
);

it.each([false, true])(
  "counts main-isolate receipt restoration only when guarded assignment succeeds (candidate: %s)",
  async (candidate) => {
    const root = temporary.make("team-stress-receipt-counts-");
    const durable = path.join(root, "session-actor-durable-fixture.mjs");
    fs.writeFileSync(
      durable,
      `export function settle(committed, entryReference) {
        let result;
        result = committed;
        return result;
      }`,
    );
    const owner = path.join(root, "session-actor-memory-owner-fixture.mjs");
    fs.writeFileSync(
      owner,
      candidate
        ? `export function restoreSessionActorCommittedOutcome(outcome, reference) {
  const {receipt} = outcome;
  if (receipt.entryReference !== undefined) {
    if (!reference || receipt.entryReference !== reference.writeToken) throw new Error("token mismatch");
    receipt.postimage.entry = reference.entry;
    delete receipt.entryReference;
  }
  return outcome;
}`
        : "export const baseline = true;",
    );
    const entry = path.join(root, "entry.mjs");
    fs.writeFileSync(
      entry,
      `import {Worker} from "node:worker_threads";
       import {settle} from "./session-actor-durable-fixture.mjs";
       import * as owner from "./session-actor-memory-owner-fixture.mjs";
       const key = Symbol.for("openclaw.benchmark.session-actor-receipt-retention");
       const entry = Object.freeze({sessionId: "synthetic"});
       const reference = {writeToken: "match", entry};
       const outcome = (phase, append) => ({receipt: {phase, transcript: {append}}});
       const restore = (token, supplied = reference) => {
         const committed = {receipt: {entryReference: token, postimage: {}}};
         owner.restoreSessionActorCommittedOutcome(committed, supplied);
         return committed;
       };
       settle(outcome("appendTranscriptEvent", {}), reference);
       if (${candidate}) restore("match");
       let acknowledgments = 0;
       process.send = () => { acknowledgments++; return true; };
       process.emit("message", {channel: "team-shape-stress", action: "start"});
       const original = outcome("patch");
       if (settle(original, reference) !== original) throw new Error("changed result");
       settle(outcome("appendTranscriptEvent", {}), reference);
       settle(outcome("appendToolResult", {}));
       settle(outcome("appendToolResult", {initialEntry: {}}), reference);
       settle(outcome("appendToolResult"), reference);
       if (${candidate}) {
         if (restore("match").receipt.postimage.entry !== entry) throw new Error("changed entry");
         restore("match", {writeToken: "match"});
         restore(undefined);
         let refused = false;
         try { restore("wrong"); } catch { refused = true; }
         if (!refused) throw new Error("lost token refusal");
       }
       const worker = new Worker(
         'const {parentPort} = require("node:worker_threads"); import(' + JSON.stringify(new URL("./session-actor-durable-fixture.mjs", import.meta.url).href) + ').then(({settle}) => { settle({receipt:{phase:"appendTranscriptEvent",transcript:{append:{}}}}, {}); parentPort.postMessage({hasCounters: Symbol.for("openclaw.benchmark.session-actor-receipt-retention") in globalThis}); });',
         {eval: true}
       );
       const workerResult = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
       await worker.terminate();
       process.emit("message", {channel: "team-shape-stress", action: "stop", output: ${JSON.stringify(root)}});
       settle(outcome("appendTranscriptEvent", {}), reference);
       if (${candidate}) restore("match");
       console.log(JSON.stringify({acknowledgments, workerResult, enabled: globalThis[key].enabled,
         numericStateOnly: Object.values(globalThis[key]).every(value => typeof value === "number")}));`,
    );
    const preload = new URL(
      "../../scripts/perf/session-actor-receipt-retention-preload.mjs",
      import.meta.url,
    );
    const { stdout } = await executeFile(
      resolveTestNodeExecPath(),
      ["--import", preload.href, entry],
      {
        cwd: root,
        timeout: 15_000,
      },
    );
    expect(JSON.parse(stdout)).toEqual({
      acknowledgments: 0,
      workerResult: { hasCounters: false },
      enabled: 0,
      numericStateOnly: true,
    });
    const result = JSON.parse(
      fs.readFileSync(path.join(root, "receipt-reference-counts.json"), "utf8"),
    );
    expect(result.counts).toEqual({
      committed: 5,
      committedWithHostPreimage: 4,
      appendShaped: 2,
      appendShapedWithHostPreimage: 1,
      appendInitializationOutcomes: 1,
      successfulRestores: candidate ? 2 : 0,
      successfulNonemptyRestores: candidate ? 1 : 0,
    });
    expect(result.installedHookCount).toBe(candidate ? 2 : 1);
    expect(result.installedHooks).toHaveLength(candidate ? 2 : 1);
    expect(result.installedHooks).toEqual(
      expect.arrayContaining([
        { hook: "committed-outcome", bundle: path.basename(durable) },
        ...(candidate ? [{ hook: "frozen-entry-restoration", bundle: path.basename(owner) }] : []),
      ]),
    );
    expect(result.endedAtEpochMs).toBeGreaterThanOrEqual(result.startedAtEpochMs);
    expect(result.scope).toContain("IPC span");
  },
);

it.each([
  [
    "session-actor-durable-bad.mjs",
    "export const unrelated = true;",
    "requires one result = committed; anchor",
  ],
  [
    "session-actor-durable-duplicate.mjs",
    "export function settle(committed, entryReference) { let result; result = committed; result = committed; return result; }",
    "requires one result = committed; anchor",
  ],
  [
    "session-actor-memory-owner-bad.mjs",
    "export function restoreSessionActorCommittedOutcome(outcome) { return outcome; }",
    "requires one receipt.postimage.entry = reference.entry; anchor",
  ],
])("refuses malformed receipt instrumentation in %s", async (bundle, source, error) => {
  const root = temporary.make("team-stress-receipt-bad-anchor-");
  const entry = path.join(root, bundle);
  fs.writeFileSync(entry, source);
  const preload = new URL(
    "../../scripts/perf/session-actor-receipt-retention-preload.mjs",
    import.meta.url,
  );
  await expect(
    executeFile(resolveTestNodeExecPath(), ["--import", preload.href, entry], {
      cwd: root,
      timeout: 15_000,
    }),
  ).rejects.toThrow(error);
});

it("refuses receipt counts when no committed-outcome hook was loaded", async () => {
  const root = temporary.make("team-stress-receipt-missing-hook-");
  const entry = path.join(root, "entry.mjs");
  fs.writeFileSync(
    entry,
    `process.emit("message", {channel:"team-shape-stress", action:"start"});
     process.emit("message", {channel:"team-shape-stress", action:"stop", output:${JSON.stringify(root)}});`,
  );
  const preload = new URL(
    "../../scripts/perf/session-actor-receipt-retention-preload.mjs",
    import.meta.url,
  );
  await expect(
    executeFile(resolveTestNodeExecPath(), ["--import", preload.href, entry], {
      cwd: root,
      timeout: 15_000,
    }),
  ).rejects.toThrow("requires one committed hook and at most one restore hook");
  expect(fs.existsSync(path.join(root, "receipt-reference-counts.json"))).toBe(false);
});

it("requires ten-minute evidence windows and marks explicit short runs as smoke", () => {
  const options = parseStressOptions(["--output", "/unused"]);
  expect(options).toMatchObject({
    durationMs: 600_000,
    smoke: false,
    clients: 65,
    agents: 4,
    pairs: 2,
    aaPairs: 0,
    pollMs: 25_000,
    listWeight: 16,
    roundMs: 60_000,
    churnMs: 6_000,
    operatorModelPolicy: false,
    workerHeapSnapshot: false,
    memoryLimitBytes: null,
  });
  expect(
    parseStressOptions(["--output", "/unused", "--smoke-seconds", "1", "--agents", "8"]),
  ).toMatchObject({
    durationMs: 1_000,
    smoke: true,
    agents: 8,
  });
  expect(parseStressOptions(["--output", "/unused", "--operator-model-policy"])).toMatchObject({
    operatorModelPolicy: true,
  });
  expect(parseStressOptions(["--output", "/unused", "--mode", "retention"])).toMatchObject({
    mode: "retention",
  });
  expect(parseStressOptions(["--output", "/unused", "--worker-heap-snapshot"])).toMatchObject({
    workerHeapSnapshot: true,
  });
  expect(
    parseStressOptions([
      "--output",
      "/unused",
      "--base",
      "/base",
      "--pairs",
      "3",
      "--aa-pairs",
      "2",
    ]),
  ).toMatchObject({ pairs: 3, aaPairs: 2 });
  for (const args of [
    ["--output", "/unused", "--minutes", "9"],
    ["--output", "/unused", "--clients", "1"],
    ["--output", "/unused", "--agents", "0"],
    ["--output", "/unused", "--runs", "0"],
    ["--output", "/unused", "--plugins", "3"],
    ["--output", "/unused", "--plugins", "41"],
    ["--output", "/unused", "--list-weight", "0"],
    ["--output", "/unused", "--list-weight", "65"],
    ["--output", "/unused", "--pairs", "0"],
    ["--output", "/unused", "--aa-pairs", "1"],
    ["--output", "/unused", "--base", "/base", "--pairs", "1", "--aa-pairs", "2"],
    ["--output", "/unused", "--mode", "invalid"],
    ["--output", "/unused", "--port", "18789"],
    ["--output", "/unused", "--port", "65536"],
  ]) {
    expect(() => parseStressOptions(args), JSON.stringify(args)).toThrow();
  }
});

it("requires an explicit valid heap memory budget", () => {
  const heapPreload = fileURLToPath(
    new URL("../../scripts/perf/sre-heap-ballast-preload.mjs", import.meta.url),
  );
  expect(
    parseStressOptions([
      "--output",
      "/unused",
      "--gateway-preload",
      heapPreload,
      "--memory-limit-mib",
      "4096",
    ]),
  ).toMatchObject({ memoryLimitBytes: 4 * 1024 ** 3 });
  for (const args of [
    ["--output", "/unused", "--gateway-preload", heapPreload],
    ["--output", "/unused", "--memory-limit-mib="],
    ["--output", "/unused", "--memory-limit-mib", "   "],
    ["--output", "/unused", "--memory-limit-mib", "0"],
    ["--output", "/unused", "--memory-limit-mib", "1.5"],
    ["--output", "/unused", "--memory-limit-mib", "9007199254740991"],
  ]) {
    expect(() => parseStressOptions(args), JSON.stringify(args)).toThrow();
  }
});

it.each(["timing", "allocation", "retention"])(
  "records real main-isolate %s evidence and settles telemetry once",
  async (mode) => {
    const output = temporary.make("team-stress-telemetry-");
    const telemetryModule = new URL(
      "../../scripts/perf/team-shape-stress-telemetry.ts",
      import.meta.url,
    );
    await executeFile(
      resolveTestNodeExecPath(),
      [
        "--input-type=module",
        "--eval",
        `import { setTimeout as delay } from 'node:timers/promises';
       const { startTeamStressTelemetry } = await import(${JSON.stringify(telemetryModule.href)});
       const stop = await startTeamStressTelemetry({output: ${JSON.stringify(output)}, allocations: ${mode !== "timing"}, retention: ${mode === "retention"}, intervalMs: 100});
       await delay(250);
       await Promise.all([stop(), stop()]);`,
      ],
      { cwd: fileURLToPath(new URL("../../", import.meta.url)), timeout: 15_000 },
    );
    const summary = JSON.parse(fs.readFileSync(path.join(output, "stress-telemetry.json"), "utf8"));
    const windows = fs
      .readFileSync(path.join(output, "stress-minutes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(summary.mode).toBe(mode === "timing" ? "untraced-timing" : `${mode}-diagnostic`);
    expect(summary.pid).not.toBe(process.pid);
    expect(summary.durationMs).toBeGreaterThanOrEqual(200);
    expect(summary.eventLoop.count).toBeGreaterThan(0);
    expect(summary.mainThreadCpuMs).toBeGreaterThanOrEqual(0);
    expect(summary.lastSample.memory.heapUsed).toBeGreaterThan(0);
    expect(summary.lastSample.memory.rss).toBeGreaterThan(0);
    expect(summary.initialMemory.heapUsed).toBeGreaterThan(0);
    expect(
      summary.initialHeapSpaces.some(
        (space: { space_name: string }) => space.space_name === "old_space",
      ),
    ).toBe(true);
    expect(summary.windows).toBe(windows.length);
    expect(windows.filter((window) => window.partial)).toHaveLength(1);
    expect(windows.at(-1).partial).toBe(true);
    expect(windows.every((window) => window.sampledAllocatedBytes === null)).toBe(
      mode !== "allocation",
    );
    expect(fs.existsSync(path.join(output, "stress-allocation.heapprofile"))).toBe(
      mode === "allocation",
    );
    expect(fs.existsSync(path.join(output, "stress-retention.heapprofile"))).toBe(
      mode === "retention",
    );
    expect(fs.existsSync(path.join(output, "stress-retained.heapsnapshot"))).toBe(
      mode === "retention",
    );
    if (mode === "timing") {
      expect(summary.samplingOptions).toBeNull();
    } else {
      expect(summary.samplingOptions).toMatchObject({
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: mode === "allocation",
      });
    }
    if (mode === "retention") {
      expect(summary.sampledAllocatedBytes).toBeNull();
      expect(summary.sampledSurvivorBytes).toBeGreaterThanOrEqual(0);
      expect(windows.every((window) => window.sampledSurvivorBytes === null)).toBe(true);
      const retained = JSON.parse(
        fs.readFileSync(path.join(output, "stress-retention.json"), "utf8"),
      );
      expect(retained.measuredWindowEndedAtEpochMs).toBe(summary.endedAtEpochMs);
      expect(retained.beforeCollection.atEpochMs).toBeGreaterThanOrEqual(summary.endedAtEpochMs);
      expect(retained.afterCollection.atEpochMs).toBeGreaterThanOrEqual(
        retained.beforeCollection.atEpochMs,
      );
      expect(retained.afterSnapshot.atEpochMs).toBeGreaterThanOrEqual(
        retained.afterCollection.atEpochMs,
      );
      const snapshot = JSON.parse(
        fs.readFileSync(path.join(output, retained.heapSnapshot), "utf8"),
      );
      expect(snapshot.snapshot.meta.node_fields).toContain("self_size");
      expect(snapshot.nodes.length).toBeGreaterThan(0);
      expect(snapshot.edges.length).toBeGreaterThan(0);
    }
  },
);

it("compares swapped pairs without mixing A/A controls or averaging tiny-base percentages", () => {
  const run = (side: StressRun["side"], pair: number, cpu: number): StressRun => ({
    resultDir: "/synthetic",
    side,
    pair,
    mode: "timing",
    smoke: false,
    durationMs: 600_000,
    metrics: { mainThreadCpuPercent: cpu, zeroCost: 0, missingCost: null },
    rpc: {},
    gc: {},
    stalls: { count: 0, totalMs: 0, maxMs: 0 },
    workerHeaps: undefined,
    rpcMinutes: [],
    nativeOldGenerationSamples: [],
    memoryScope: "synthetic comparison fixture",
  });
  const rows = compareStressRuns([
    run("base", 1, 1),
    run("candidate", 1, 3),
    run("candidate", 2, 80),
    run("base", 2, 100),
    { ...run("base", 1, 7), control: true },
    { ...run("candidate", 1, 9), control: true },
  ]);
  const cpu = rows.find((row) => !row.control && row.metric === "mainThreadCpuPercent");
  expect(cpu).toMatchObject({
    base: 50.5,
    candidate: 41.5,
    absolute: -9,
    pairs: 2,
    pairedDeltas: [2, -20],
  });
  expect(cpu?.percent).toBeCloseTo((-9 / 50.5) * 100);
  expect(rows.filter((row) => row.metric === "mainThreadCpuPercent")).toHaveLength(2);
  expect(rows.find((row) => row.control && row.metric === "mainThreadCpuPercent")).toMatchObject({
    base: 7,
    candidate: 9,
    absolute: 2,
    pairs: 1,
    pairedDeltas: [2],
  });
  expect(rows.find((row) => row.metric === "zeroCost")).toMatchObject({
    base: 0,
    absolute: 0,
    percent: null,
  });
  expect(rows.find((row) => row.metric === "missingCost")).toMatchObject({
    base: null,
    candidate: null,
    absolute: null,
    percent: null,
    pairs: 0,
    context: "inconclusive: missing paired metric",
  });
});

it("fails the stress run only on an RPC's final failure and names its error", () => {
  const summarize = (methods: Record<string, unknown>) => {
    const resultDir = temporary.make("team-stress-rpc-failures-");
    fs.writeFileSync(
      path.join(resultDir, "result.json"),
      JSON.stringify({
        completedTurns: 1,
        teamStress: { committedWrites: 1, prometheusScrapes: 1, rpcMinutes: [{ methods }] },
        memorySamples: [],
        samples: [
          {
            toolCalls: 1,
            toolResults: 1,
            rpc: Object.fromEntries(
              [
                "sessions.list",
                "chat.history",
                "chat.startup",
                "sessions.diff",
                "connect",
                "chat.inject",
              ].map((method) => [method, { latenciesMs: [1] }]),
            ),
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(resultDir, "stress-telemetry.json"),
      JSON.stringify({
        mode: "untraced-timing",
        durationMs: 600_000,
        mainThreadCpuPercent: 1,
        sampledAllocatedBytesPerSecond: null,
        gc: {},
        eventLoop: { count: 1, p95Ms: 1, p99Ms: 1, maxMs: 1 },
        stalls: { count: 0, totalMs: 0, maxMs: 0 },
        lastSample: { memory: { rss: 1024 ** 2, heapUsed: 1024 ** 2 } },
      }),
    );
    return () =>
      summarizeStressRun({ resultDir, side: "base", pair: 1, mode: "timing", smoke: false });
  };
  const unavailable = `chat.history: ${JSON.stringify({
    code: "UNAVAILABLE",
    message: "session run changed while reading history; reload the conversation",
    retryable: true,
    retryAfterMs: 250,
  })}`;
  // The stress poll retries this read, then the retry succeeds.
  const recovered = { errors: 0, retries: 0, errorSamples: [] as string[] };
  countStressRpcAttempt(recovered, { message: unavailable, retried: true });
  countStressRpcAttempt(recovered);
  expect(recovered).toEqual({ errors: 0, retries: 1, errorSamples: [`retried: ${unavailable}`] });
  expect(summarize({ "chat.history": recovered })).not.toThrow();

  const failed = { errors: 0, retries: 0, errorSamples: [] as string[] };
  countStressRpcAttempt(failed, { message: "sessions.list: socket closed", retried: false });
  expect(summarize({ "sessions.list": failed })).toThrow(
    "Stress workload contains failed RPCs: sessions.list x1: sessions.list: socket closed",
  );
});

it.each([false, true])("keeps partial worker evidence (%s)", (worktreeToolChurn) => {
  const capture = (side: StressRun["side"], reason?: string) => {
    const resultDir = temporary.make("team-stress-worker-census-");
    const workerMemoryMissing = reason ? [{ script: "fixture-worker", threadId: 2, reason }] : [];
    const workers = {
      workerCount: 2,
      workerHeapSampledCount: reason ? 1 : 2,
      workerHeapUsedBytes: (reason ? 1 : 10) * 1024 ** 2,
      workerArrayBuffersSampledCount: 1,
      workerMemoryCoverage: "partial",
      workerMemoryMissing,
    };
    fs.writeFileSync(
      path.join(resultDir, "result.json"),
      JSON.stringify({
        completedTurns: 1,
        worktreeToolChurn,
        teamStress: { committedWrites: 1, prometheusScrapes: 1, rpcMinutes: [] },
        memorySamples: [{ collectedGarbage: false, resources: { workers } }],
        samples: [
          {
            toolCalls: 1,
            toolResults: 1,
            rpc: Object.fromEntries(
              [
                "sessions.list",
                "chat.history",
                "chat.startup",
                "sessions.diff",
                ...(worktreeToolChurn ? [] : ["connect"]),
                "chat.inject",
              ].map((method) => [method, { latenciesMs: [1] }]),
            ),
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(resultDir, "stress-telemetry.json"),
      JSON.stringify({
        mode: "untraced-timing",
        durationMs: 600_000,
        mainThreadCpuPercent: 1,
        sampledAllocatedBytesPerSecond: null,
        gc: {},
        eventLoop: { count: 1, p95Ms: 1, p99Ms: 1, maxMs: 1 },
        stalls: { count: 0, totalMs: 0, maxMs: 0 },
        lastSample: { memory: { rss: 1024 ** 2, heapUsed: 1024 ** 2 } },
      }),
    );
    return summarizeStressRun({ resultDir, side, pair: 1, mode: "timing", smoke: false });
  };
  const base = capture("base");
  expect(base.metrics.workerHeapMiB).toBe(10);
  for (const reason of ["pending", "stale", "unavailable"]) {
    const candidate = capture("candidate", reason);
    expect(candidate.workerHeaps?.workerHeapUsedBytes).toBe(1024 ** 2);
    expect(candidate.metrics.workerMemoryMissing).toBe(1);
    expect(candidate.metrics.workerHeapMiB).toBeNull();
    expect(
      compareStressRuns([base, candidate]).find((row) => row.metric === "workerHeapMiB"),
    ).toMatchObject({
      absolute: null,
      percent: null,
      pairs: 0,
      context: "inconclusive: missing paired metric",
    });
  }
});

it.each(["//#region ", "// ", "//!"])(
  "ranks allocating self bytes across stacks and preserves source-mapping uncertainty (%s)",
  async (label) => {
    const root = temporary.make("survivor-leaf-rank-");
    fs.mkdirSync(path.join(root, "dist"));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(
      path.join(root, "src/owner.ts"),
      "// fixture\nexport function allocate() {}\n",
    );
    const built = path.join(root, "dist/owner.js");
    fs.writeFileSync(
      built,
      `${label}src/owner.ts\nfunction allocate() {}\n${label.startsWith("//#region") ? "//#endregion" : `${label}src/other.ts`}\n`,
    );
    const mapped = path.join(root, "dist/mapped.js");
    fs.writeFileSync(mapped, "function mapped() {}\n//# sourceMappingURL=mapped.js.map\n");
    fs.writeFileSync(
      `${mapped}.map`,
      JSON.stringify({
        version: 3,
        sourceRoot: "../src/",
        sources: ["mapped.ts"],
        names: [],
        mappings: "AAAA",
      }),
    );
    const leaf = (functionName: string, bytes: number, url = "", lineNumber = -1) => ({
      id: 1,
      selfSize: bytes,
      callFrame: { functionName, url, lineNumber, columnNumber: 0 },
      children: [] as unknown[],
    });
    const mib = 1024 ** 2;
    const wrapper = leaf("wrapper", mib);
    wrapper.children.push(leaf("allocate", 8 * mib, pathToFileURL(built).href, 1));
    const head = leaf("root", 0);
    head.children.push(
      wrapper,
      leaf("allocate", 4 * mib, pathToFileURL(built).href, 1),
      leaf("mapped", 2 * mib, pathToFileURL(mapped).href, 0),
      leaf("nativeLeaf", 3 * mib),
    );
    const capture = path.join(root, "capture.heapprofile");
    fs.writeFileSync(capture, JSON.stringify({ head }));
    const report = JSON.parse(
      (
        await executeFile(
          process.execPath,
          [
            "scripts/perf/survivor-leaf-rank.mjs",
            capture,
            "--minutes",
            "2",
            "--source-root",
            root,
            "--format",
            "json",
          ],
          { encoding: "utf8" },
        )
      ).stdout,
    );
    expect(report.totalSelfBytes).toBe(18 * mib);
    expect(
      report.rows.map((row: { functionName: string; survivorMiBPerMinute: number }) => [
        row.functionName,
        row.survivorMiBPerMinute,
      ]),
    ).toEqual([
      ["allocate", 6],
      ["nativeLeaf", 1.5],
      ["mapped", 1],
      ["wrapper", 0.5],
    ]);
    expect(report.rows[0]).toMatchObject({
      source: { file: "src/owner.ts", line: 2 },
      mapping: "region+unique-declaration (inferred)",
      nodes: 2,
    });
    expect(report.rows[1]).toMatchObject({ mapping: "unmapped", source: { line: null } });
    expect(report.rows[2]).toMatchObject({
      mapping: "source-map",
      source: { file: "src/mapped.ts", line: 1 },
    });
  },
);
