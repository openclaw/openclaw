import assert from "node:assert/strict";
import {
  decodeTestObservations,
  dependencyUnavailableReasons,
  isObservationDependencyPath,
  isObservationPath,
  observationContext,
  observationFile,
  observationFileId,
} from "./ci-test-observations.mjs";

const date = (value) => {
  assert(typeof value === "string" && Number.isFinite(Date.parse(value)), "Invalid recording time");
  return Date.parse(value);
};
const identities = (files) => {
  assert(Array.isArray(files), "Missing file inventory");
  const ids = files.map((file) => observationFileId(observationFile(file))).toSorted();
  assert(new Set(ids).size === ids.length, "Duplicate file identity");
  return ids;
};
const sameInventory = (actual, expected) =>
  assert.deepEqual(identities(actual), identities(expected), "Mismatched file inventory");

function readCapture(capture) {
  assert(capture?.version === 1 && capture.source, "Missing observation export");
  const observations = decodeTestObservations(capture.observations);
  const context = observationContext(observations.context);
  assert(observations.invocations?.length === 1, "Expected one runtime invocation");
  const invocation = observations.invocations[0];
  assert(typeof invocation.id === "string" && invocation.id, "Missing invocation identity");
  assert(
    invocation.dependencyRoot === "" || isObservationPath(invocation.dependencyRoot),
    "Invalid dependency root",
  );
  const files = invocation.files;
  identities(files);
  for (const key of ["runtime", "runtimeVersion", "platform", "arch"]) {
    assert(typeof invocation[key] === "string" && invocation[key], "Missing runtime identity");
  }
  const startedAt = date(capture.source.startedAt);
  const exportedAt = date(capture.source.exportedAt);
  assert(startedAt <= exportedAt, "Export precedes execution");
  const snapshot = capture.preExecution;
  const decision = snapshot?.decision ?? null;
  let graph = null;
  let ranking = null;
  if (snapshot) {
    const before = decodeTestObservations(snapshot.observations);
    assert.deepEqual(observationContext(before.context), context, "Mismatched snapshot source");
    assert(before.invocations?.length === 1, "Mismatched snapshot invocation");
    sameInventory(before.invocations[0].files, files);
    assert(
      before.invocations[0].files.every(
        (file) => file.complete === false && file.outcome === "unknown",
      ),
      "Pre-execution snapshot contains outcomes",
    );
    for (const key of ["id", "dependencyRoot", "runtime", "runtimeVersion", "platform", "arch"]) {
      assert(before.invocations[0][key] === invocation[key], "Mismatched snapshot runtime");
    }
    assert(
      startedAt <= date(snapshot.recordedAt) && date(snapshot.recordedAt) <= exportedAt,
      "Snapshot outside execution",
    );
  }
  if (decision) {
    assert(decision.version === 1 && decision.mode === "shadow", "Unsupported decision");
    assert(
      startedAt <= date(decision.recordedAt) &&
        date(decision.recordedAt) <= date(snapshot.recordedAt),
      "Decision outside pre-execution capture",
    );
    sameInventory(decision.scheduledFiles, files);
    graph = decision.graph;
    ranking = decision.ranking ?? null;
    if (graph) {
      assert(decision.prior && decision.comparison, "Missing prediction prior");
      assert(graph.version === 1 && graph.mode === "shadow", "Unsupported graph");
      assert.deepEqual(observationContext(graph.context), context, "Mismatched prediction source");
      assert(
        graph.baselineRevision === decision.comparison.revision,
        "Mismatched comparison revision",
      );
      assert(date(decision.prior.createdAt) < startedAt, "Prior published after execution started");
      sameInventory(graph.scheduledFiles, files);
      const known = new Set(identities(files));
      assert(
        identities(graph.candidateFiles).every((id) => known.has(id)),
        "Unknown candidate",
      );
    } else {
      assert(!decision.prior && !decision.comparison && !ranking, "Prediction without graph");
    }
    if (ranking) {
      assert(ranking.version === 1, "Unsupported ranking");
      sameInventory(ranking.rows, files);
      assert(
        ranking.rows.every(
          (row) =>
            row.score === null ||
            (typeof row.score === "number" &&
              Number.isFinite(row.score) &&
              row.score >= 0 &&
              row.score <= 1),
        ),
        "Invalid recorded score",
      );
    }
  }
  return {
    context,
    invocation,
    files,
    graph,
    ranking,
    decision,
    graphInputs: snapshot?.graphInputs,
  };
}

