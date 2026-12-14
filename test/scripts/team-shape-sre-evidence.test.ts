import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import {
  controlSrePreload,
  stopSrePreload,
  preloadEvidenceProblem,
  hasPreparedHeapPressure,
} from "../../scripts/perf/team-shape-preload.ts";
import {
  startSreFaultModes,
  prepareSreFixturePlugins,
  settleSreCutoff,
  resolveRefusedCallStormOptions,
  stormEvidenceProblem,
  probeEvidenceProblem,
} from "../../scripts/perf/team-shape-sre.ts";
import {
  createTeamStressFanoutReceipts,
  createTeamStressCommittedReceiptReader,
} from "../../scripts/perf/team-shape-stress-receipts.ts";
import {
  stressHarnessTree,
  stressBuildDigest,
  stressBuildMatches,
} from "../../scripts/perf/team-shape-stress.ts";
import { judgeUsabilityTargets } from "../../scripts/perf/team-shape-usability-targets.ts";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
} from "../../src/config/runtime-snapshot.js";
import { projectChatDisplayMessage } from "../../src/gateway/chat-display-projection.js";
import {
  transcriptMessage,
  useTranscriptFixture,
} from "../../src/gateway/session-transcript-fixtures.test-support.js";
import {
  createNestedToolActivity,
  nestedToolActivityContent,
} from "../../src/sessions/nested-tool-activity.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { GatewaySessionRowEvents } from "../../ui/src/api/gateway-session-row-events.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);

it("rejects pressure lost during collected baseline diagnostics", () => {
  const target = { heapSizeLimitBytes: 2 ** 31, goalBytes: Math.floor(2 ** 31 * 0.8) };
  expect(hasPreparedHeapPressure(target, target.goalBytes)).toBe(true);
  expect(hasPreparedHeapPressure(target, target.goalBytes - 2 * 1024 ** 2)).toBe(true);
  expect(hasPreparedHeapPressure(target, target.goalBytes - 3 * 1024 ** 2)).toBe(false);
  expect(hasPreparedHeapPressure(undefined, target.goalBytes)).toBe(false);
  expect(hasPreparedHeapPressure({ ...target, goalBytes: 1 }, target.goalBytes)).toBe(false);
  expect(hasPreparedHeapPressure(target, target.heapSizeLimitBytes + 1)).toBe(false);
});

it("loads real Workboard scope metadata for SRE baseline and storm fixtures", () => {
  const baseline = {
    plugins: {
      enabled: false,
      allow: ["openai"],
      entries: {
        openai: { enabled: true },
        workboard: { enabled: false, config: { retained: true } },
      },
    },
  };
  const storm = structuredClone(baseline);
  prepareSreFixturePlugins(baseline);
  prepareSreFixturePlugins(storm);
  prepareSreFixturePlugins(storm);
  expect(storm).toEqual(baseline);
  const standalone: import("../../src/config/types.openclaw.js").OpenClawConfig = {
    plugins: { enabled: false },
  };
  prepareSreFixturePlugins(standalone);
  expect(standalone.plugins).toEqual({
    enabled: true,
    entries: { workboard: { enabled: true } },
  });
  const unrestricted = {
    plugins: { enabled: true, allow: [], entries: { openai: { enabled: true } } },
  };
  prepareSreFixturePlugins(unrestricted);
  expect(unrestricted.plugins).toEqual({
    enabled: true,
    allow: [],
    entries: { openai: { enabled: true }, workboard: { enabled: true } },
  });
  expect(baseline.plugins).toEqual({
    enabled: true,
    allow: ["openai", "workboard"],
    entries: {
      openai: { enabled: true },
      workboard: { enabled: true, config: { retained: true } },
    },
  });
});

describe("committed stress receipt reader", () => {
  const fixture = useTranscriptFixture("stress-receipt-reader-");
  it("prepares fixture runtime config and reads its configured store", async () => {
    const message = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call",
      isError: false,
      content: [{ type: "text", text: "fixture receipt" }],
    };
    const scope = await fixture.writeTranscript("receipt", [
      transcriptMessage("committed", null, message),
    ]);
    clearRuntimeConfigSnapshot();
    expect(getRuntimeConfigSnapshot()).toBeNull();
    const config = { session: { store: scope.storePath } };
    const read = await createTeamStressCommittedReceiptReader(config, {
      OPENCLAW_STATE_DIR: fixture.path("unrelated-state"),
    });
    expect(getRuntimeConfigSnapshot()).toBe(config);
    await expect(read(scope.sessionKey, scope.sessionId, "committed")).resolves.toEqual({
      ...message,
      __openclaw: expect.objectContaining({ id: "committed", seq: 1 }),
    });
    await expect(read(scope.sessionKey, scope.sessionId, "missing")).resolves.toBeUndefined();
  });
});
it("detects a rebuilt selected distribution before accepting its old identity", async () => {
  const directory = temporary.make("selected-build-");
  const dist = path.join(directory, "dist");
  fs.mkdirSync(dist);
  const entry = path.join(dist, "entry.js");
  fs.writeFileSync(entry, "import './chunk.js';");
  fs.writeFileSync(path.join(dist, "chunk.js"), "export const value=1;");
  const buildInfo = { commit: "a".repeat(40), buildId: "fixture" };
  fs.writeFileSync(path.join(dist, "build-info.json"), JSON.stringify(buildInfo));
  const { createHash } = await import("node:crypto");
  const identity = {
    directory,
    entry,
    entrySha256: createHash("sha256").update(fs.readFileSync(entry)).digest("hex"),
    distSha256: await stressBuildDigest(dist, directory),
    buildInfo,
  };
  expect(await stressBuildMatches(identity)).toBe(true);
  expect(await stressBuildMatches({ ...identity, distSha256: null })).toBe(false);
  expect(await stressBuildMatches({ ...identity, distSha256: undefined })).toBe(false);
  fs.writeFileSync(path.join(dist, "chunk.js"), "export const value=2;");
  expect(await stressBuildMatches(identity)).toBe(false);
  identity.distSha256 = await stressBuildDigest(dist, directory);
  expect(await stressBuildMatches(identity)).toBe(true);
  fs.writeFileSync(
    path.join(dist, "build-info.json"),
    JSON.stringify({ ...buildInfo, buildId: "rebuilt" }),
  );
  expect(await stressBuildMatches(identity)).toBe(false);
});

it("checks bodies delivered to optional-only viewers without requiring omitted bodies", () => {
  const envelope = {
    sessionKey: "parent",
    messageId: "one",
    messageSeq: 1,
    session: { hasActiveRun: true },
  };
  const body = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "call",
    isError: false,
    content: "text",
  };
  const check = (messages: Array<unknown>) => {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: () => true,
      requiresBody: () => false,
    });
    receipts.trackForeground(["parent"], false);
    for (const [client, message] of messages.entries()) {
      receipts.observe(client, "session.message", {
        ...envelope,
        ...(message === undefined ? {} : { message }),
      });
    }
    receipts.assertComplete();
  };
  expect(() => check([undefined, undefined])).not.toThrow();
  expect(() => check([body, undefined])).not.toThrow();
  expect(() => check([body, body])).not.toThrow();
  expect(() => check([body, { ...body, toolCallId: "different" }])).toThrow("disagree");
  expect(() => check([body, { ...body, content: "different" }])).toThrow("disagree");
  expect(() => check([body, { ...body, toolCallId: undefined }])).toThrow("malformed");
  expect(() => check([body, { role: "toolResult" }])).toThrow("malformed");
  for (const malformed of [
    null,
    { ...body, content: [{ type: "text", text: "valid" }, null] },
    { ...body, content: [{ type: "text", text: "valid" }, { type: "text" }] },
  ]) {
    expect(() => check([body, malformed])).toThrow("malformed");
  }
  const { isError: _isError, ...ordinarySuccess } = body;
  expect(() => check([ordinarySuccess])).not.toThrow();
});

it("binds the baseline to a clean full harness tree, including package decoder changes", () => {
  const root = temporary.make("harness-tree-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-q");
  fs.mkdirSync(path.join(root, "packages/gateway-client/src"), { recursive: true });
  const decoder = path.join(root, "packages/gateway-client/src/websocket-data.ts");
  fs.writeFileSync(decoder, "export const decode = 1;");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture",
  );
  const first = stressHarnessTree(root);
  expect(first).toMatch(/^[a-f0-9]{40}$/);
  fs.writeFileSync(decoder, "export const decode = 2;");
  expect(stressHarnessTree(root)).toBeNull();
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "changed decoder",
  );
  expect(stressHarnessTree(root)).not.toBe(first);
});

