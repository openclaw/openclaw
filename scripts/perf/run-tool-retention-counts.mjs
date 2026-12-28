#!/usr/bin/env node
import { readHeapSnapshot } from "../lib/v8-heap-snapshot.mjs";

const owners = new Set([
  "AsyncContextFrame",
  "Timeout",
  "TCP",
  "AgentSession",
  "assertCurrent",
  "executeTool",
  "executeCodeModeTool",
  "prepareSystemPromptUpdate",
  "rejectClosedToolExecutionValidation",
  "onRateLimitWait",
  "nextCallId",
  "resolveActiveContextEnginePluginId",
]);
const properties = new Set([
  "validate",
  "toolCallId",
  "continuation",
  "runId",
  "requestId",
  "onRateLimitWait",
]);

function summarize(graph) {
  const { count, starts, kind, name, edgeKind, target, label, shallowBytes } = graph;
  const tools = new Set();
  const markers = new Set();
  const knownTypes = {};
  let liveValidatorStores = 0;
  let closedValidationScopes = 0;
  let attemptsWithContinuation = 0;
  let modelTransportScopes = 0;
  let liveModelTransportCallbacks = 0;
  for (let node = 0; node < count; node++) {
    const type = kind(node);
    const nodeName = name(node);
    if (typeof type !== "string" || typeof nodeName !== "string") {
      throw new Error("Unknown heap snapshot node type or name");
    }
    if ((type === "object" || type === "closure") && owners.has(nodeName)) {
      const key = `${type}:${nodeName}`;
      knownTypes[key] = (knownTypes[key] ?? 0) + 1;
    }
    const fields = type === "object" ? new Map() : undefined;
    for (let edge = starts[node]; edge < starts[node + 1]; edge++) {
      const edgeType = edgeKind(edge);
      const child = target(edge);
      const field = label(edge, edgeType);
      if (!fields || edgeType !== "property") {
        continue;
      }
      if (field.includes("openclaw.beforeToolCallWrapped")) {
        tools.add(node);
        markers.add(child);
      }
      if (properties.has(field)) {
        fields.set(field, child);
      }
    }
    if (!fields) {
      continue;
    }
    const validate = fields.get("validate");
    if (validate !== undefined && fields.has("toolCallId") && kind(validate) === "closure") {
      if (name(validate) === "rejectClosedToolExecutionValidation") {
        closedValidationScopes++;
      } else {
        liveValidatorStores++;
      }
    }
    const continuation = fields.get("continuation");
    if (continuation !== undefined && fields.has("runId") && kind(continuation) === "object") {
      attemptsWithContinuation++;
    }
    if (fields.has("requestId") && fields.has("onRateLimitWait")) {
      modelTransportScopes++;
      if (kind(fields.get("onRateLimitWait")) === "closure") {
        liveModelTransportCallbacks++;
      }
    }
  }
  const paths = toolPaths(graph, tools);
  return {
    nodes: count,
    snapshotShallowMiB: shallowBytes / 1048576,
    wrappedToolObjects: tools.size,
    toolMetadataMarkerKeys: markers.size,
    validationScopeFrames: liveValidatorStores + closedValidationScopes,
    liveValidatorStores,
    closedValidationScopes,
    modelTransportScopes,
    liveModelTransportCallbacks,
    attemptsWithContinuation,
    knownTypes,
    ...paths,
    notes: [
      "Tool markers can be shared by multiple wrapped views; counts are distinct objects and keys.",
      "Validator/attempt counts identify property shapes, not an exhaustive run-owner census.",
      "Paths contain only reviewed known owners from one shortest strong root path; omitted labels are not printed.",
      "Snapshot shallow size is not RSS or the pre-snapshot forced-GC heap measurement.",
    ],
  };
}

function toolPaths({ count, starts, edgeKind, target, label, name }, tools) {
  const parents = new Uint32Array(count).fill(count);
  const queue = new Uint32Array(count);
  parents[0] = 0;
  let write = 1;
  let found = 0;
  for (let read = 0; read < write && found < tools.size; read++) {
    const node = queue[read];
    for (let edge = starts[node]; edge < starts[node + 1]; edge++) {
      const child = target(edge);
      const type = edgeKind(edge);
      if (type === "weak" || type === "shortcut" || parents[child] !== count) {
        continue;
      }
      const field = label(edge, type);
      if (typeof field === "string" && field.includes("part of key")) {
        continue;
      }
      parents[child] = node;
      queue[write++] = child;
      if (tools.has(child)) {
        found++;
      }
    }
  }
  const frames = new Set();
  const paths = new Map();
  for (const tool of tools) {
    if (tool === 0 || parents[tool] === count) {
      continue;
    }
    const trail = [];
    for (let node = tool; ; node = parents[node]) {
      const owner = name(node);
      if (owner === "AsyncContextFrame") {
        frames.add(node);
      }
      if (owners.has(owner)) {
        trail.push(owner);
      }
      if (node === 0) {
        break;
      }
    }
    trail.reverse();
    const key = JSON.stringify(trail);
    const group = paths.get(key);
    if (group) {
      group.tools++;
    } else {
      paths.set(key, { owners: trail, tools: 1 });
    }
  }
  return {
    strongReachableToolsExcludingEphemerons: found,
    toolRetainingAsyncContextFramesOnSelectedPaths: frames.size,
    toolRootPathKnownOwners: [...paths.values()].toSorted(
      (left, right) => right.tools - left.tools,
    ),
  };
}

if (process.argv.length !== 3) {
  console.error("Usage: node scripts/perf/run-tool-retention-counts.mjs settled.heapsnapshot");
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(summarize(await readHeapSnapshot(process.argv[2])), null, 2));
  } catch {
    // Parser errors can quote arbitrary snapshot strings.
    console.error("Could not read the V8 heap snapshot. Check the file path and snapshot format.");
    process.exitCode = 1;
  }
}
if (process.exitCode) {
  console.error("[run-tool-retention-counts] FAILED (exit 1)");
}
