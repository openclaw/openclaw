import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { subagentRuns } from "../../src/agents/subagents/registry/subagent-registry-memory.js";
import {
  buildSubagentSessionListReadIndex,
  listSubagentRunsForRequester,
} from "../../src/agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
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
const scenario = process.argv[3];
const requester = scenario === "shared" || scenario === "unique";
const width = requester ? Number(process.argv[4] ?? 5) : 5;
assert(width === 1 || width === 5);
const now = Date.UTC(2026, 9, 26);
const claims = new Map<string, string>();
for (let i = 0; i < 10_000; i++) {
  const running = i < 100;
  const child = scenario === "shared" && i % (2 * width) >= width ? i - width : i;
  const row: SubagentRunRecord = {
    runId: `synthetic-${i}`,
    childSessionKey: `agent:main:subagent:synthetic-${child}`,
    childAgentId: "main",
    requesterSessionKey: `agent:main:parent-${Math.floor(i / width)}`,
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
const rows = requester
  ? []
  : Array.from(buildSubagentSessionListReadIndex(now, undefined, subagentRuns).inputs.inMemoryRuns);
const iterations = requester ? 20_000 : 2_000;
const inspector = new Session();
try {
  for (const size of requester ? [width] : [200, 10_000]) {
    const expected = requester ? size : 100;
    const list = () => listSubagentRunsForRequester("agent:main:parent-500");
    const countLive = () => {
      let live = 0;
      for (let row = 0; row < size; row++) {
        live += Number(isSubagentRunLive(rows[row]));
      }
      return live;
    };
    const read = requester ? () => list().length : countLive;
    let firstReadMs: number | undefined;
    if (requester) {
      const id = `synthetic-${500 * width}`;
      subagentRuns.set(id, { ...subagentRuns.get(id)!, task: "Updated" });
      global.gc();
      const start = performance.now();
      const first = list();
      firstReadMs = performance.now() - start;
      assert.deepEqual(
        first.map((row) => row.runId),
        Array.from({ length: width }, (_, i): string => `synthetic-${500 * width + i}`),
      );
      assert.equal(first[0]?.task, "Updated");
    }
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
        workload: requester ? scenario : size === 200 ? "page" : "broadcast",
        iterations,
        ...(requester
          ? { firstReadMs, runsPerLookup: size }
          : { evaluationsPerIteration: size, livePerIteration: expected }),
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
