import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { subagentRuns } from "../../src/agents/subagents/registry/subagent-registry-memory.js";
import { buildSubagentSessionListReadIndex } from "../../src/agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
import { resolveCurrentRequesterSettleWakeBatch } from "../../src/agents/subagents/registry/subagent-requester-settle-identity.js";
import { copySubagentRunRuntimeOwner } from "../../src/agents/subagents/registry/subagent-run-generation.js";
import { isSubagentRunLive } from "../../src/agents/subagents/registry/subagent-run-liveness.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  releaseAgentRunContext,
} from "../../src/infra/agent-run-registry.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

assert(global.gc, "Run with --expose-gc");
assert(process.env.OPENCLAW_STATE_DIR, "Use an isolated OPENCLAW_STATE_DIR");
const mode = process.argv[2] ?? "timing";
assert(mode === "timing" || mode === "allocation");
const now = Date.UTC(2026, 9, 26);
const claims = new Map<string, string>();
for (let i = 0; i < 10_000; i++) {
  const running = i < 100;
  const row: SubagentRunRecord = {
    runId: `synthetic-${i}`,
    childSessionKey: `agent:main:subagent:synthetic-${i}`,
    childAgentId: "main",
    requesterSessionKey: `agent:main:parent-${Math.floor(i / 5)}`,
    requesterAgentId: "main",
    requesterStorePath: "/synthetic/agents/main/sessions",
    requesterDisplayKey: "main",
    task: "Synthetic liveness measurement",
    cleanup: "keep",
    generation: 1,
    createdAt: now - 60_000,
    execution: running
      ? { status: "running", startedAt: now - 60_000 }
      : { status: "terminal", endedAt: now - 1_000 },
  };
  subagentRuns.set(row.runId, row);
  if (running) {
    const claim = claimAgentRunContext(
      row.runId,
      { agentId: "main", sessionKey: row.childSessionKey },
      { trackOwner: true, ownsContext: true },
    );
    assert(claim);
    claims.set(row.runId, claim);
  }
}
const index = buildSubagentSessionListReadIndex(now, undefined, subagentRuns);
const rows = Array.from(index.inputs.inMemoryRuns);
const settle = process.argv[3] === "settle";
function settledWave(size: number) {
  const observed = Array.from({ length: size }, (_, i): SubagentRunRecord => ({
    ...subagentRuns.get(`synthetic-${i + 100}`)!,
    requesterSessionKey: "agent:main:parent-wave",
    requesterSettleWake: { status: "pending", attemptCount: 0 },
  }));
  const currentRuns = observed
    .map((entry) => copySubagentRunRuntimeOwner(entry, { ...entry }))
    .toReversed();
  const params = {
    observed,
    currentRuns,
    rearmGeneration: undefined,
    pause: false,
    isClaimedByLiveRequesterTurn: () => false,
  };
  return () => resolveCurrentRequesterSettleWakeBatch(params)?.length ?? 0;
}

const iterations = 2_000;
const inspector = new Session();
try {
  for (const size of settle ? [1, 256] : [200, 10_000]) {
    const expected = settle ? size : 100;
    const countLive = () => {
      let live = 0;
      for (let row = 0; row < size; row++) {
        live += Number(isSubagentRunLive(rows[row]));
      }
      return live;
    };
    const read = settle ? settledWave(size) : countLive;
    for (let warmup = 0; warmup < 100; warmup++) {
      assert.equal(read(), expected);
    }
    global.gc();
    if (mode === "allocation") {
      await startCollectedHeapSampling(inspector, 32768);
    }
    const hostLoad = loadavg();
    const before = process.threadCpuUsage();
    const start = performance.now();
    let checksum = 0;
    for (let iteration = 0; iteration < iterations; iteration++) {
      checksum += read();
    }
    const elapsedMs = performance.now() - start;
    const cpu = process.threadCpuUsage(before);
    assert.equal(checksum, iterations * expected);
    const profile =
      mode === "allocation"
        ? (await inspector.post("HeapProfiler.stopSampling")).profile
        : undefined;
    inspector.disconnect();
    console.log(
      JSON.stringify({
        mode,
        workload: settle ? "settle" : size === 200 ? "page" : "broadcast",
        iterations,
        evaluationsPerIteration: size,
        ...(settle ? { settledPerIteration: expected } : { livePerIteration: expected }),
        elapsedMs,
        cpuUsPerIteration: (cpu.user + cpu.system) / iterations,
        allocatedBytesPerIteration: profile
          ? sumSampledHeapBytes(profile.head) / iterations
          : undefined,
        hostLoad,
        hostLoadAfter: loadavg(),
        checksum,
      }),
    );
  }
} finally {
  inspector.disconnect();
  for (const [runId, claim] of claims) {
    releaseAgentRunContext(runId, claim);
    clearAgentRunContext(runId);
  }
  subagentRuns.clear();
}
