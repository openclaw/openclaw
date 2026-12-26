import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { setImmediate as nextTurn } from "node:timers/promises";
import { prepareAgentRunTerminalReply } from "../../src/agents/agent-run-terminal-reply.js";
import {
  compactSubagentRunForMemory,
  getSubagentSessionReadLookup,
  immutableSubagentRunSessionList,
  subagentRuns,
} from "../../src/agents/subagents/registry/subagent-registry-memory.js";
import { createSubagentSessionListReadIndex } from "../../src/agents/subagents/registry/subagent-registry-read-index.js";
import { buildSubagentRunReadTopology } from "../../src/agents/subagents/registry/subagent-registry-read-topology.js";
import type { SubagentRunReadRecord } from "../../src/agents/subagents/registry/subagent-registry-read.types.js";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
import { SubagentSessionReadLookup } from "../../src/agents/subagents/registry/subagent-session-read-scope.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.js";

assert(global.gc, "Run with --expose-gc");
const mode = process.argv[2] ?? "timing";
assert(
  [
    "timing",
    "allocation",
    "preview-timing",
    "preview-allocation",
    "lookup-timing",
    "lookup-allocation",
    "selection-timing",
    "selection-allocation",
    "topology-timing",
    "topology-allocation",
    "view-timing",
    "view-allocation",
  ].includes(mode),
);
const previewOnly = mode.startsWith("preview-");
const previews: Array<ReturnType<typeof prepareAgentRunTerminalReply>["terminalReply"]> = [];
const selectionOnly = mode.startsWith("selection-");
const lookupOnly = selectionOnly || mode.startsWith("lookup-");
const topologyOnly = mode.startsWith("topology-");
const viewOnly = mode.startsWith("view-");
const allocation = mode.endsWith("allocation");
const count = parseStrictIntegerOption({
  raw: process.argv.find((arg) => arg.startsWith("--batch-runs="))?.slice("--batch-runs=".length),
  label: "--batch-runs",
  fallback: lookupOnly || topologyOnly ? 10_000 : 1_000,
  min: 1,
});
let persisted = new SubagentSessionReadLookup();
const topologyRuns = new Map<string, SubagentRunRecord>();
let topology: ReturnType<typeof buildSubagentRunReadTopology<SubagentRunRecord>> | undefined;
const viewRuns = new Map<string, SubagentRunReadRecord>();
let view: ReturnType<typeof createSubagentSessionListReadIndex> | undefined;
function disposeView() {
  view?.dispose();
  view = undefined;
}
function createRun(index: number): SubagentRunRecord {
  const text =
    lookupOnly || topologyOnly || viewOnly
      ? "short reply"
      : Buffer.from(`Synthetic reply ${index}. `.repeat(2_000).slice(0, 32_768)).toString();
  return {
    runId: `run-${index}`,
    childSessionKey: `agent:main:subagent:${index}`,
    childAgentId: "main",
    requesterSessionKey:
      lookupOnly || topologyOnly ? `agent:main:parent:${index % 2_000}` : "agent:main:main",
    requesterDisplayKey: "main",
    task: `Synthetic task ${index}`,
    cleanup: "keep",
    createdAt: index + 1,
    execution: { status: "terminal", endedAt: index + 2, outcome: { status: "ok" } },
    cleanupCompletedAt: index + 3,
    expectsCompletionMessage: true,
    delivery: { status: "delivered" },
    completion: {
      required: true,
      resultText: text,
      terminalReply: prepareAgentRunTerminalReply({ rawText: text }).terminalReply,
      capturedAt: index + 2,
    },
  };
}
function append(start: number, end: number) {
  for (let i = start; i < end; i++) {
    const run = createRun(i);
    if (previewOnly) {
      previews.push(run.completion!.terminalReply!);
      continue;
    }
    const row = compactSubagentRunForMemory(run);
    if (topologyOnly) {
      topologyRuns.set(row.runId, row);
      continue;
    }
    subagentRuns.set(row.runId, row);
    if (viewOnly) {
      viewRuns.set(row.runId, immutableSubagentRunSessionList(subagentRuns.get(row.runId)!));
    }
    if (lookupOnly) {
      persisted.set(row.runId, row);
    }
  }
  if (previewOnly) {
    assert.equal(previews.length, end);
    return;
  }
  if (viewOnly) {
    disposeView();
    view = createSubagentSessionListReadIndex(
      {
        snapshotIdentity: () => viewRuns,
        runs: () => new Map(viewRuns),
        prepare: async () => {},
      },
      end + 10,
    );
    assert.equal(view.read(end + 10).runsByChildSessionKey.size, end);
    return;
  }
  if (topologyOnly) {
    topology = buildSubagentRunReadTopology({
      runs: new Map(topologyRuns),
      inMemoryRuns: topologyRuns.values(),
    });
    assert.equal(topology.runsByChildSessionKey.size, end);
    return;
  }
  const lookup = getSubagentSessionReadLookup(subagentRuns);
  if (lookupOnly) {
    for (let i = 0; i < 2_000; i++) {
      const parent = `agent:main:parent:${i}`;
      const expected = i < end ? Math.ceil((end - i) / 2_000) : 0;
      assert.equal(persisted.selectSessions([parent], lookup).cacheKeys.length, expected);
      assert.equal(lookup.selectControllers(new Set([parent])).length, expected);
    }
  } else {
    assert.equal(lookup.selectSessions(["agent:main:main"], lookup).cacheKeys.length, end);
  }
}
async function heap() {
  await nextTurn();
  global.gc!();
  await nextTurn();
  global.gc!();
  return process.memoryUsage().heapUsed;
}
append(0, lookupOnly || topologyOnly ? 2_000 : 100);
subagentRuns.clear();
persisted = new SubagentSessionReadLookup();
topologyRuns.clear();
topology = undefined;
disposeView();
viewRuns.clear();
previews.length = 0;
// Populate both indexes before measuring repeated session list reads.
const selectionsPerBatch = 1_000;
const parents = selectionOnly
  ? Array.from({ length: 20 }, (_, index) => `agent:main:parent:${index}`)
  : [];