it("retains an invalid grant result when other clients in the setup batch are cancelled", async () => {
  let clients = 0;
  const recorder = await startSreFaultModes({
    connectParams: {},
    paramsFor: () => ({}),
    storm: resolveRefusedCallStormOptions({ preset: "workboard-forbidden" }),
    createClient: () => {
      const first = clients++ === 0;
      const pending = Promise.withResolvers<void>();
      return {
        waitOpen: () => (first ? Promise.resolve() : pending.promise),
        close: () => {
          if (!first) {
            pending.reject(new Error("closed"));
          }
        },
        request: async () => ({
          type: "res",
          id: "fixture",
          ok: true,
          payload: { auth: { scopes: ["operator.admin"] } },
        }),
      };
    },
  });
  expect(clients).toBe(8);
  expect(recorder.setupInvalid).toContain("privileges");
  await recorder.stop();
  expect((await recorder.summarize(0)).storm).toMatchObject({
    valid: false,
    invalidReason: "unverified or unexpected connection privileges",
  });
  await recorder.dispose();
});

it("records an owner-interrupted probe as cancellation, not Gateway unavailability", async () => {
  const abort = new AbortController();
  const issued = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{
    type: "res";
    id: string;
    ok: boolean;
    payload?: unknown;
  }>();
  const recorder = await startSreFaultModes({
    signal: abort.signal,
    connectParams: {},
    paramsFor: () => ({}),
    probes: { intervalMs: 5000, stopSessionKey: "fixture" },
    createClient: () => ({
      waitOpen: async () => {},
      close: () => pending.reject(new Error("closed")),
      request: async (method) => {
        if (method === "health") {
          issued.resolve();
          return pending.promise;
        }
        return {
          type: "res",
          id: "fixture",
          ok: true,
          payload:
            method === "connect"
              ? { auth: { scopes: ["operator.read", "operator.admin"] } }
              : method === "chat.abort"
                ? { ok: true, aborted: false, runIds: [] }
                : { shutdownBudget: { activeWork: { rootRequests: 0 } } },
        };
      },
    }),
  });
  recorder.beginMeasurementWindow(Date.now());
  await issued.promise;
  abort.abort();
  await recorder.stop();
  const summary = await recorder.summarize(0);
  expect(summary.probes?.failure).toBeTruthy();
  expect(summary.probes?.byMethod.health?.codes).toEqual({ HARNESS_CANCELLED: 1 });
  await recorder.dispose();
});

it.each([
  { exitCode: null, signal: undefined, verdict: "NOT MEASURED" },
  { exitCode: null, signal: "SIGTERM", verdict: "FAIL" },
  { exitCode: 0, signal: null, verdict: "PASS" },
])("requires a confirmed zero exit for T4: %j", ({ exitCode, signal, verdict }) => {
  const rows = judgeUsabilityTargets({
    restarts: [{ shutdownMs: 10, deadlineMs: 100, deadlineReached: false, exitCode, signal }],
  });
  expect(rows.find((row) => row.id === "T4")?.verdict).toBe(verdict);
});

it("retains a known root-quiescence breach without enough samples for a slope", () => {
  const rows = judgeUsabilityTargets({
    rootRequests: {
      samples: [
        { elapsedMs: 0, count: 1 },
        { elapsedMs: 60000, count: 2 },
      ],
      quiesce: 20,
    },
  });
  expect(rows.find((row) => row.id.startsWith("T5"))?.verdict).toBe("FAIL");
});
it.for([false, true])(
  "writes evidence only after preparation and measured controls (prepare: %s)",
  async (prepare, { signal }) => {
    const root = temporary.make("preload-ipc-");
    const output = path.join(root, "sre-preload.json");
    const moduleUrl = new URL("../../scripts/perf/sre-preload-evidence.mjs", import.meta.url).href;
    const script = `import {installPreloadEvidence} from ${JSON.stringify(moduleUrl)};
    let start=0,end=0,prepared=false;
    installPreloadEvidence("root-pileup",new URL(${JSON.stringify(moduleUrl)}),
      value=>{start=value},value=>{end=value},()=>({start,end,prepared}),
      ${prepare ? "()=>{prepared=true}" : "undefined"});
    process.on("message",m=>{if(m.fixtureShutdown)process.disconnect()});
    process.send("ready");`;
    const abort = new AbortController();
    let failure: unknown;
    let start = 0;
    const status = await runManagedCommand({
      bin: process.execPath,
      args: ["--input-type=module", "-e", script],
      env: { ...process.env, OPENCLAW_SRE_EVIDENCE_PATH: output },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      timeoutMs: 10_000,
      signal: AbortSignal.any([signal, abort.signal]),
      onReady(child) {
        void (async () => {
          await once(child, "message");
          if (prepare) {
            await expect(controlSrePreload(child, "start", { start: Date.now() })).rejects.toThrow(
              "refused",
            );
            await expect(controlSrePreload(child, "prepare")).resolves.toEqual({
              start: 0,
              end: 0,
              prepared: true,
            });
            expect(fs.existsSync(output)).toBe(false);
          }
          start = Date.now();
          await controlSrePreload(child, "start", { start });
          await controlSrePreload(child, "stop", { start, end: start + 1000 });
          child.send({ fixtureShutdown: true });
        })().catch((error: unknown) => {
          failure = error;
          abort.abort();
        });
      },
    });
    expect(failure).toBeUndefined();
    expect(status).toBe(0);
    const evidence = JSON.parse(fs.readFileSync(output, "utf8"));
    if (prepare) {
      expect(evidence.preparedAt).toBeLessThanOrEqual(start);
      expect(evidence.preparedAt).toBeGreaterThanOrEqual(evidence.initializedAt);
    }
    expect(evidence).toMatchObject({
      format: "openclaw-team-sre-preload-v1",
      mode: "root-pileup",
      window: { start, end: start + 1000 },
      effect: { start, end: start + 1000, prepared: prepare },
    });
  },
);
it("requires every preset client and method, not just matching aggregate counts", () => {
  const storm = resolveRefusedCallStormOptions({ preset: "workboard-forbidden" })!;
  const window = { start: 1, end: 4001 };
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
  const evidence = {
    ...storm,
    valid: true,
    window,
    grantedScopes: storm.scopes,
    calls: 108,
    participants: Array.from({ length: 27 }, (_, connection) => ({ connection, coverage })),
    byMethod: Object.fromEntries(
      storm.methods.map((method) => [
        method,
        {
          count: 54,
          p99Ms: 2,
          codes: { FORBIDDEN: 54 },
          messages: { "missing scope: operator.read": 54 },
        },
      ]),
    ),
  };
  expect(stormEvidenceProblem(evidence, storm, window)).toBeUndefined();
  for (const participants of [
    evidence.participants.slice(1),
    evidence.participants.map((p) => ({ ...p, connection: 0 })),
    evidence.participants.map((p, i) => (i === 26 ? { ...p, coverage: {} } : p)),
  ]) {
    expect(stormEvidenceProblem({ ...evidence, participants }, storm, window)).toBeTruthy();
  }
  expect(
    stormEvidenceProblem(
      {
        ...evidence,
        byMethod: Object.fromEntries(
          storm.methods.map((method) => [
            method,
            {
              count: 54,
              p99Ms: 2,
              codes: { FORBIDDEN: 54 },
              messages: { "missing scope: operator.admin": 54 },
            },
          ]),
        ),
      },
      storm,
      window,
    ),
  ).toBeTruthy();
});

it("cancels and joins an in-progress setup batch without opening later clients", async () => {
  const abort = new AbortController();
  const closes: ReturnType<typeof vi.fn>[] = [];
  const starting = startSreFaultModes({
    signal: abort.signal,
    connectParams: {},
    paramsFor: () => ({}),
    storm: resolveRefusedCallStormOptions({ preset: "workboard-forbidden" }),
    createClient: () => {
      const pending = Promise.withResolvers<void>();
      const close = vi.fn(() => pending.reject(new Error("closed")));
      closes.push(close);
      return {
        close,
        waitOpen: () => pending.promise,
        request: async () => ({ type: "res", id: "unused", ok: true }),
      };
    },
  });
  expect(closes).toHaveLength(8);
  abort.abort();
  await expect(starting).rejects.toThrow(/closed|aborted/);
  expect(closes).toHaveLength(8);
  expect(closes.every((close) => close.mock.calls.length > 0)).toBe(true);
});

