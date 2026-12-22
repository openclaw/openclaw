import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, writeSync } from "node:fs";
import type { HeapProfiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { constants, monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
import { activateBenchmarkBaseline } from "../lib/benchmark-baseline.ts";
import { writeGatewayGcTraceMarker, readGatewayGcTrace } from "../lib/gateway-bench-profile.ts";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import {
  summarizeDurationDistribution,
  summarizeEventLoopDelay,
} from "../lib/perf-duration-distribution.ts";
import { createGcSummarizer, recordGcCollections } from "../lib/perf-gc-collections.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    "owner-dir": { type: "string" },
    operations: { type: "string" },
    runs: { type: "string" },
    workload: { type: "string", default: "settled" },
    "yield-ms": { type: "string", default: "1" },
    "start-at": { type: "string", default: "0" },
    "gc-log": { type: "string" },
    output: { type: "string" },
    allocation: { type: "boolean", default: false },
    timer: { type: "boolean", default: false },
    "observe-stalls": { type: "boolean", default: false },
  },
});
const workload = values.workload;
const historyRetry = workload === "history-retry";
const integer = (
  name: "operations" | "runs" | "yield-ms" | "start-at",
  min: number,
  fallback = min,
) => parseStrictIntegerOption({ raw: values[name], label: `--${name}`, min, fallback });
const operations = integer("operations", 1, historyRetry ? 8 : 4000);
const runCount = integer("runs", 10, historyRetry ? 60 : 500);
const yieldMs = integer("yield-ms", 0);
const startAt = integer("start-at", 0);
assert.ok(
  historyRetry || workload === "settled" || workload === "mixed" || workload === "obligations",
);
assert.ok(
  historyRetry || values["owner-dir"] === undefined,
  "--owner-dir requires --workload history-retry",
);
assert.ok(!historyRetry || !values.timer, "History retries run directly, outside the sweep timer");
assert.ok(global.gc, "Run with --expose-gc");
const collectGarbage = global.gc;
const stateDir = values["state-dir"]
  ? path.resolve(values["state-dir"])
  : mkdtempSync(path.join(os.tmpdir(), "subagent-sweep-"));
if (values["state-dir"]) {
  mkdirSync(stateDir, { mode: 0o700 });
}
mkdirSync(path.join(stateDir, "home"));
const configPath = path.join(stateDir, "openclaw.json");
writeFileSync(configPath, JSON.stringify({ plugins: { enabled: false } }));
const benchEnv = {
  ...createGatewayBenchEnv(path.join(stateDir, "home"), configPath, { startupTrace: false }),
  OPENCLAW_STATE_DIR: stateDir,
};
// Native workers use SHARE_ENV and keep Node's original environment object.
for (const key of Object.keys(process.env)) {
  delete process.env[key];
}
for (const [key, value] of Object.entries(benchEnv)) {
  if (value !== undefined) {
    process.env[key] = value;
  }
}
const profilePath = path.join(stateDir, "allocation.heapprofile");
writeGatewayGcTraceMarker("identify-start", profilePath);
collectGarbage();
writeGatewayGcTraceMarker("identify-stop", profilePath);

await activateBenchmarkBaseline(values["owner-dir"]);
const [memory, { createSubagentRegistrySweeper }, agentRuns] = await Promise.all([
  import("../../src/agents/subagents/registry/subagent-registry-memory.js"),
  import("../../src/agents/subagents/registry/subagent-registry-sweeper.js"),
  import("../../src/infra/agent-run-registry.js"),
]);
const { subagentRuns, immutableSubagentRun } = memory;
const { createMainThreadStallMonitor } = await import("../../src/infra/main-thread-stall.js");
const stalls = values["observe-stalls"] ? createMainThreadStallMonitor() : undefined;
stalls?.setEventLoopSampling(true);
const unexpected = () => {
  throw new Error("The idle sweep attempted a lifecycle, storage, or external effect");
};
let lifecycleSweeps = 0;
const sweeper = createSubagentRegistrySweeper({
  runs: subagentRuns,
  isContinuationCustodyReady: () => true,
  isTerminalTailActive: () => false,
  captureChildCleanupSource: unexpected,
  countPendingDescendantRuns: unexpected,
  clearPendingLifecycleError: unexpected,
  sweepPendingLifecycle: () => {
    lifecycleSweeps++;
  },
  completeSubagentRunWithRecovery: unexpected,
  recordAcceptedSubagentSpawnRollback: unexpected,
  releaseAcceptedSubagentSpawnRollback: unexpected,
  rollbackSubagentRunRegistration: unexpected,
  settleFailedQueuedSubagentLaunch: unexpected,
  startSubagentAnnounceCleanupFlow: unexpected,
  resumeRequesterSettleWake: unexpected,
  resumePendingRequesterSettlements: () => false,
  shouldDeferArchive: unexpected,
  callGateway: unexpected,
  cleanupCollectorLaunchResources: unexpected,
  runContextEngineSubagentEnded: unexpected,
  notifyContextEngineSubagentEnded: unexpected,
  retireSupersededRun: unexpected,
  retireObligations: unexpected,
  detachRequester: unexpected,
  getRunsForChildSession: memory.getSubagentRunsForChildSession,
  getRunsForCollectorGroup: memory.getSubagentRunsForCollectorGroup,
  warn: unexpected,
});
const requester = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "requester",
  storePath: path.join(stateDir, "transcript.sqlite"),
};

