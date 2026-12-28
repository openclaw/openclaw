#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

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

// A dense edge table can exceed V8's backing-store limit for one Array.
// Fixed-size pages keep snapshot offsets directly addressable across batches.
const pageSize = 65536;
class SnapshotColumn {
  pages = [];
  length = 0;

  append(entries) {
    let page = this.pages.at(-1);
    for (const entry of entries) {
      if (!page || page.length === pageSize) {
        page = [];
        this.pages.push(page);
      }
      page.push(entry);
    }
    this.length += entries.length;
  }

  at(index) {
    return this.pages[Math.floor(index / pageSize)]?.[index % pageSize];
  }

  unsignedAt(index) {
    const value = this.at(index);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid numeric heap snapshot field");
    }
    return value;
  }
}

// V8 puts the large columns in top-level arrays. Parse batches of whole elements
// and parse the outer document with array references so order and JSON errors
// stay observable without constructing one enormous JavaScript string.
async function readSnapshot(file) {
  const arrays = [];
  const outer = [];
  let batch = [];
  let batchLength = 0;
  let values;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  function finishBatch(last, final) {
    batch.push(last);
    const entries = JSON.parse("[" + batch.join("") + "]");
    if (!entries.length && (!final || values.length)) {
      throw new Error("Missing array element");
    }
    values.append(entries);
    batch = [];
    batchLength = 0;
  }
  const stream = Readable.toWeb(createReadStream(file)).pipeThrough(
    new TextDecoderStream("utf-8", { fatal: true, ignoreBOM: true }),
  );
  for await (const chunk of stream) {
    // Runs of formatting whitespace carry no data between JSON tokens. Keep one
    // separator so very long padding is bounded and adjacent numbers stay distinct.
    if (!quoted && /^[ \n\r\t]+$/u.test(chunk)) {
      (values ? batch : outer).push(" ");
      continue;
    }
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index];
      if (quoted) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          quoted = false;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === "[" || char === "{") {
        if (char === "[" && depth === 1) {
          outer.push(chunk.slice(start, index), "[" + arrays.length + "]");
          values = new SnapshotColumn();
          arrays.push(values);
          start = index + 1;
        }
        depth++;
      } else if (char === "]" || char === "}") {
        if (char === "]" && depth === 2 && values) {
          finishBatch(chunk.slice(start, index), true);
          values = undefined;
          start = index + 1;
        }
        depth--;
      } else if (
        char === "," &&
        depth === 2 &&
        values &&
        batchLength + index - start >= 1024 * 1024
      ) {
        finishBatch(chunk.slice(start, index), false);
        start = index + 1;
      }
    }
    const tail = chunk.slice(start);
    if (values) {
      batch.push(tail);
      batchLength += tail.length;
    } else {
      outer.push(tail);
    }
  }
  if (values) {
    throw new Error("Incomplete heap snapshot array");
  }
  const data = JSON.parse(outer.join(""));
  for (const [key, ref] of Object.entries(data)) {
    if (Array.isArray(ref)) {
      data[key] = arrays[ref[0]];
    }
  }
  return data;
}

function summarize({ snapshot, nodes, edges, strings }) {
  const { meta } = snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const columns = (fields) => Object.fromEntries(fields.map((field, offset) => [field, offset]));
  const nodeFields = columns(meta.node_fields);
  const edgeFields = columns(meta.edge_fields);
  if (
    ![nodes, edges, strings].every((table) => table instanceof SnapshotColumn) ||
    !["type", "name", "edge_count", "self_size"].every((field) =>
      Object.hasOwn(nodeFields, field),
    ) ||
    !["type", "name_or_index", "to_node"].every((field) => Object.hasOwn(edgeFields, field))
  ) {
    throw new Error("Missing heap snapshot columns");
  }
  const count = nodes.length / nodeWidth;
  const edgeCount = edges.length / edgeWidth;
  if (
    !Number.isSafeInteger(count) ||
    !count ||
    !Number.isSafeInteger(edgeCount) ||
    (snapshot.node_count !== undefined && snapshot.node_count !== count) ||
    (snapshot.edge_count !== undefined && snapshot.edge_count !== edgeCount)
  ) {
    throw new Error("Incomplete heap snapshot tables");
  }
  const kind = (node) =>
    meta.node_types[nodeFields.type][nodes.unsignedAt(node * nodeWidth + nodeFields.type)];
  const name = (node) => strings.at(nodes.unsignedAt(node * nodeWidth + nodeFields.name));
  const edgeKind = (edge) => {
    const type =
      meta.edge_types[edgeFields.type][edges.unsignedAt(edge * edgeWidth + edgeFields.type)];
    if (typeof type !== "string") {
      throw new Error("Unknown heap snapshot edge type");
    }
    return type;
  };
  const target = (edge) => {
    const node = edges.unsignedAt(edge * edgeWidth + edgeFields.to_node) / nodeWidth;
    if (!Number.isInteger(node) || node >= count) {
      throw new Error("Invalid heap snapshot edge target");
    }
    return node;
  };
  const label = (edge, type) => {
    const offset = edge * edgeWidth + edgeFields.name_or_index;
    // V8 writes numeric element and hidden indices as signed ints, including sparse array keys.
    if (type === "element" || type === "hidden") {
      if (!Number.isSafeInteger(edges.at(offset))) {
        throw new Error("Invalid heap snapshot edge index");
      }
      return "";
    }
    const value = strings.at(edges.unsignedAt(offset));
    if (typeof value !== "string") {
      throw new Error("Unknown heap snapshot edge name");
    }
    return value;
  };
  const starts = new Uint32Array(count + 1);
  let shallowBytes = 0;
  for (let node = 0; node < count; node++) {
    const outgoing = nodes.unsignedAt(node * nodeWidth + nodeFields.edge_count);
    if (outgoing > edgeCount - starts[node]) {
      throw new Error("Invalid outgoing edge count");
    }
    starts[node + 1] = starts[node] + outgoing;
    shallowBytes += nodes.unsignedAt(node * nodeWidth + nodeFields.self_size);
  }
  if (starts[count] !== edgeCount) {
    throw new Error("Heap snapshot edge count mismatch");
  }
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
  const paths = toolPaths({ count, starts, edgeKind, target, label, name }, tools);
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
      if (label(edge, type).includes("part of key")) {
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
    console.log(JSON.stringify(summarize(await readSnapshot(process.argv[2])), null, 2));
  } catch {
    // Parser errors can quote arbitrary snapshot strings.
    console.error("Could not read the V8 heap snapshot. Check the file path and snapshot format.");
    process.exitCode = 1;
  }
}
if (process.exitCode) {
  console.error("[run-tool-retention-counts] FAILED (exit 1)");
}