it("withholds paired comparisons after probe cancellation but retains full-window outages", () => {
  const window = { start: 1, end: 1001 };
  const span = {
    first: 1,
    last: 501,
    completed: 503,
    longestGapMs: 498,
    calls: 2,
    lastDurationMs: 2,
  };
  const probes = {
    window,
    intervalMs: 500,
    coverage: { health: span, "chat.abort": span },
    byMethod: {
      health: { count: 0, p99Ms: null, codes: { RPC_TRANSPORT: 2 } },
      "chat.abort": { count: 2, p99Ms: 2, codes: { IDLE: 2 } },
    },
  };
  expect(probeEvidenceProblem(probes, window, 500)).toBeUndefined();
  expect(probeEvidenceProblem(probes, window)).toBeTruthy();
  expect(
    probeEvidenceProblem(
      {
        ...probes,
        byMethod: {
          ...probes.byMethod,
          "chat.abort": { count: 0, p99Ms: null, codes: { IDLE: 2 } },
        },
      },
      window,
      500,
    ),
  ).toBeTruthy();
  expect(
    probeEvidenceProblem({ ...probes, failure: "chat.abort probe: NOT_IDLE" }, window, 500),
  ).toBeTruthy();
  expect(probeEvidenceProblem(probes, { start: 2, end: 1002 }, 500)).toBeTruthy();
});

it("validates attained built-in preload effects against this source and workload window", () => {
  const resultDir = temporary.make("sre-preload-evidence-");
  const run = { resultDir, workloadWindow: { start: 1000, end: 11000 } };
  const sha256 = "a".repeat(64);
  const save = (mode: string, effect: unknown, delta = {}) =>
    fs.writeFileSync(
      path.join(resultDir, "sre-preload.json"),
      JSON.stringify({
        format: "openclaw-team-sre-preload-v1",
        mode,
        sourceSha256: sha256,
        initializedAt: 900,
        ...(mode === "heap-limit" ? { preparedAt: 950 } : {}),
        window: run.workloadWindow,
        effect,
        ...delta,
      }),
    );
  const heap = {
    heapSizeLimitBytes: 2 ** 31,
    goalBytes: Math.floor(2 ** 31 * 0.8),
    usedHeapAfterBytes: Math.floor(2 ** 31 * 0.8),
    startSample: {
      at: 1000,
      heapSizeLimitBytes: 2 ** 31,
      usedHeapBytes: Math.floor(2 ** 31 * 0.8),
    },
    stopSample: {
      at: 11000,
      heapSizeLimitBytes: 2 ** 31,
      usedHeapBytes: Math.floor(2 ** 31 * 0.8),
    },
  };
  save("heap-limit", heap);
  expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeUndefined();
  for (const preparedAt of [undefined, 899, 1100]) {
    save("heap-limit", heap, { preparedAt });
    expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeTruthy();
  }
  for (const effect of [
    { ...heap, usedHeapAfterBytes: 0 },
    { ...heap, goalBytes: 1 },
    { ...heap, startSample: { ...heap.startSample, usedHeapBytes: 1 } },
    { ...heap, stopSample: { ...heap.stopSample, usedHeapBytes: 1 } },
  ]) {
    save("heap-limit", effect);
    expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeTruthy();
  }
  save("root-pileup", {
    everyMs: 3000,
    held: 3,
    retired: 0,
    refused: 0,
    attempts: 3,
    first: 4000,
    last: 10000,
    longestGapMs: 3000,
  });
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeUndefined();
  for (const effect of [
    {
      everyMs: 3000,
      held: 3,
      retired: 1,
      refused: 0,
      attempts: 3,
      first: 4000,
      last: 10000,
      longestGapMs: 3000,
    },
    {
      everyMs: 3000,
      held: 2,
      refused: 0,
      attempts: 2,
      first: 4000,
      last: 10000,
      longestGapMs: 7000,
    },
    {
      everyMs: 3000,
      held: 1,
      refused: 2,
      attempts: 3,
      first: 4000,
      last: 10000,
      longestGapMs: 3000,
    },
  ]) {
    save("root-pileup", effect);
    expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeTruthy();
  }
  save("root-pileup", { everyMs: 3000, held: 1, refused: 0, attempts: 1, first: 4000, last: 4000 });
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeTruthy();
  save("heap-limit", heap, { window: { start: 1, end: 10001 } });
  expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeTruthy();
  expect(preloadEvidenceProblem(run, { mode: "unverified", sha256 }, false)).toBeUndefined();
});

it("separates strict event parity from optional body delivery and compares tool identity", () => {
  const envelope = { sessionKey: "parent", messageId: "one", session: { hasActiveRun: true } };
  const body = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "one",
    isError: false,
    content: "text",
  };
  const strict = createTeamStressFanoutReceipts(2, [], { requiresBody: (i) => i === 0 });
  strict.trackForeground(["parent"], false);
  strict.observe(0, "session.message", { ...envelope, message: body });
  strict.observe(1, "session.message", envelope);
  expect(() => strict.assertComplete()).not.toThrow();
  for (const changed of [
    { ...body, toolCallId: undefined },
    { ...body, isError: true },
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
    receipts.trackForeground(["parent"], false);
    receipts.observe(0, "session.message", { ...envelope, message: body });
    receipts.observe(1, "session.message", { ...envelope, message: changed });
    expect(() => receipts.assertComplete()).toThrow();
  }
});

it("rejects empty tool bodies without identifying structure even when every viewer agrees", () => {
  for (const message of [
    { role: "toolResult", content: [] },
    { role: "custom", customType: "openclaw.nested-tool.v1", details: { result: { content: [] } } },
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        messageId: "one",
        message,
      });
    }
    expect(() => receipts.assertComplete()).toThrow();
  }
});

it("keeps a confirmed restart failure when another restart has incomplete evidence", () => {
  const rows = judgeUsabilityTargets({
    restarts: [
      { shutdownMs: 1, deadlineMs: Number.NaN, deadlineReached: false, exitCode: 0 },
      { shutdownMs: 10, deadlineMs: 100, deadlineReached: false, exitCode: 1 },
    ],
  });
  expect(rows.find((row) => row.id === "T4")?.verdict).toBe("FAIL");
  expect(rows.find((row) => row.id === "T4")?.measured).toContain("1 confirmed failures");
});

it("compares whole delivered messages, including stop reasons and nested inputs", () => {
  const pairs = [
    [
      { role: "assistant", content: "same", stopReason: "stop" },
      { role: "assistant", content: "same", stopReason: "error" },
    ],
    ["one", "two"].map((input) => ({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      details: { toolName: "read", toolCallId: "one", input, result: { content: [] } },
    })),
  ];
  for (const messages of pairs) {
    const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
    receipts.trackForeground(["parent"], false);
    messages.forEach((message, client) =>
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        messageId: "one",
        messageSeq: 1,
        message,
      }),
    );
    expect(() => receipts.assertComplete()).toThrow("disagree");
  }
});

it.each([undefined, [], ["operator.read"]])(
  "rejects underprivileged probe grants %j before sampling",
  async (scopes) => {
    const methods: string[] = [];
    const close = vi.fn();
    await expect(
      startSreFaultModes({
        connectParams: {},
        paramsFor: () => ({}),
        probes: { intervalMs: 5000, stopSessionKey: "fixture" },
        createClient: () => ({
          close,
          waitOpen: async () => {},
          request: async (method) => {
            methods.push(method);
            return { type: "res", id: "fixture", ok: true, payload: { auth: { scopes } } };
          },
        }),
      }),
    ).rejects.toThrow("probe connection lacks required grants");
    expect(methods).toEqual(["connect"]);
    expect(close).toHaveBeenCalledOnce();
  },
);

it("rejects an unignored output directory before creating campaign state", () => {
  const build = temporary.make("output-preflight-build-");
  fs.mkdirSync(path.join(build, "dist"));
  fs.writeFileSync(path.join(build, "dist/entry.js"), "export {};");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const output = path.join(root, `team-stress-unignored-${path.basename(build)}`);
  expect(fs.existsSync(output)).toBe(false);
  let failure: unknown;
  try {
    execFileSync(
      resolveTestNodeExecPath(),
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/perf/team-shape-stress.ts",
        "--candidate",
        build,
        "--output",
        output,
        "--mode",
        "timing",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 25_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({ status: 1 });
  expect(String((failure as { stderr?: string })?.stderr)).toContain("--output must be outside");
  expect(fs.existsSync(output)).toBe(false);
}, 30_000);

it("validates structured tool-call blocks before certifying identical delivery", () => {
  const call = { type: "toolCall", id: "call", name: "read", arguments: { path: "fixture" } };
  for (const block of [
    call,
    { type: "toolCall" },
    { ...call, id: "" },
    { ...call, name: undefined },
    { ...call, arguments: null },
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        messageId: "one",
        message: { role: "assistant", content: [block] },
      });
    }
    if (block === call) {
      expect(() => receipts.assertComplete()).not.toThrow();
    } else {
      expect(() => receipts.assertComplete()).toThrow("malformed");
    }
  }
});