async function measureHistoryRetries() {
  const ownerDir = values["owner-dir"];
  if (ownerDir !== undefined) {
    // The overlay falls back to the checkout for missing files. Never time that fallback.
    assert.ok(ownerDir, "History retries require a nonempty --owner-dir when supplied");
    const selected = import.meta
      .resolve("../../src/agents/subagents/completion/subagent-completion-admission.store.js");
    assert.equal(
      fileURLToPath(selected),
      path.resolve(
        ownerDir,
        "src/agents/subagents/completion/subagent-completion-admission.store.ts",
      ),
      "History retries must load the completion writer from --owner-dir",
    );
  }
  const [{ upsertSessionEntryCore }, { withSessionTurn }, { settleSubagentCompletionInHistory }] =
    await Promise.all([
      import("../../src/config/sessions/session-accessor.js"),
      import("../../src/sessions/session-controller.admission.js"),
      import("../../src/agents/subagents/completion/subagent-completion-admission.store.js"),
    ]);
  await upsertSessionEntryCore(requester, { sessionId: requester.sessionId, updatedAt: 1 });
  // V8 also counts async resumptions. Count the synchronous call into settlement once per child.
  function settleHistoryRetry(subagent: SubagentRunRecord) {
    return settleSubagentCompletionInHistory({ subagent });
  }
  // Cleanup retries share an already-running parent. Keep its setup and teardown out of timing.
  await withSessionTurn(requester, async (turn) => {
    assert.ok(turn, "History retries require an active requester");
    await measure(async () => {
      const outcomes = await Promise.all(Array.from(subagentRuns.values(), settleHistoryRetry));
      assert.equal(outcomes.length, runCount);
      assert.ok(outcomes.every((outcome) => outcome === "requesterBusy"));
    });
  });
}

const composition = { settled: 0, running: 0, pendingDelivery: 0, futureArchive: 0 };
const claims = new Map<string, string | undefined>();
function makeRun(index: number): SubagentRunRecord {
  const entry: SubagentRunRecord = {
    runId: `sweep-run-${index}`,
    childSessionKey: `agent:main:subagent:sweep-${index}`,
    childAgentId: "main",
    childSessionIdentity: { sessionId: `session-${index}`, lifecycleRevision: `revision-${index}` },
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    requesterDisplayKey: "main",
    createdAt: 100 + index,
    task: `Synthetic retained task ${index}`,
    cleanup: "keep",
    expectsCompletionMessage: true,
    execution: {
      status: "terminal",
      startedAt: 200 + index,
      endedAt: 300 + index,
      outcome: { status: "ok" },
    },
    completion: { required: true, resultText: "Synthetic retained result" },
    delivery: { status: "delivered" },
    cleanupCompletedAt: 400 + index,
  };
  if (historyRetry) {
    composition.pendingDelivery++;
    entry.requesterStorePath = requester.storePath;
    entry.completionRequesterSessionId = requester.sessionId;
    entry.delivery = { status: "pending" };
    delete entry.cleanupCompletedAt;
  } else if (workload === "mixed" && index % 10 === 0) {
    composition.running++;
    entry.execution = { status: "running", startedAt: 200 + index };
    entry.delivery = { status: "pending" };
    delete entry.completion;
    delete entry.cleanupCompletedAt;
    claims.set(
      entry.runId,
      agentRuns.claimAgentRunContext(entry.runId, {
        sessionKey: entry.childSessionKey,
        sessionId: entry.childSessionIdentity?.sessionId,
        agentId: "main",
      }),
    );
  } else if (workload === "mixed" && index % 10 === 1) {
    composition.pendingDelivery++;
    entry.delivery = { status: "pending" };
    delete entry.cleanupCompletedAt;
  } else if (workload === "mixed" && index % 10 === 2) {
    composition.futureArchive++;
    entry.archiveAtMs = Number.MAX_SAFE_INTEGER;
  } else {
    composition.settled++;
  }
  if (workload === "obligations") {
    entry.requesterTurnRunId = "synthetic-requester-turn";
  }
  return immutableSubagentRun(entry);
}

