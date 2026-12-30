import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

function artifactPath(root, name) {
  if (process.platform === "win32") {
    return resolve(root, name);
  }
  // POSIX traverses directory symlinks before a following "..". Normalizing
  // either the run directory or a snapshot path here can select a different run.
  return isAbsolute(name) ? name : `${root}/${name}`;
}

function number(value, label) {
  assert(Number.isFinite(value), `Missing or invalid ${label}`);
  return value;
}

function entries(value, label) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `Invalid ${label}`);
  return Object.entries(value);
}

function snapshotCounters(root, point) {
  assert(statSync(artifactPath(root, point.artifact)).size > 0, "Empty retained-heap snapshot");
  assert.equal(point.solidUnknownStateOwners, 0, "Unclassified Solid owner");
  const counters = new Map();
  for (const key of [
    "solidLiveOwners",
    "solidDisposedOwners",
    "nodes",
    "documents",
    "jsEventListeners",
    "detachedNodes",
  ]) {
    counters.set(key, number(point[key], key));
  }
  for (const key of ["timeouts", "intervals"]) {
    counters.set(`timers.${key}`, number(point.timers[key], key));
  }
  for (const [owner, listeners] of entries(point.listeners, "listener owners")) {
    for (const [kind, count] of entries(listeners, "listener counts")) {
      counters.set(`listeners.${owner}.${kind}`, number(count, "listener count"));
    }
  }
  return counters;
}

function check(root) {
  assert(root, "Expected the diagnostic artifact directory");
  const read = (name) => JSON.parse(readFileSync(artifactPath(root, name), "utf8"));
  const summary = read("summary.json");
  assert.deepEqual(
    [summary.planned, summary.executed, summary.failed, summary.skipped],
    [3, 3, 0, 0],
    "Expected three successful diagnostic cells",
  );
  assert(Array.isArray(summary.summary), "Invalid diagnostic summary");
  for (const row of summary.summary) {
    assert(
      entries(row.metrics, "summary metrics").every(([, value]) => value === null),
      "Diagnostic cells must not report timing metrics",
    );
  }
  const rows = read("results.json");
  assert(Array.isArray(rows) && rows.length === 3, "Expected three results");
  assert.deepEqual(
    new Set(rows.map((row) => row.bundle)),
    new Set([0, 1, 2]),
    "Expected baseline, candidate and control",
  );

  const samples = [];
  const rejections = [];
  for (const row of rows) {
    assert.equal(row.step, "data-agent-selection-retention");
    assert.equal(row.status, "passed");
    assert.equal(row.measurementClass, "diagnostic");
    const evidence = row.scenarioEvidence;
    assert.equal(evidence.selectionCycles, 10);
    assert.equal(evidence.selectionsPerCycle, 4);
    assert.equal(evidence.selectedMain, true);
    assert.equal(evidence.identityRequests, 0);
    assert.equal(evidence.agentAvatarsInitial, 300);
    assert.equal(evidence.agentAvatarsFinal, 300);
    const retained = number(evidence.agentAvatarsRetained, "retained avatars");
    assert(retained >= 0 && retained <= 300, "Invalid retained avatar count");
    if (row.bundle === 1) {
      assert.equal(retained, 300, "The candidate must retain all avatars");
    }
    assert.deepEqual(
      row.rowIdentity,
      { initial: 300, created: 0, retained: 300, final: 300 },
      "Agent row identity changed",
    );
    assert(
      Object.hasOwn(row, "requests") && Object.hasOwn(row, "hostLoadAverage"),
      "Missing request or host evidence",
    );
    const heap = row.retainedHeap;
    const before = snapshotCounters(root, heap.before);
    const after = snapshotCounters(root, heap.after);
    const structuralChanges = {};
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const delta = (after.get(key) ?? 0) - (before.get(key) ?? 0);
      structuralChanges[key] = delta;
      if (delta > 0) {
        rejections.push({ bundle: row.bundle, counter: key, increase: delta });
      }
    }
    const deltaBytes = number(heap.deltaBytes, "heap delta");
    samples.push({
      bundle: row.bundle,
      beforeBytes: number(heap.beforeBytes, "initial heap size"),
      afterBytes: number(heap.afterBytes, "final heap size"),
      deltaBytes,
      heapBytesPerFourSelectionCycle: deltaBytes / evidence.selectionCycles,
      structuralChanges,
      innerAvatarsRetained: retained,
      requests: row.requests,
      hostLoadAverage: row.hostLoadAverage,
    });
  }
  const candidate = samples.find((sample) => sample.bundle === 1);
  const constantCandidateHeapDifferenceBytes = samples
    .filter((sample) => sample !== candidate)
    .map((baseline) => ({
      againstBundle: baseline.bundle,
      before: candidate.beforeBytes - baseline.beforeBytes,
      after: candidate.afterBytes - baseline.afterBytes,
    }));
  const requiresHeapAttribution = samples
    .filter((sample) => sample.deltaBytes > 0)
    .map((sample) => sample.bundle);
  const note =
    "Finite warmed four-selection cycles only. Positive heap slope needs retained-snapshot attribution; fixed candidate cost is not accumulation.";
  console.log(
    JSON.stringify(
      { samples, constantCandidateHeapDifferenceBytes, rejections, requiresHeapAttribution, note },
      null,
      2,
    ),
  );
  if (rejections.length) {
    return 1;
  }
  return requiresHeapAttribution.length ? 2 : 0;
}

try {
  process.exitCode = check(process.argv[2]);
} catch (error) {
  console.error(error.message);
  console.error("[check-agent-selection-retention] FAILED (exit 1)");
  process.exitCode = 1;
}