if (selectionOnly) {
  append(0, count);
}
const baselineHeap = await heap();
const inspector = new Session();
if (allocation) {
  await startCollectedHeapSampling(inspector, 16_384);
}
const load = loadavg();
const points = [];
for (let batch = 0; batch < 2; batch++) {
  const before = process.threadCpuUsage();
  const started = performance.now();
  if (selectionOnly) {
    const live = getSubagentSessionReadLookup(subagentRuns);
    const expected =
      Math.floor(count / 2_000) * parents.length + Math.min(count % 2_000, parents.length);
    for (let read = 0; read < selectionsPerBatch; read++) {
      const result = persisted.selectSessions(parents, live);
      assert.equal(result.cacheKeys.length, expected);
      assert.equal(result.liveCacheKeys.length, expected);
    }
  } else {
    append(batch * count, (batch + 1) * count);
  }
  const elapsedMs = performance.now() - started;
  const cpu = process.threadCpuUsage(before);
  points.push({
    runs: previewOnly ? previews.length : topologyOnly ? topologyRuns.size : subagentRuns.size,
    cpuMs: (cpu.user + cpu.system) / 1_000,
    elapsedMs,
    retainedBytes: (await heap()) - baselineHeap,
  });
}
let allocatedBytes: number | undefined;
if (allocation) {
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  allocatedBytes = sumSampledHeapBytes(profile.head);
  inspector.disconnect();
}
disposeView();
const releasedViewRetainedBytes = viewOnly ? (await heap()) - baselineHeap : undefined;
console.log(
  JSON.stringify({
    mode,
    iterations: (selectionOnly ? selectionsPerBatch : count) * 2,
    load,
    points,
    allocatedBytes,
    releasedViewRetainedBytes,
  }),
);
subagentRuns.clear();
if (process.argv.includes("--assert-retention")) {
  assert(
    ["timing", "lookup-timing", "preview-timing"].includes(mode),
    "Retention budget requires an untraced payload or lookup pass",
  );
  const bytesPerRun = (points[1]!.retainedBytes - points[0]!.retainedBytes) / count;
  const budget = lookupOnly ? 3_300 : previewOnly ? 10_240 : 8_192;
  assert(bytesPerRun < budget, `Retention ${bytesPerRun} bytes/run exceeds ${budget}`);
}