function allocation(profile: HeapProfiler.SamplingHeapProfile) {
  let totalBytes = 0;
  let registryBytes = 0;
  const visit = (node: HeapProfiler.SamplingHeapProfileNode, owned = false) => {
    const underRegistry = owned || node.callFrame.url.includes("/subagents/registry/");
    totalBytes += node.selfSize;
    if (underRegistry) {
      registryBytes += node.selfSize;
    }
    node.children.forEach((child) => visit(child, underRegistry));
  };
  visit(profile.head);
  return {
    totalBytes,
    registryBytes,
    ...(historyRetry
      ? {
          bytesPerBatch: totalBytes / operations,
          registryBytesPerBatch: registryBytes / operations,
        }
      : {
          bytesPerSweep: totalBytes / operations,
          registryBytesPerSweep: registryBytes / operations,
          projectedBytesPerIdleMinute: totalBytes / operations,
          projectedRegistryBytesPerIdleMinute: registryBytes / operations,
        }),
  };
}

const inspector = new Session();
const observer = new PerformanceObserver((list) =>
  recordGcCollections(list.getEntries(), collections, measuredStart, measuredEnd),
);
const loop = monitorEventLoopDelay({ resolution: 1 });
const collections: { kind: number; ms: number }[] = [];
let measuredStart = Infinity;
let measuredEnd = Infinity;