it.each(["text", "image"])(
  "verifies omitted roster frames from actual public nested-tool %s projection",
  async (kind) => {
    const stored = createNestedToolActivity({
      runId: "run",
      scopeId: "scope",
      afterEntryId: null,
      startOrder: 0,
      toolCallId: "call",
      toolName: "read",
      input: { path: "fixture" },
      result: {
        content:
          kind === "image"
            ? [{ type: "image", mimeType: "image/png", data: "AA==" }]
            : [{ type: "text", text: "done" }],
      },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    });
    const projected = projectChatDisplayMessage(stored);
    expect(projected).not.toHaveProperty("details");
    expect(projected?.content).toHaveLength(2);
    if (kind === "image") {
      expect(projected).toMatchObject({
        content: [
          { type: "toolCall" },
          { content: [{ type: "image", omitted: true, bytes: 1, mimeType: "image/png" }] },
        ],
      });
    }
    for (const canonical of [
      stored,
      undefined,
      { ...stored, details: { ...stored.details, isError: true } },
      { ...stored, details: { ...stored.details, toolCallId: "different" } },
      { ...stored, details: { ...stored.details, toolName: "exec" } },
      { ...stored, display: false },
    ]) {
      const receipts = createTeamStressFanoutReceipts(3, [], {
        optionalRosterClient: (client) => client === 2,
        requiresBody: (client) => client !== 2,
      });
      receipts.trackForeground(["parent"], false);
      for (const client of [0, 1]) {
        receipts.observe(client, "session.message", {
          sessionKey: "parent",
          sessionId: "fixture-session",
          messageId: "message",
          messageSeq: 4,
          hasActiveRun: true,
          session: { sessionId: "fixture-session", hasActiveRun: true },
          message: projected,
        });
      }
      expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
      receipts.seal();
      const read = vi.fn(async () => canonical);
      await receipts.verifyCommittedReceipts(read);
      expect(read).toHaveBeenCalledExactlyOnceWith("parent", "fixture-session", "message");
      if (canonical === stored) {
        expect(() => receipts.assertComplete()).not.toThrow();
      } else {
        expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
      }
    }
    if (!projected || !Array.isArray(projected.content)) {
      throw new Error("Expected actual nested-tool display projection");
    }
    const [call, result] = projected.content;
    for (const content of [
      [result],
      [{ ...call, id: "wrong" }, result],
      [{ ...call, name: "wrong" }, result],
      [call, { ...result, isError: undefined }],
      [call, result, result],
      [
        call,
        {
          ...result,
          content: [{ type: "image", mimeType: "image/png", omitted: true, bytes: -1 }],
        },
      ],
    ]) {
      const receipts = createTeamStressFanoutReceipts(3, [], {
        optionalRosterClient: (client) => client === 2,
        requiresBody: (client) => client !== 2,
      });
      receipts.trackForeground(["parent"], false);
      for (const client of [0, 1]) {
        receipts.observe(client, "session.message", {
          sessionKey: "parent",
          sessionId: "fixture-session",
          messageId: "message",
          messageSeq: 4,
          hasActiveRun: true,
          session: { sessionId: "fixture-session", hasActiveRun: true },
          message: { ...projected, content },
        });
      }
      const read = vi.fn(async () => stored);
      await receipts.verifyCommittedReceipts(read);
      expect(read).not.toHaveBeenCalled();
      expect(() => receipts.assertComplete()).toThrow("malformed");
    }
  },
);

it("allows hidden tool invalidations only after verifying the committed receipt", async () => {
  const success = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "call",
    content: [],
    display: false,
  };
  for (const message of [
    success,
    { ...success, isError: true },
    { ...success, display: true },
    { ...success, toolName: "sessions_spawn" },
    undefined,
  ]) {
    const receipts = createTeamStressFanoutReceipts(3, [], {
      optionalRosterClient: (i) => i === 2,
    });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      receipts.observe(client, "sessions.changed", {
        sessionKey: "parent",
        sessionId: "fixture-session",
        phase: "message",
        messageId: "hidden",
        ts: 1,
        session: { hasActiveRun: true },
      });
    }
    const read = vi.fn(async () => message);
    await receipts.verifyCommittedReceipts(read);
    expect(read).toHaveBeenCalledExactlyOnceWith("parent", "fixture-session", "hidden");
    if (message === success) {
      expect(() => receipts.assertComplete()).not.toThrow();
    } else {
      expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
    }
  }
});

it("still requires every terminal and ordinary change frame", async () => {
  for (const frame of [
    { phase: "end", messageId: "terminal" },
    { phase: "patch" },
    { phase: "message" },
  ]) {
    const receipts = createTeamStressFanoutReceipts(3, [], {
      optionalRosterClient: (i) => i === 2,
    });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      receipts.observe(client, "sessions.changed", { sessionKey: "parent", ...frame });
    }
    const read = vi.fn(async () => undefined);
    await receipts.verifyCommittedReceipts(read);
    expect(read).not.toHaveBeenCalled();
    expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
  }
});

it("keeps per-round requirements while deferring hidden reads until sealed", async () => {
  const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
  for (const round of [1, 2]) {
    receipts.trackForeground(["parent"]);
    for (const client of [0, 1]) {
      receipts.observe(client, "sessions.changed", {
        sessionKey: "parent",
        phase: "end",
        ts: round,
      });
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        messageId: String(round),
        message: { role: "assistant", content: "ok" },
      });
    }
    receipts.endRound();
  }
  receipts.seal();
  receipts.observe(0, "session.message", {
    sessionKey: "parent",
    messageId: "late",
    message: null,
  });
  const read = vi.fn(async () => undefined);
  await receipts.verifyCommittedReceipts(read);
  expect(read).not.toHaveBeenCalled();
  expect(() => receipts.assertComplete()).not.toThrow();
  const missing = createTeamStressFanoutReceipts(1, []);
  missing.trackForeground(["parent"]);
  expect(() => missing.endRound()).toThrow("missing foreground");
});

it("uses committed nested-tool details rather than a successful content fallback", async () => {
  const block = { type: "toolResult", toolName: "read", toolCallId: "call", content: [] };
  for (const details of [
    undefined,
    { toolName: "read", toolCallId: "call", isError: true },
    { toolName: "sessions_spawn", toolCallId: "call" },
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: (i) => i === 1,
    });
    receipts.trackForeground(["parent"], false);
    receipts.observe(0, "sessions.changed", {
      sessionKey: "parent",
      sessionId: "session",
      messageId: "hidden",
      phase: "message",
      session: { hasActiveRun: true },
    });
    await receipts.verifyCommittedReceipts(async () => ({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      display: false,
      details,
      content: [block],
    }));
    expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
  }
});

it.each([false, true])(
  "snapshots completed probe failures without quiet-period RPCs (interrupted: %s)",
  async (interrupted) => {
    const observed = Promise.withResolvers<void>();
    const methods: string[] = [];
    const close = vi.fn();
    const recorder = await startSreFaultModes({
      connectParams: {},
      paramsFor: () => ({}),
      probes: { intervalMs: 5000, stopSessionKey: "idle" },
      createClient: () => ({
        waitOpen: async () => {},
        close,
        request: async (method) => {
          methods.push(method);
          if (method === "health") {
            return {
              type: "res",
              id: "fixture",
              ok: false,
              error: { code: "ERROR", message: "synthetic outage" },
            };
          }
          if (method === "chat.abort") {
            observed.resolve();
          }
          return {
            type: "res",
            id: "fixture",
            ok: true,
            payload:
              method === "connect"
                ? { auth: { scopes: ["operator.read", "operator.admin"] } }
                : method === "chat.abort"
                  ? { ok: true, aborted: false, runIds: [] }
                  : { shutdownBudget: { activeWork: { rootRequests: 0 } } },
          };
        },
      }),
    });
    try {
      recorder.beginMeasurementWindow(Date.now());
      await observed.promise;
      await recorder.stop(Date.now(), { complete: !interrupted });
      const calls = methods.length;
      const snapshot = recorder.snapshot();
      if (interrupted) {
        expect(snapshot.probes?.failure).toBe("workload interrupted before completion");
      }
      expect(snapshot.probes?.byMethod.health?.codes).toEqual({ RPC_ERROR: 1 });
      expect(snapshot.probes?.rootRequests.quiesce).toBeNull();
      expect(methods).toHaveLength(calls);
      expect(close).not.toHaveBeenCalled();
      await recorder.summarize(0);
      expect(snapshot.probes?.rootRequests.quiesce).toBeNull();
    } finally {
      await recorder.dispose();
    }
  },
);

