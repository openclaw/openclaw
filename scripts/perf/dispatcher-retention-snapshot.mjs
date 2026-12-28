#!/usr/bin/env node
// Counts synthetic marker payload backing stores, not retained or whole-heap bytes.
import { basename } from "node:path";
import { readHeapSnapshot } from "../lib/v8-heap-snapshot.mjs";

function registryPath(graph, markers) {
  const size = markers ? graph.count : 0;
  const parents = new Uint32Array(size).fill(graph.count);
  const parentEdges = new Uint32Array(size);
  const queue = new Uint32Array(size);
  let hasRegistry = false;
  let write = 0;
  for (let edge = 0; edge < graph.edgeCount; edge++) {
    if (
      graph.edgeKind(edge) !== "property" ||
      !graph.label(edge, "property").includes("openclaw.activeReplyDispatchers")
    ) {
      continue;
    }
    const root = graph.target(edge);
    hasRegistry = true;
    if (markers && parents[root] === graph.count) {
      parents[root] = root;
      queue[write++] = root;
    }
  }
  if (!hasRegistry) {
    throw new Error("No production dispatcher registry found in snapshot");
  }
  for (let read = 0; read < write; read++) {
    let node = queue[read];
    if (markers[node]) {
      const path = [];
      while (parents[node] !== node) {
        const from = parents[node];
        const edge = parentEdges[node];
        const type = graph.edgeKind(edge);
        path.push({
          from_type: graph.kind(from),
          from_name: graph.name(from),
          edge_type: type,
          edge: String(graph.label(edge, type)),
          to_type: graph.kind(node),
          to_name: graph.name(node),
        });
        node = from;
      }
      return path.toReversed();
    }
    for (let edge = graph.starts[node]; edge < graph.starts[node + 1]; edge++) {
      if (graph.edgeKind(edge) === "weak") {
        continue;
      }
      const child = graph.target(edge);
      if (parents[child] === graph.count) {
        parents[child] = node;
        parentEdges[child] = edge;
        queue[write++] = child;
      }
    }
  }
  return [];
}

function backingBytes(graph, marker) {
  let bytes = 0;
  for (let edge = graph.starts[marker]; edge < graph.starts[marker + 1]; edge++) {
    if (graph.edgeKind(edge) !== "property" || graph.label(edge, "property") !== "payload") {
      continue;
    }
    const payload = graph.target(edge);
    for (let item = graph.starts[payload]; item < graph.starts[payload + 1]; item++) {
      if (graph.edgeKind(item) === "internal" && graph.label(item, "internal") === "elements") {
        bytes += graph.selfSize(graph.target(item));
      }
    }
  }
  return bytes;
}

async function report(file, expected) {
  let graph;
  try {
    graph = await readHeapSnapshot(file);
  } catch {
    // JSON parser errors can quote heap contents. Keep the public diagnostic fixed.
    throw new Error(
      "Could not read the V8 heap snapshot. Check the file path and snapshot format.",
    );
  }
  let markerCount = 0;
  let payloadBytes = 0;
  let markers;
  for (let node = 0; node < graph.count; node++) {
    if (graph.kind(node) === "object" && graph.name(node) === "DispatcherRetentionProbeContext") {
      markers ??= new Uint8Array(graph.count);
      markers[node] = 1;
      markerCount++;
      payloadBytes += backingBytes(graph, node);
    }
  }
  const path = registryPath(graph, markers);
  const result = {
    snapshot: basename(file),
    marker_objects: markerCount,
    payload_backing_store_bytes: payloadBytes,
    registry_to_marker_strong_path: path,
  };
  console.log(
    JSON.stringify(result, null, 2).replace(
      /[\u007f-\uffff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    ),
  );
  if (
    expected !== undefined &&
    (!/^[+-]?\d(?:_?\d)*$/u.test(expected.trim()) ||
      BigInt(expected.trim().replaceAll("_", "")) !== BigInt(markerCount))
  ) {
    throw new Error("Marker count differs from the expected count");
  }
  if (markerCount && !path.length) {
    throw new Error("Synthetic markers exist without the expected registry strong path");
  }
}

try {
  if (!process.argv[2]) {
    throw new Error(
      "Usage: node scripts/perf/dispatcher-retention-snapshot.mjs SNAPSHOT [EXPECTED_COUNT]",
    );
  }
  await report(process.argv[2], process.argv[3]);
} catch (error) {
  console.error(error.message);
  console.error("[dispatcher-retention-snapshot] FAILED (exit 1)");
  process.exitCode = 1;
}