async function measure(sweepOnce: () => Promise<void>) {
  assert.equal(subagentRuns.size, 0, "The harness requires an empty process-local registry");
  const expected = Array.from({ length: runCount }, (_, index) => makeRun(index));
  for (const entry of expected) {
    subagentRuns.set(entry.runId, entry);
  }
  const expectedJson = JSON.stringify(expected);
  const assertUnchanged = () => {
    assert.equal(subagentRuns.size, expected.length);
    for (const entry of expected) {
      assert.equal(subagentRuns.get(entry.runId), entry, "A sweep replaced a retained run");
    }
    assert.equal(JSON.stringify([...subagentRuns.values()]), expectedJson);
  };
  const warmups = historyRetry ? 1 : 100;
  for (let index = 0; index < warmups; index++) {
    await sweepOnce();
  }
  assertUnchanged();
  collectGarbage();
  await nextTurn();
  inspector.connect();
  loop.enable();
  await delay(10);
  writeSync(1, `SWEEP_READY ${JSON.stringify({ pid: process.pid, stateDir, startAt })}\n`);
  if (startAt) {
    assert.ok(Date.now() < startAt, "Missed --start-at after setup and warmup");
    await delay(startAt - Date.now());
  }
  const latency: number[] = [];
  const longestTurn: number[] = [];
  observer.observe({ entryTypes: ["gc"] });
  if (values.allocation) {
    await inspector.post("HeapProfiler.startSampling", {
      samplingInterval: 32_768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
  }
  const before = process.memoryUsage();
  const hostLoadBefore = os.loadavg();
  const cpu = process.cpuUsage();
  const threadCpu = process.threadCpuUsage();
  loop.reset();
  writeGatewayGcTraceMarker("heap-start", profilePath);
  measuredStart = performance.now();
  for (let index = 0; index < operations; index++) {
    const started = performance.now();
    let sliceStarted = started;
    let longest = 0;
    const sampleTurn = () => {
      const at = performance.now();
      longest = Math.max(longest, at - sliceStarted);
      sliceStarted = at;
      heartbeat = setImmediate(sampleTurn);
    };
    let heartbeat = setImmediate(sampleTurn);
    try {
      await sweepOnce();
    } finally {
      clearImmediate(heartbeat);
    }
    const finished = performance.now();
    longestTurn.push(Math.max(longest, finished - sliceStarted));
    latency.push(finished - started);
    await (yieldMs ? delay(yieldMs) : nextTurn());
  }
  measuredEnd = performance.now();
  const usedCpu = process.cpuUsage(cpu);
  const usedThreadCpu = process.threadCpuUsage(threadCpu);
  const after = process.memoryUsage();
  writeGatewayGcTraceMarker("heap-stop", profilePath);
  loop.disable();
  await nextTurn();
  recordGcCollections(observer.takeRecords(), collections, measuredStart, measuredEnd);
  observer.disconnect();
  const profile = values.allocation
    ? (await inspector.post("HeapProfiler.stopSampling")).profile
    : undefined;
  assertUnchanged();
  assert.equal(lifecycleSweeps, historyRetry ? 0 : operations + warmups);
  await inspector.post("Profiler.enable");
  await inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  await sweepOnce();
  const coverage = await inspector.post("Profiler.takePreciseCoverage");
  await inspector.post("Profiler.stopPreciseCoverage");
  await inspector.post("Profiler.disable");
  assertUnchanged();
  const stepNames = new Set([
    ...(historyRetry ? ["readSessionEntryReadOnlyInWorker"] : []),
    "getRecordedSubagentChildAuthority",
    historyRetry ? "settleHistoryRetry" : "settleSubagentCompletionInHistory",
    "reconcileRetiredSubagentCancellation",
    "settleUnreachableYieldedSubagentRun",
    "reconcileDurableSubagentKillIntent",
    "reconcileProvisionalSubagentKill",
    "freezeSessionIdentity",
    "mutateCleanup",
  ]);
  const stepCalls = Object.fromEntries([...stepNames].map((name) => [name, 0]));
  for (const script of coverage.result) {
    if (
      !script.url.includes("/subagents/") &&
      !(
        historyRetry &&
        (script.url === import.meta.url || script.url.includes("/session-entry-read-runtime."))
      )
    ) {
      continue;
    }
    for (const fn of script.functions) {
      if (stepNames.has(fn.functionName)) {
        stepCalls[fn.functionName] = (stepCalls[fn.functionName] ?? 0) + (fn.ranges[0]?.count ?? 0);
      }
    }
  }
  if (historyRetry) {
    assert.equal(stepCalls.settleHistoryRetry, runCount);
  }
  if (profile) {
    writeFileSync(profilePath, JSON.stringify(profile));
  }
  const gc = createGcSummarizer(collections, summarizeDurationDistribution);
  const totalGc = gc();
  const promotion = values["gc-log"]
    ? readGatewayGcTrace(path.resolve(values["gc-log"]), profilePath)
    : undefined;
  const result = {
    scope: historyRetry
      ? "concurrent history settlement for a running requester; no Gateway/model latency claim"
      : "production registry sweep and canonical memory; no Gateway/model latency claim",
    node: process.version,
    workload,
    timer: values.timer,
    observeStalls: values["observe-stalls"],
    runCount,
    composition,
    operations,
    yieldMs,
    startAt,
    stateDir,
    profilePath,
    allocationScope:
      "whole capture includes timing/yield overhead; registry stacks are also reported",
    unchangedRecordsSha256: hash("sha256", expectedJson, "hex"),
    lifecycleSweeps,
    externalEffects: 0,
    stepCalls,
    allocation: profile ? allocation(profile) : null,
    longestTurn: summarizeDurationDistribution(longestTurn),
    ...(historyRetry
      ? { profiledBatchLatency: summarizeDurationDistribution(latency) }
      : {
          idleSweepIntervalMs: 60_000,
          eligibleRunsPerSweep: [...memory.getSubagentSweepRuns(subagentRuns, Date.now())].length,
          profiledSweepLatency: summarizeDurationDistribution(latency),
        }),
    elapsedMs: measuredEnd - measuredStart,
    cpuMs: (usedCpu.user + usedCpu.system) / 1000,
    mainThreadCpuMs: (usedThreadCpu.user + usedThreadCpu.system) / 1000,
    hostLoad: { before: hostLoadBefore, after: os.loadavg() },
    gc: {
      total: totalGc,
      ...(historyRetry
        ? { msPerBatch: totalGc.totalMs / operations }
        : {
            msPerSweep: totalGc.totalMs / operations,
            projectedMsPerIdleMinute: totalGc.totalMs / operations,
          }),
      minor: gc(constants.NODE_PERFORMANCE_GC_MINOR),
      major: gc(constants.NODE_PERFORMANCE_GC_MAJOR),
    },
    promotion: promotion
      ? {
          ...promotion,
          ...(historyRetry
            ? { bytesPerBatch: promotion.promotedBytes / operations }
            : { bytesPerSweep: promotion.promotedBytes / operations }),
        }
      : null,
    eventLoop: summarizeEventLoopDelay(loop),
    memory: { before, after, peakRssBytesIncludingSetup: process.resourceUsage().maxRSS * 1024 },
  };
  const output = `${JSON.stringify(result, null, 2)}\n`;
  if (values.output) {
    writeFileSync(values.output, output);
  }
  writeSync(1, output);
}

try {
  if (historyRetry) {
    await measureHistoryRetries();
  } else {
    await measure(() => (values.timer ? sweeper.runTick() : sweeper.sweepOnce()));
  }
} finally {
  stalls?.stop();
  observer.disconnect();
  loop.disable();
  inspector.disconnect();
  await sweeper.reset();
  subagentRuns.clear();
  for (const [runId, claim] of claims) {
    agentRuns.releaseAgentRunContext(runId, claim);
  }
}