it.each(["refuse", "timeout"])(
  "retains invalid preload-stop evidence on real IPC %s",
  async (mode) => {
    const root = temporary.make("preload-stop-failure-");
    const abort = new AbortController();
    let failure: unknown;
    let acknowledged: boolean | undefined;
    const start = Date.now();
    const script = `process.on("message", m => { if (m.fixtureShutdown) { process.disconnect(); return; } if (${JSON.stringify(mode)} === "refuse") process.send({channel:m.channel,id:m.id,ok:false}); }); process.send("ready");`;
    const status = await runManagedCommand({
      bin: resolveTestNodeExecPath(),
      args: ["--input-type=module", "-e", script],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      signal: abort.signal,
      timeoutMs: 15_000,
      onReady(child) {
        void (async () => {
          await once(child, "message");
          acknowledged = await stopSrePreload(child, { start, end: start + 1000 }, root);
          child.send({ fixtureShutdown: true });
        })().catch((error: unknown) => {
          failure = error;
          abort.abort();
        });
      },
    });
    expect(failure).toBeUndefined();
    expect(status).toBe(0);
    expect(acknowledged).toBe(false);
    expect(
      preloadEvidenceProblem(
        { resultDir: root, workloadWindow: { start, end: start + 1000 } },
        { mode: "heap-limit", sha256: "a".repeat(64) },
        true,
      ),
    ).toContain("not acknowledged");
  },
  20_000,
);

it("requires nested-tool errors and coordination receipts despite successful display blocks", () => {
  const block = { type: "toolResult", toolName: "read", toolCallId: "call", content: [] };
  for (const extra of [
    { isError: true },
    { subagentCompletions: [{}] },
    { subagentCollectionErrors: [{}] },
    {},
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: (i) => i === 1,
    });
    receipts.trackForeground(["parent"], false);
    receipts.observe(0, "session.message", {
      sessionKey: "parent",
      messageId: "one",
      hasActiveRun: true,
      session: {},
      message: {
        role: "custom",
        customType: "openclaw.nested-tool.v1",
        details: { toolName: "read", toolCallId: "call", ...extra },
        content: [block],
      },
    });
    if (Object.keys(extra).length) {
      expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
    } else {
      expect(() => receipts.assertComplete()).not.toThrow();
    }
  }
});

it.each([
  [false, true, false],
  [true, false, false],
  [true, true, true],
  [undefined, true, true],
  [null, true, false],
])("requires parity for inactive or conflicting active flags: %j/%j", (envelope, row, allowed) => {
  const receipts = createTeamStressFanoutReceipts(2, [], { optionalRosterClient: (i) => i === 1 });
  receipts.trackForeground(["parent"], false);
  receipts.observe(0, "session.message", {
    sessionKey: "parent",
    messageId: "one",
    session: { hasActiveRun: row },
    ...(envelope === undefined ? {} : { hasActiveRun: envelope }),
    message: { role: "toolResult", toolName: "read", toolCallId: "call", content: [] },
  });
  if (allowed) {
    expect(() => receipts.assertComplete()).not.toThrow();
  } else {
    expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
  }
});

it.each([false, true])(
  "observes real root retirement under synthetic ticks (reset: %s)",
  async (reset) => {
    const root = temporary.make("root-retirement-");
    const owner = new URL("../../src/process/gateway-work-admission.ts", import.meta.url).href;
    const preload = new URL("../../scripts/perf/sre-root-leak-preload.mjs", import.meta.url);
    const clock = path.join(root, "clock.mjs");
    const entry = path.join(root, "entry.mjs");
    fs.writeFileSync(
      path.join(root, "work-admission.mjs"),
      `import * as owner from ${JSON.stringify(owner)};
    export function tryBeginGatewayRootWorkAdmission(...args) { return owner.tryBeginGatewayRootWorkAdmission(...args); }
    export function captureGatewayRootWorkReleaseObserver() { return owner.captureGatewayRootWorkReleaseObserver(); }
    export const reset = owner.resetGatewayWorkAdmission;`,
    );
    fs.writeFileSync(
      clock,
      `globalThis.fixtureNow = 1000; Date.now = () => globalThis.fixtureNow;
    const set = globalThis.setInterval, clear = globalThis.clearInterval, token = {unref(){}};
    globalThis.setInterval = (fn, ms, ...args) => {
      if (globalThis.fixtureCaptureInterval && ms === 3000) {
        globalThis.fixtureCaptureInterval = false; globalThis.fixtureTick = () => fn(...args); return token;
      }
      return set(fn,ms,...args);
    };
    globalThis.clearInterval = value => { if(value !== token) clear(value); };`,
    );
    fs.writeFileSync(
      entry,
      `import {reset} from "./work-admission.mjs";
    globalThis.fixtureCaptureInterval = true;
    process.on("message", async m => {
      if (m.fixtureShutdown) { process.disconnect(); return; }
      if (!m.fixture) return;
      globalThis.fixtureNow = m.at;
      if (m.fixture === "tick") await globalThis.fixtureTick();
      if (m.fixture === "reset") reset();
      process.send({fixtureDone:true});
    }); process.send("ready");`,
    );
    const abort = new AbortController();
    let failure: unknown;
    const status = await runManagedCommand({
      bin: resolveTestNodeExecPath(),
      args: [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        "--import",
        clock,
        "--import",
        preload.href,
        entry,
      ],
      env: {
        ...process.env,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
        OPENCLAW_SRE_EVIDENCE_PATH: path.join(root, "sre-preload.json"),
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      signal: abort.signal,
      timeoutMs: 20_000,
      onReady(child) {
        void (async () => {
          await once(child, "message");
          await controlSrePreload(child, "start", { start: 1000 });
          const send = async (fixture: string, at: number) => {
            const done = once(child, "message");
            child.send({ fixture, at });
            const [reply] = await done;
            if (reply?.fixtureDone !== true) {
              throw new Error("fixture action was not acknowledged");
            }
          };
          await send("tick", 4000);
          if (reset) {
            await send("reset", 5000);
          }
          await send("tick", 7000);
          await controlSrePreload(child, "stop", { start: 1000, end: 8000 });
          child.send({ fixtureShutdown: true });
        })().catch((error: unknown) => {
          failure = error;
          abort.abort();
        });
      },
    });
    expect(failure).toBeUndefined();
    expect(status).toBe(0);
    const evidence = JSON.parse(fs.readFileSync(path.join(root, "sre-preload.json"), "utf8"));
    expect(evidence.effect).toMatchObject({
      attempts: 2,
      refused: 0,
      held: reset ? 1 : 2,
      retired: reset ? 1 : 0,
    });
    const result = preloadEvidenceProblem(
      { resultDir: root, workloadWindow: { start: 1000, end: 8000 } },
      { mode: "root-pileup", sha256: evidence.sourceSha256 },
      true,
    );
    if (reset) {
      expect(result).toBeTruthy();
    } else {
      expect(result).toBeUndefined();
    }
  },
  25_000,
);

it("joins every cutoff writer before propagating failures", async () => {
  const first = new Error("first cutoff failure");
  const second = new Error("later cutoff failure");
  const late = Promise.withResolvers<void>();
  let finished = false;
  const joined = settleSreCutoff({
    cpu: Promise.reject(first),
    recorder: late.promise,
    diagnostics: undefined,
    resources: undefined,
    telemetry: undefined,
    preload: undefined,
  });
  void joined.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(finished).toBe(false);
  late.reject(second);
  await expect(joined).rejects.toMatchObject({ errors: [first, second] });
  expect(finished).toBe(true);
});

it.each(["session.message", "sessions.changed"])(
  "requires parity for contradictory %s eligibility in either viewer order",
  async (event) => {
    const body = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call",
      content: [],
      display: false,
    };
    for (const reversed of [false, true]) {
      for (const allDelivered of [false, true]) {
        const receipts = createTeamStressFanoutReceipts(3, [], {
          optionalRosterClient: (i) => i === 2,
        });
        receipts.trackForeground(["parent"], false);
        const flags = reversed ? [false, true] : [true, false];
        for (const client of allDelivered ? [0, 1, 2] : [0, 1]) {
          receipts.observe(client, event, {
            sessionKey: "parent",
            sessionId: "session",
            messageId: "one",
            phase: "message",
            ts: 1,
            hasActiveRun: flags[client] ?? true,
            session: {},
            ...(event === "session.message" ? { message: body } : {}),
          });
        }
        const read = vi.fn(async () => body);
        await receipts.verifyCommittedReceipts(read);
        expect(read).not.toHaveBeenCalled();
        if (allDelivered) {
          expect(() => receipts.assertComplete()).not.toThrow();
        } else {
          expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
        }
      }
    }
  },
);

