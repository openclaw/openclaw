import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const checker = path.resolve("scripts/check-agent-selection-retention.mjs");

function fixture() {
  const dir = createTempDir("agent-selection-retention-");
  function point(artifact: string) {
    writeFileSync(path.join(dir, artifact), "synthetic snapshot");
    return {
      artifact,
      solidUnknownStateOwners: 0,
      solidLiveOwners: 4,
      solidDisposedOwners: 3,
      nodes: 700,
      documents: 1,
      jsEventListeners: 6,
      detachedNodes: 0,
      timers: { timeouts: 2, intervals: 1 },
      listeners: { document: { click: 6 } } as Record<string, Record<string, number>>,
    };
  }
  const rows = [2, 1, 0].map((bundle) => ({
    bundle,
    step: "data-agent-selection-retention",
    status: "passed",
    measurementClass: "diagnostic",
    scenarioEvidence: {
      selectionCycles: 10,
      selectionsPerCycle: 4,
      selectedMain: true,
      identityRequests: 0,
      agentAvatarsInitial: 300,
      agentAvatarsRetained: bundle === 1 ? 300 : 0,
      agentAvatarsFinal: 300,
    },
    rowIdentity: { initial: 300, created: 0, retained: 300, final: 300 },
    retainedHeap: {
      before: point(`${bundle}.before.heapsnapshot`),
      after: point(`${bundle}.after.heapsnapshot`),
      beforeBytes: 1000 + bundle * 10,
      afterBytes: 980 + bundle * 10,
      deltaBytes: -20,
    },
    requests: { "agent.identity.get": 0 },
    hostLoadAverage: [1, 2, 3],
  }));
  const summary = {
    planned: 3,
    executed: 3,
    failed: 0,
    skipped: 0,
    summary: [{ metrics: { heap: null } }],
  };
  function run(runDirectory = dir) {
    writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary));
    const input = JSON.stringify(rows);
    const resultsFile = path.join(dir, "results.json");
    writeFileSync(resultsFile, input);
    const result = spawnSync(resolveTestNodeExecPath(), [checker, runDirectory], {
      encoding: "utf8",
      env: { ...process.env, PATH: dir },
    });
    expect(result.error).toBeUndefined();
    expect(readFileSync(resultsFile, "utf8")).toBe(input);
    return result;
  }
  return { dir, rows, run, summary };
}

it("preserves the bundle order and separates fixed cost from changes within a bundle", () => {
  const { rows, run } = fixture();
  const control = rows[0]!;
  control.retainedHeap.after.listeners = {};
  const result = run();
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.samples.map((sample: { bundle: number }) => sample.bundle)).toEqual([2, 1, 0]);
  expect(report.samples[0]).toMatchObject({
    heapBytesPerFourSelectionCycle: -2,
    innerAvatarsRetained: 0,
    structuralChanges: { "listeners.document.click": -6 },
    requests: control.requests,
    hostLoadAverage: control.hostLoadAverage,
  });
  expect(report.constantCandidateHeapDifferenceBytes).toEqual([
    { againstBundle: 2, before: -10, after: -10 },
    { againstBundle: 0, before: 10, after: 10 },
  ]);
  expect(report.requiresHeapAttribution).toEqual([]);
  expect(report.rejections).toEqual([]);
});

it("requests attribution on heap growth and gives structural growth precedence", () => {
  const { rows, run } = fixture();
  const heap = rows[1]!.retainedHeap;
  heap.afterBytes = heap.beforeBytes + 25;
  heap.deltaBytes = 25;
  const slope = run();
  expect(slope.status).toBe(2);
  expect(JSON.parse(slope.stdout).requiresHeapAttribution).toEqual([1]);
  heap.after.timers.timeouts++;
  heap.after.listeners.window = { resize: 2 };
  const structural = run();
  expect(structural.status).toBe(1);
  const report = JSON.parse(structural.stdout);
  expect(report.requiresHeapAttribution).toEqual([1]);
  expect(report.rejections).toEqual([
    { bundle: 1, counter: "timers.timeouts", increase: 1 },
    { bundle: 1, counter: "listeners.window.resize", increase: 2 },
  ]);
});

it.skipIf(process.platform === "win32")("follows directory links in saved artifact paths", () => {
  const { dir, rows, run } = fixture();
  const snapshots = path.join(dir, "snapshots");
  mkdirSync(snapshots);
  const link = path.join(createTempDir("agent-selection-archive-"), "latest");
  symlinkSync(snapshots, link);
  rows[0]!.retainedHeap.after.artifact = `${link}/../${rows[0]!.retainedHeap.after.artifact}`;
  expect(run(`${link}/..`).status).toBe(0);
});

it.each([
  "extra identity field",
  "duplicate bundle",
  "candidate avatar loss",
  "missing snapshot",
  "empty snapshot",
  "failed summary",
])("rejects invalid proof without emitting a report: %s", (input) => {
  const { dir, rows, run, summary } = fixture();
  const candidate = rows[1]!;
  const artifact = path.join(dir, candidate.retainedHeap.after.artifact);
  switch (input) {
    case "extra identity field":
      Object.assign(candidate.rowIdentity, { extra: 0 });
      break;
    case "duplicate bundle":
      candidate.bundle = 2;
      break;
    case "candidate avatar loss":
      candidate.scenarioEvidence.agentAvatarsRetained--;
      break;
    case "missing snapshot":
      rmSync(artifact);
      break;
    case "empty snapshot":
      writeFileSync(artifact, "");
      break;
    case "failed summary":
      summary.failed++;
      break;
  }
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("FAILED (exit 1)");
});