function compareGraphs(current, baseline) {
  const runtimeFields = ["runtime", "runtimeVersion", "platform", "arch", "dependencyRoot"];
  const contextMatches = Object.fromEntries(
    Object.keys(current.context).map((key) => [
      key,
      current.context[key] === baseline.context[key],
    ]),
  );
  const runtimeMatches = Object.fromEntries(
    runtimeFields.map((key) => [key, current.invocation[key] === baseline.invocation[key]]),
  );
  const profiles = [baseline.graphInputs, current.graphInputs];
  const validProfiles = profiles.every(
    (profile) =>
      profile?.version === 1 &&
      profile.profile === "unit-fast" &&
      typeof profile.configDigest === "string" &&
      typeof profile.environmentDigest === "string" &&
      /^[a-f0-9]{64}$/u.test(profile.configDigest) &&
      /^[a-f0-9]{64}$/u.test(profile.environmentDigest),
  );
  const sameScope = contextMatches.repository && Object.values(runtimeMatches).every(Boolean);
  const previous = new Map(
    (sameScope ? baseline.files : []).map((file) => [observationFileId(file), file]),
  );
  const graphs = { compared: 0, unchanged: 0, changed: 0, unavailable: 0, agreement: null };
  let shared = 0;
  const known = (file) =>
    file.complete === true &&
    Array.isArray(file.dependencies) &&
    file.dependencies.every(isObservationDependencyPath);
  for (const file of current.files) {
    const before = previous.get(observationFileId(file));
    if (!before) {
      continue;
    }
    shared++;
    if (!known(before) || !known(file)) {
      graphs.unavailable++;
      continue;
    }
    graphs.compared++;
    const left = new Set(before.dependencies);
    const right = new Set(file.dependencies);
    if (
      left.size === right.size &&
      before.dependencies.every((dependency) => right.has(dependency))
    ) {
      graphs.unchanged++;
    } else {
      graphs.changed++;
    }
  }
  graphs.agreement = graphs.compared ? graphs.unchanged / graphs.compared : null;
  return {
    baseline: {
      context: baseline.context,
      runtime: Object.fromEntries(runtimeFields.map((key) => [key, baseline.invocation[key]])),
    },
    matches: {
      context: contextMatches,
      runtime: runtimeMatches,
      graphInputs: validProfiles
        ? profiles[0].configDigest === profiles[1].configDigest &&
          profiles[0].environmentDigest === profiles[1].environmentDigest
        : null,
    },
    files: {
      baseline: baseline.files.length,
      current: current.files.length,
      shared,
      baselineOnly: baseline.files.length - shared,
      currentOnly: current.files.length - shared,
    },
    graphs,
  };
}

export function evaluateAdaptiveCapture(capture, baselineCapture) {
  const current = readCapture(capture);
  const { context, invocation, files, graph, ranking, decision } = current;
  const selected = new Set(graph?.candidateFiles.map(observationFileId));
  const scores = new Map(ranking?.rows.map((row) => [observationFileId(row), row.score]));
  const outcomes = { passed: 0, failed: 0, unknown: 0 };
  /** @type {{recorded: number, unavailable: number, sources: Record<string, number>, reasons: Record<string, number>}} */
  const dependencyCoverage = { recorded: 0, unavailable: 0, sources: {}, reasons: {} };
  const selection = graph
    ? { selected: 0, omitted: 0, failedSelected: 0, failedOmitted: 0, unknown: 0 }
    : null;
  const failures = [];
  const buckets = new Map();
  let observedCompleteFileMs = 0;
  for (const file of files) {
    if (Array.isArray(file.dependencies) && file.dependencies.every(isObservationDependencyPath)) {
      dependencyCoverage.recorded += 1;
      const source = ["vitest-module-graph", "vitest-with-compiler-build-inputs"].includes(
        file.dependencySource,
      )
        ? file.dependencySource
        : "unattributed";
      dependencyCoverage.sources[source] = (dependencyCoverage.sources[source] ?? 0) + 1;
    } else {
      dependencyCoverage.unavailable += 1;
      const reason =
        dependencyUnavailableReasons.find((value) => value === file.dependencyReason) ??
        "unattributed";
      dependencyCoverage.reasons[reason] = (dependencyCoverage.reasons[reason] ?? 0) + 1;
    }
    const id = observationFileId(file);
    const outcome =
      file.complete === true && ["passed", "failed"].includes(file.outcome)
        ? file.outcome
        : "unknown";
    outcomes[outcome] += 1;
    if (selection) {
      selection[selected.has(id) ? "selected" : "omitted"] += 1;
      if (outcome === "failed") {
        selection[selected.has(id) ? "failedSelected" : "failedOmitted"] += 1;
      }
      selection.unknown += Number(outcome === "unknown");
    }
    const score = scores.get(id) ?? null;
    if (ranking) {
      const bucket = buckets.get(score) ?? { score, passed: 0, failed: 0, unknown: 0 };
      bucket[outcome] += 1;
      buckets.set(score, bucket);
    }
    if (outcome !== "unknown" && Number.isFinite(file.durationMs) && file.durationMs >= 0) {
      observedCompleteFileMs += file.durationMs;
    }
    if (outcome === "failed") {
      failures.push({
        ...observationFile(file),
        graphSelected: graph ? selected.has(id) : null,
        recordedScore: score,
        causalStatus: "unattributed",
      });
    }
  }
  return {
    version: 1,
    mode: "recorded-evaluation",
    context,
    runtime: Object.fromEntries(
      ["runtime", "runtimeVersion", "platform", "arch"].map((key) => [key, invocation[key]]),
    ),
    prediction: ranking ? "graph-and-ranking" : graph ? "graph-only" : "unavailable",
    fallbackReasons: decision?.fallbackReasons ?? ["decision-not-recorded"],
    outcomes,
    dependencyCoverage,
    selection,
    scoreBuckets: [...buckets.values()].toSorted((a, b) => (a.score ?? -1) - (b.score ?? -1)),
    failures,
    observedCompleteFileMs,
    ...(baselineCapture === undefined
      ? {}
      : { graphComparison: compareGraphs(current, readCapture(baselineCapture)) }),
    limitations: [
      "Source, prior and artifact provenance require independent verification.",
      "Raw failures are not causal regression labels.",
      "Module graphs and compiler build inputs do not establish runtime filesystem coverage.",
      "Summed file durations are not wall time, CPU time or counterfactual savings.",
      "This report performs no inference and changes no test execution.",
      ...(baselineCapture === undefined
        ? []
        : ["Matching inputs or observed graph agreement do not establish safe test omission."]),
    ],
  };
}