it("does not use between-round events to satisfy a later foreground turn", () => {
  const receipts = createTeamStressFanoutReceipts(1, []);
  const emit = (id: string) => {
    receipts.observe(0, "session.message", { sessionKey: "parent", messageId: id });
    receipts.observe(0, "sessions.changed", { sessionKey: "parent", phase: "end", ts: id });
  };
  receipts.trackForeground(["parent"]);
  emit("first");
  receipts.endRound();
  emit("between");
  receipts.trackForeground(["parent"]);
  expect(() => receipts.endRound()).toThrow("missing foreground");
});

it.each([null, "true", "false"])("rejects malformed authoritative nested isError %j", (isError) => {
  const receipts = createTeamStressFanoutReceipts(2, [], { optionalRosterClient: (i) => i === 1 });
  receipts.trackForeground(["parent"], false);
  receipts.observe(0, "session.message", {
    sessionKey: "parent",
    messageId: "one",
    session: { hasActiveRun: true },
    message: {
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      details: { toolName: "read", toolCallId: "call", isError },
      content: [{ type: "toolResult", toolName: "read", toolCallId: "call", content: [] }],
    },
  });
  expect(() => receipts.assertComplete()).toThrow("malformed");
});

it("rejects sustained half-rate root injection while allowing bounded jitter", () => {
  const resultDir = temporary.make("root-rate-");
  const run = { resultDir, workloadWindow: { start: 1000, end: 601000 } };
  const sha256 = "a".repeat(64);
  const save = (attempts: number, first: number, last: number, longestGapMs: number) =>
    fs.writeFileSync(
      path.join(resultDir, "sre-preload.json"),
      JSON.stringify({
        format: "openclaw-team-sre-preload-v1",
        mode: "root-pileup",
        sourceSha256: sha256,
        initializedAt: 900,
        window: run.workloadWindow,
        effect: {
          everyMs: 3000,
          held: attempts,
          retired: 0,
          refused: 0,
          attempts,
          first,
          last,
          longestGapMs,
        },
      }),
    );
  save(100, 7000, 601000, 6000);
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeTruthy();
  save(199, 4000, 598000, 3000);
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeUndefined();
});

it.each(["session.message", "sessions.changed"])(
  "does not combine distinct session identities for %s omission",
  async (event) => {
    const message = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call",
      content: [],
      display: false,
    };
    for (const rowId of ["session-a", "session-b"]) {
      const receipts = createTeamStressFanoutReceipts(2, [], {
        optionalRosterClient: (i) => i === 1,
      });
      receipts.trackForeground(["parent"], false);
      receipts.observe(0, event, {
        sessionKey: "parent",
        sessionId: "session-a",
        messageId: "one",
        phase: "message",
        session: { sessionId: rowId, hasActiveRun: true },
        ...(event === "session.message" ? { message } : {}),
      });
      await receipts.verifyCommittedReceipts(async () => message);
      if (rowId === "session-a") {
        expect(() => receipts.assertComplete()).not.toThrow();
      } else {
        expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
      }
    }
  },
);

it("uses nested display fallback only when the result is absent", () => {
  const block = { type: "toolResult", toolName: "read", toolCallId: "call", content: [] };
  for (const result of [undefined, null, { content: [{ type: "text", text: "valid" }, null] }]) {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: (i) => i === 1,
    });
    receipts.trackForeground(["parent"], false);
    const message = {
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      content: [block],
      details: {
        toolName: "read",
        toolCallId: "call",
        isError: false,
        ...(result === undefined ? {} : { result }),
      },
    };
    for (const client of [0, 1]) {
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        messageId: "one",
        session: { hasActiveRun: true },
        message,
      });
    }
    if (result === undefined) {
      expect(() => receipts.assertComplete()).not.toThrow();
    } else {
      expect(() => receipts.assertComplete()).toThrow("malformed");
    }
  }
});

it("accepts the owner's bounded nested-input display representation", () => {
  const activity = createNestedToolActivity({
    runId: "run",
    scopeId: "scope",
    afterEntryId: null,
    startOrder: 0,
    toolCallId: "call",
    toolName: "read",
    input: "x".repeat(9000),
    result: { content: [{ type: "text", text: "done" }] },
    isError: false,
    startedAt: 1,
    timestamp: 2,
  });
  expect(activity.details.input).toBe("[Nested tool input omitted: exceeds display limit]");
  const receipts = createTeamStressFanoutReceipts(2, [], { optionalRosterClient: (i) => i === 1 });
  receipts.trackForeground(["parent"], false);
  receipts.observe(0, "session.message", {
    sessionKey: "parent",
    messageId: "one",
    session: { hasActiveRun: true },
    message: { ...activity, content: nestedToolActivityContent(activity) },
  });
  expect(() => receipts.assertComplete()).not.toThrow();
});

it.runIf(process.platform !== "win32")(
  "hashes POSIX internal distribution links and rejects escaping links",
  async () => {
    const root = temporary.make("dist-links-");
    const dist = path.join(root, "dist");
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, "entry.mjs"), "export default 1;");
    fs.writeFileSync(path.join(dist, "other.mjs"), "export default 1;");
    fs.symlinkSync("entry.mjs", path.join(dist, "entry.js"));
    const first = await stressBuildDigest(dist);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    fs.writeFileSync(path.join(dist, "entry.mjs"), "export default 2;");
    expect(await stressBuildDigest(dist)).not.toBe(first);
    fs.writeFileSync(path.join(dist, "entry.mjs"), "export default 1;");
    fs.unlinkSync(path.join(dist, "entry.js"));
    fs.symlinkSync("other.mjs", path.join(dist, "entry.js"));
    expect(await stressBuildDigest(dist)).not.toBe(first);
    fs.writeFileSync(path.join(root, "outside.mjs"), "export default 1;");
    fs.unlinkSync(path.join(dist, "entry.js"));
    fs.symlinkSync("../outside.mjs", path.join(dist, "entry.js"));
    expect(await stressBuildDigest(dist)).toBeNull();
  },
);

