#!/usr/bin/env node
// node scripts/perf/dispatcher-retention-snapshot.mjs SNAPSHOT [EXPECTED_COUNT]
// Counts synthetic marker payload backing stores, not retained or whole-heap bytes.
import { basename } from "node:path";
import { readHeapSnapshot } from "../lib/v8-heap-snapshot.mjs";

function registryPath(graph, registryNodes, markers) {
  if (markers.size === 0) {
    return [];
  }
  // Queue all registry roots first. Their order, then V8's edge order, selects
  // the same shortest path when several registry entries retain a marker.
  const queue = [...registryNodes];
  const parent = new Map(queue.map((node) => [node, null]));
  for (let read = 0; read < queue.length; read++) {
    let node = queue[read];
    if (markers.has(node)) {
      const path = [];
      for (let link = parent.get(node); link; link = parent.get(node)) {
        const { from, edge } = link;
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
      return path.reverse();
    }
    for (let edge = graph.starts[node]; edge < graph.starts[node + 1]; edge++) {
      if (graph.edgeKind(edge) === "weak") {
        continue;
      }
      const child = graph.target(edge);
      if (!parent.has(child)) {
        parent.set(child, { from: node, edge });
        queue.push(child);
      }
    }
  }
  return [];
}

function backingBytes(graph, markers) {
  let bytes = 0;
  for (const marker of markers) {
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
  const markers = new Set();
  const registries = new Set();
  for (let node = 0; node < graph.count; node++) {
    if (graph.kind(node) === "object" && graph.name(node) === "DispatcherRetentionProbeContext") {
      markers.add(node);
    }
  }
  for (let edge = 0; edge < graph.edgeCount; edge++) {
    if (
      graph.edgeKind(edge) === "property" &&
      graph.label(edge, "property").includes("openclaw.activeReplyDispatchers")
    ) {
      registries.add(graph.target(edge));
    }
  }
  if (!registries.size) {
    throw new Error("No production dispatcher registry found in snapshot");
  }
  const path = registryPath(graph, registries, markers);
  const result = {
    snapshot: basename(file),
    marker_objects: markers.size,
    payload_backing_store_bytes: backingBytes(graph, markers),
    registry_to_marker_strong_path: path,
  };
  // Preserve the prior report bytes, including escaped non-ASCII path labels.
  console.log(
    JSON.stringify(result, null, 2).replace(
      /[\u007f-\uffff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    ),
  );
  if (
    expected !== undefined &&
    (!/^[+-]?\d(?:_?\d)*$/u.test(expected.trim()) ||
      BigInt(expected.trim().replaceAll("_", "")) !== BigInt(markers.size))
  ) {
    throw new Error("Marker count differs from the expected count");
  }
  if (markers.size && !path.length) {
    throw new Error("Synthetic markers exist without the expected registry strong path");
  }
}

try {
  await report(process.argv[2], process.argv[3]);
} catch (error) {
  console.error(error.message);
  console.error("[dispatcher-retention-snapshot] FAILED (exit 1)");
  process.exitCode = 1;
}