it("fingerprints workspace build links and their runtime inputs without test caches", async () => {
  const directory = temporary.make("workspace-build-links-");
  const dist = path.join(directory, "dist");
  const write = (name: string, body: string) => {
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  const link = (name: string, target: string) => {
    const location = path.join(directory, name);
    fs.mkdirSync(path.dirname(location), { recursive: true });
    fs.symlinkSync(
      process.platform === "win32"
        ? path.join(directory, target)
        : path.relative(path.dirname(location), path.join(directory, target)),
      location,
      "junction",
    );
  };
  write("package.json", '{"name":"openclaw","type":"module","exports":{".":"./dist/entry.js"}}');
  write("pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n");
  write(
    "pnpm-lock.yaml",
    "---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n  ui: {}\n  examples/ai-chat: {}\n  examples/selected: {}\n  tools/solid-lint: {}\n",
  );
  write("packages/import-a/package.json", '{"name":"import-a"}');
  write("packages/import-b/package.json", '{"name":"import-b"}');
  link("examples/selected", "packages/import-a");
  write("ui/package.json", '{"name":"openclaw-control-ui"}');
  write("ui/src/runtime.ts", "export const ui=1;");
  write("examples/ai-chat/package.json", '{"name":"@openclaw/example-ai-chat"}');
  write("tools/solid-lint/package.json", '{"name":"@openclaw/solid-lint"}');
  link("node_modules/.pnpm/node_modules/openclaw-control-ui", "ui");
  link("node_modules/.pnpm/node_modules/@openclaw/example-ai-chat", "examples/ai-chat");
  link("node_modules/.pnpm/node_modules/@openclaw/solid-lint", "tools/solid-lint");
  write("openclaw.mjs", "import './dist/entry.js';");
  write("dist/entry.js", "export const gateway=1;");
  write("packages/plugin-sdk/src/core.ts", "export * from '../../../src/plugin-sdk/core.js';");
  write("src/plugin-sdk/core.ts", "export const api=1;");
  write("node_modules/.pnpm/dependency/node_modules/dependency/index.js", "export const dep=1;");
  write("extensions/codex/node_modules/.bin/tool", "node tool.js");
  link("dist/extensions/codex/node_modules/@openclaw/plugin-sdk", "packages/plugin-sdk");
  link(
    "dist/extensions/codex/node_modules/dependency",
    "node_modules/.pnpm/dependency/node_modules/dependency",
  );
  link("dist/extensions/codex/node_modules/.bin", "extensions/codex/node_modules/.bin");
  write(
    "dist/extensions/node_modules/openclaw/package.json",
    '{"name":"openclaw","exports":{".":"../../../entry.js"}}',
  );
  link("extensions/codex/node_modules/openclaw", "");
  link("dist/extensions/codex/node_modules/openclaw", "dist/extensions/node_modules/openclaw");
  link("dist-runtime/extensions/codex", "dist/extensions/codex");
  const bin = path.join(directory, "extensions/codex/node_modules/.bin/tool");
  if (process.platform !== "win32") {
    fs.chmodSync(bin, 0o755);
  }
  const { createHash } = await import("node:crypto");
  const identity = {
    directory,
    entry: path.join(dist, "entry.js"),
    entrySha256: createHash("sha256")
      .update(fs.readFileSync(path.join(dist, "entry.js")))
      .digest("hex"),
    distSha256: await stressBuildDigest(dist, directory),
    buildInfo: null,
  };
  expect(identity.distSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(await stressBuildMatches(identity)).toBe(true);
  fs.unlinkSync(path.join(directory, "examples/selected"));
  link("examples/selected", "packages/import-b");
  expect(await stressBuildMatches(identity)).toBe(false);
  fs.unlinkSync(path.join(directory, "examples/selected"));
  link("examples/selected", "packages/import-a");
  expect(await stressBuildMatches(identity)).toBe(true);
  for (const name of [
    "node_modules/.pnpm/dependency/node_modules/dependency/index.js",
    "packages/plugin-sdk/src/core.ts",
    "src/plugin-sdk/core.ts",
    "extensions/codex/node_modules/.bin/tool",
    "package.json",
    "openclaw.mjs",
    "ui/src/runtime.ts",
    "examples/ai-chat/package.json",
    "tools/solid-lint/package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
  ]) {
    const original = fs.readFileSync(path.join(directory, name));
    fs.appendFileSync(path.join(directory, name), "\nchanged");
    expect(await stressBuildMatches(identity), name).toBe(false);
    fs.writeFileSync(path.join(directory, name), original);
  }
  if (process.platform !== "win32") {
    fs.chmodSync(bin, 0o644);
    expect(await stressBuildMatches(identity)).toBe(false);
    fs.chmodSync(bin, 0o755);
  }
  for (const cache of [".cache", ".unrun", ".vite", ".vite-temp"]) {
    write(`node_modules/${cache}/generated.js`, "test cache");
  }
  expect(await stressBuildMatches(identity)).toBe(true);
  link("dist/cached", "node_modules/.cache");
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.unlinkSync(path.join(dist, "cached"));
  write("tools/excluded/package.json", '{"name":"excluded"}');
  link("node_modules/excluded", "tools/excluded");
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.unlinkSync(path.join(directory, "node_modules/excluded"));
  expect(await stressBuildMatches(identity)).toBe(true);
  const lock = path.join(directory, "pnpm-lock.yaml");
  const lockBytes = fs.readFileSync(lock);
  fs.writeFileSync(lock, "lockfileVersion: '9.0'\nimporters:\n  '../outside': {}\n");
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.writeFileSync(
    lock,
    "lockfileVersion: '9.0'\nimporters:\n  'tools/excluded/no-manifest': {}\n",
  );
  fs.mkdirSync(path.join(directory, "tools/excluded/no-manifest"));
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.writeFileSync(lock, lockBytes);
  expect(await stressBuildMatches(identity)).toBe(true);
  const outsidePackage = temporary.make("outside-workspace-package-");
  fs.writeFileSync(path.join(outsidePackage, "package.json"), '{"name":"outside"}');
  const outsideLink = path.join(directory, "tools/outside");
  fs.symlinkSync(
    process.platform === "win32"
      ? outsidePackage
      : path.relative(path.dirname(outsideLink), outsidePackage),
    outsideLink,
    "junction",
  );
  fs.writeFileSync(lock, "lockfileVersion: '9.0'\nimporters:\n  'tools/outside': {}\n");
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.writeFileSync(lock, lockBytes);
  fs.unlinkSync(outsideLink);
  if (process.platform !== "win32") {
    const saved = path.join(directory, ".saved-lock");
    fs.renameSync(lock, saved);
    fs.symlinkSync(".saved-lock", lock);
    expect(await stressBuildDigest(dist, directory)).toBeNull();
    fs.unlinkSync(lock);
    fs.renameSync(saved, lock);
  }
  expect(await stressBuildMatches(identity)).toBe(true);
  const dependency = path.join(dist, "extensions/codex/node_modules/dependency");
  fs.unlinkSync(dependency);
  link("dist/extensions/codex/node_modules/dependency", "packages/plugin-sdk");
  expect(await stressBuildMatches(identity)).toBe(false);
  const outside = temporary.make("outside-build-");
  fs.writeFileSync(path.join(outside, "index.js"), "outside");
  fs.unlinkSync(dependency);
  fs.symlinkSync(
    process.platform === "win32" ? outside : path.relative(path.dirname(dependency), outside),
    dependency,
    "junction",
  );
  expect(await stressBuildDigest(dist, directory)).toBeNull();
  fs.unlinkSync(dependency);
  fs.symlinkSync(path.join(directory, "missing-package"), dependency, "junction");
  expect(await stressBuildDigest(dist, directory)).toBeNull();
});

it("distinguishes sustained sender drift from slow Gateway replies", () => {
  const storm = resolveRefusedCallStormOptions({
    preset: "workboard-forbidden",
    connections: "1",
  })!;
  const count = 101;
  const check = (wait: number, reply: number) => {
    const first = 1,
      last = first + (count - 1) * (wait + reply),
      completed = last + reply;
    const span = {
      first,
      last,
      completed,
      calls: count,
      lastDurationMs: reply,
      longestGapMs: wait,
      totalWaitMs: (count - 1) * wait,
      totalRequestMs: count * reply,
    };
    const window = { start: first, end: completed };
    return stormEvidenceProblem(
      {
        ...storm,
        valid: true,
        window,
        grantedScopes: storm.scopes,
        calls: count * storm.methods.length,
        participants: [
          {
            connection: 0,
            coverage: Object.fromEntries(storm.methods.map((method) => [method, span])),
          },
        ],
        byMethod: Object.fromEntries(
          storm.methods.map((method) => [
            method,
            {
              count,
              p99Ms: reply,
              codes: { FORBIDDEN: count },
              messages: { "missing scope: operator.read": count },
            },
          ]),
        ),
      },
      storm,
      window,
    );
  };
  expect(check(3900, 1)).toBeTruthy();
  expect(check(2000, 1901)).toBeUndefined();
});

it("requires a valid durable nested result before excusing hidden delivery", async () => {
  const activity = createNestedToolActivity({
    runId: "run",
    scopeId: "scope",
    afterEntryId: null,
    startOrder: 0,
    toolCallId: "call",
    toolName: "read",
    input: {},
    result: { content: [] },
    isError: false,
    startedAt: 1,
    timestamp: 2,
  });
  for (const malformed of [false, true]) {
    const receipts = createTeamStressFanoutReceipts(2, [], {
      optionalRosterClient: (i) => i === 1,
    });
    receipts.trackForeground(["parent"], false);
    receipts.observe(0, "sessions.changed", {
      sessionKey: "parent",
      sessionId: "session",
      messageId: "one",
      phase: "message",
      session: { hasActiveRun: true },
    });
    await receipts.verifyCommittedReceipts(async () => ({
      ...activity,
      display: false,
      ...(malformed ? { details: { ...activity.details, result: null } } : {}),
    }));
    if (malformed) {
      expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
    } else {
      expect(() => receipts.assertComplete()).not.toThrow();
    }
  }
});

it("does not merge visible receipts from distinct session incarnations", () => {
  for (const reversed of [false, true]) {
    const receipts = createTeamStressFanoutReceipts(3, [], {
      optionalRosterClient: (i) => i === 2,
    });
    receipts.trackForeground(["parent"], false);
    for (const client of [0, 1]) {
      const sessionId = (reversed ? 1 - client : client) === 0 ? "session-a" : "session-b";
      receipts.observe(client, "session.message", {
        sessionKey: "parent",
        sessionId,
        messageId: "same",
        messageSeq: 1,
        session: { sessionId, hasActiveRun: true },
        message: { role: "toolResult", toolName: "read", toolCallId: "call", content: [] },
      });
    }
    expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
  }
});

it("rejects contradictory incarnations with only optional viewers", () => {
  const receipts = createTeamStressFanoutReceipts(3, [], {
    optionalRosterClient: () => true,
    requiresBody: () => false,
  });
  receipts.trackForeground(["parent"], false);
  for (const [client, sessionId] of [
    [0, "session-a"],
    [1, "session-b"],
  ] as const) {
    receipts.observe(client, "session.message", {
      sessionKey: "parent",
      sessionId,
      messageId: "one",
      messageSeq: 1,
      session: { sessionId, hasActiveRun: true },
      message: { role: "toolResult", toolName: "read", toolCallId: "call", content: [] },
    });
  }
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it("groups legacy, full-row and delta-row events after the shared decoder", () => {
  const receipts = createTeamStressFanoutReceipts(3, [], { requiresBody: () => true });
  receipts.trackForeground(["parent"], false);
  for (const revision of [1, 2]) {
    const row = {
      key: "parent",
      sessionId: "same-session",
      hasActiveRun: true,
      updatedAt: revision,
    };
    const fields = Object.keys(row).toSorted();
    const message = { role: "assistant", content: "same body" };
    const base = {
      sessionKey: "parent",
      messageId: String(revision),
      messageSeq: revision,
      message,
    };
    const payloads = [
      { ...base, sessionId: row.sessionId, hasActiveRun: true, session: row },
      {
        ...base,
        session: { key: "parent", version: revision, full: row },
        sessionFieldRefs: [fields.indexOf("sessionId"), fields.indexOf("hasActiveRun")],
      },
      {
        ...base,
        session:
          revision === 1
            ? { key: "parent", version: 1, full: row }
            : { key: "parent", version: 2, base: 1, set: { updatedAt: 2 }, remove: [] },
        sessionFieldRefs: [fields.indexOf("sessionId"), fields.indexOf("hasActiveRun")],
      },
    ];
    payloads.forEach((payload, client) => {
      receipts.observe(client, "session.message", payload);
    });
  }
  expect(() => receipts.assertComplete()).not.toThrow();
});

it("rejects envelope/row identity conflicts even with complete delivery", () => {
  const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
  receipts.trackForeground(["parent"], false);
  for (const client of [0, 1]) {
    receipts.observe(client, "session.message", {
      sessionKey: "parent",
      sessionId: "a",
      messageId: "one",
      session: { sessionId: client === 0 ? "a" : "b" },
      message: { role: "assistant", content: "same" },
    });
  }
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it("rejects conflicting incarnations for injection deliveries outside the foreground", () => {
  const receipts = createTeamStressFanoutReceipts(2, ["churn"]);
  for (const client of [0, 1]) {
    receipts.observe(client, "session.message", {
      sessionKey: "churn",
      sessionId: client === 0 ? "a" : "b",
      messageId: "injected",
    });
  }
  receipts.expectInjection("churn", "injected");
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it("finds conflicting IDs available only in raw compact rows", () => {
  const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
  receipts.trackForeground(["parent"], false);
  const message = { role: "assistant", content: "same" };
  receipts.observe(0, "session.message", {
    sessionKey: "parent",
    sessionId: "a",
    messageId: "one",
    session: { key: "parent", sessionId: "a" },
    message,
  });
  const row = { key: "parent", sessionId: "b" };
  receipts.observe(1, "session.message", {
    sessionKey: "parent",
    messageId: "one",
    session: { key: "parent", version: 1, full: row },
    sessionFieldRefs: [Object.keys(row).toSorted().indexOf("sessionId")],
    message,
  });
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it.each(["", 0, null])("rejects malformed supplied injection session ID %j", (sessionId) => {
  const receipts = createTeamStressFanoutReceipts(1, ["churn"]);
  receipts.observe(0, "session.message", { sessionKey: "churn", sessionId, messageId: "injected" });
  receipts.expectInjection("churn", "injected");
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it("rejects contradictory IDs on ID-less invalidations with complete delivery", () => {
  const receipts = createTeamStressFanoutReceipts(2, []);
  receipts.trackForeground(["parent"], false);
  for (const client of [0, 1]) {
    receipts.observe(client, "sessions.changed", {
      sessionKey: "parent",
      sessionId: "a",
      session: { sessionId: client === 0 ? "a" : "b" },
      phase: "message",
      ts: 1,
    });
  }
  expect(() => receipts.assertComplete()).toThrow("conflicting session incarnations");
});

it("keeps separate ID-less incarnations without merging their deliveries", () => {
  for (const complete of [false, true]) {
    const receipts = createTeamStressFanoutReceipts(2, []);
    receipts.trackForeground(["parent"], false);
    for (const sessionId of ["a", "b"]) {
      for (const client of complete ? [0, 1] : [sessionId === "a" ? 0 : 1]) {
        receipts.observe(client, "sessions.changed", {
          sessionKey: "parent",
          sessionId,
          session: { sessionId },
          phase: "message",
          ts: 1,
        });
      }
    }
    if (complete) {
      expect(() => receipts.assertComplete()).not.toThrow();
    } else {
      expect(() => receipts.assertComplete()).toThrow("incomplete foreground fanout");
    }
  }
});

it("projects once and retains ignored baselines for later observations", () => {
  const project = vi.spyOn(GatewaySessionRowEvents.prototype, "project");
  try {
    const receipts = createTeamStressFanoutReceipts(1, []);
    const row = { key: "parent", sessionId: "a", updatedAt: 1 };
    const first = receipts.observe(
      0,
      "sessions.changed",
      { sessionKey: "parent", session: { key: "parent", version: 1, full: row } },
      { record: false },
    );
    expect(project).toHaveBeenCalledTimes(1);
    expect(first.missingBaseline).toBe(false);
    expect(first.event.payload?.session).toEqual(row);
    receipts.trackForeground(["parent"], false);
    const next = receipts.observe(0, "sessions.changed", {
      sessionKey: "parent",
      session: { key: "parent", version: 2, base: 1, set: { updatedAt: 2 }, remove: [] },
    });
    expect(project).toHaveBeenCalledTimes(2);
    expect(next.missingBaseline).toBe(false);
    expect(() => receipts.assertComplete()).not.toThrow();
  } finally {
    project.mockRestore();
  }
});

it("does not reuse row baselines across a replaced connection", () => {
  const receipts = createTeamStressFanoutReceipts(1, []);
  receipts.observe(
    0,
    "sessions.changed",
    {
      sessionKey: "parent",
      session: { key: "parent", version: 1, full: { key: "parent", sessionId: "a" } },
    },
    { record: false },
  );
  receipts.resetClient(0);
  receipts.trackForeground(["parent"], false);
  const next = receipts.observe(0, "sessions.changed", {
    sessionKey: "parent",
    session: { key: "parent", version: 2, base: 1, set: { updatedAt: 2 }, remove: [] },
  });
  expect(next.missingBaseline).toBe(true);
  expect(() => receipts.assertComplete()).toThrow("missing session row baseline");
});

it("does not count a completed warmup receipt round toward the first measured round", () => {
  const receipts = createTeamStressFanoutReceipts(1, []);
  receipts.trackForeground(["foreground"]);
  receipts.observe(0, "session.message", {
    sessionKey: "foreground",
    messageId: "warmup",
    message: { role: "assistant", content: [{ type: "text", text: "warmup" }] },
  });
  receipts.observe(0, "sessions.changed", { sessionKey: "foreground" });
  receipts.endRound();
  receipts.trackForeground(["foreground"]);
  expect(() => receipts.endRound()).toThrow("missing foreground session.message");
});

it("joins cron and profile shutdown at cutoff even if another control rejects", async () => {
  const cron = Promise.withResolvers<void>();
  const allocation = Promise.withResolvers<void>();
  const retained = Promise.withResolvers<void>();
  const settled: string[] = [];
  const cutoff = settleSreCutoff({
    cpu: Promise.reject(new Error("cpu failed")),
    diagnostics: undefined,
    resources: undefined,
    telemetry: undefined,
    preload: true,
    recorder: undefined,
    cron: cron.promise,
    allocation: allocation.promise,
    retained: retained.promise,
  }).catch((error: unknown) => {
    settled.push("cutoff");
    return error;
  });
  cron.resolve();
  allocation.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toEqual([]);
  retained.resolve();
  expect(await cutoff).toBeInstanceOf(AggregateError);
  expect(settled).toEqual(["cutoff"]);
});
