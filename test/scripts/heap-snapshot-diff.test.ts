import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Edges = Array<[type: number, target: number, name?: string]>;
type FixtureNode = [
  id: number,
  name: string,
  size: number,
  edges?: Edges,
  type?: (typeof nodeTypes)[number],
];
const refs = (...targets: number[]): Edges => targets.map((target) => [0, target]);
const nodeTypes = [
  "object",
  "string",
  "array",
  "closure",
  "code",
  "sliced string",
  "concatenated string",
] as const;
const edgeTypes = ["property", "weak", "shortcut", "internal", "element", "hidden"];
const properties = (names: Record<number, string>): Edges =>
  Object.entries(names).map(([target, name]) => [0, Number(target), name]);
const internals = (...targets: number[]): Edges => targets.map((target) => [3, target]);

function scriptNode(
  id: number,
  name: string,
  source: number,
  nameNode: number,
  additionalEdges: Edges = [],
): FixtureNode {
  return [id, name, 10, [[3, source, "source"], [3, nameNode, "name"], ...additionalEdges], "code"];
}

function fixture(grown: boolean) {
  const growthEdges: Edges = grown ? [[0, 8]] : [];
  const growthNodes: FixtureNode[] = grown
    ? [
        [17, "Cache 🦞", 5, [[0, 9]]],
        [19, "Payload", 20],
      ]
    : [];
  const nodes: FixtureNode[] = [
    [1, "root", 0, [[0, 1, "cache"], [0, 2], [1, 7], [2, 4, "shortcut"], ...growthEdges]],
    [3, "Cache 🦞", 10, properties({ 3: "nested", 5: "shared" })],
    [5, "Cache 🦞", 20, [[0, 5]]],
    [7, "Cache 🦞", 5, [[0, 4, "payload"]]],
    [9, "Payload", grown ? 90 : 40, [[0, 3]]],
    [11, "Shared", grown ? 70 : 30],
    [13, "Detached", 1_000, [[0, 1]]],
    [15, "WeakOnly", 2_000],
    ...growthNodes,
  ];
  return snapshot(nodes, "x".repeat(1024 * 1024));
}

function snapshot(nodes: FixtureNode[], unusedString = "") {
  const edges = nodes.flatMap((node) => node[3] ?? []);
  const strings = [
    unusedString,
    ...new Set([...nodes.map((node) => node[1]), ...edges.map((edge) => edge[2] ?? "ref")]),
  ];
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ["type", "name", "id", "self_size", "edge_count"],
        node_types: [nodeTypes, "string", "number", "number", "number"],
        edge_fields: ["type", "name_or_index", "to_node"],
        edge_types: [edgeTypes, "string_or_number", "node"],
      },
      node_count: nodes.length,
      edge_count: edges.length,
    },
    nodes: nodes.flatMap(([id, name, size, outgoing = [], type = "object"]) => [
      nodeTypes.indexOf(type),
      strings.indexOf(name),
      id,
      size,
      outgoing.length,
    ]),
    edges: edges.flatMap(([type, target, name]) => [
      type,
      strings.indexOf(name ?? "ref"),
      target * 5,
    ]),
    strings,
  });
}

function run(
  snapshots: string[],
  args: string[] = [],
  labels: string[] = [],
  scripts: string[] = [],
) {
  const directory = tempDirs.make("heap-snapshot-diff-");
  const files = snapshots.map((contents, index) => {
    const file = path.join(directory, `${index}.heapsnapshot`);
    writeFileSync(file, contents);
    return file;
  });
  const mode = snapshots.length === 1 ? ["--summary"] : ["--json"];
  if (snapshots.length === 1) {
    const allowlist = path.join(directory, "source-labels.txt");
    writeFileSync(allowlist, labels.join("\n"));
    mode.push("--labels", allowlist);
  }
  if (args.includes("--code-by-script")) {
    const allowlist = path.join(directory, "script-files.txt");
    writeFileSync(allowlist, scripts.join("\n"));
    mode.push("--script-allowlist", allowlist);
  }
  return JSON.parse(
    execFileSync(process.execPath, ["scripts/heap-snapshot-diff.mjs", ...mode, ...files, ...args], {
      encoding: "utf8",
    }),
  );
}

it.each([
  { registryEdge: 2, expectedCount: "1", status: 0 },
  { registryEdge: 2, expectedCount: "\u0085+０_١\u3000", status: 0 },
  { registryEdge: 2, expectedCount: "𝟚", status: 1 },
  { registryEdge: 2, expectedCount: "٠__١", status: 1 },
  { registryEdge: 1, expectedCount: "1", status: 1 },
  { registryEdge: 2, expectedCount: "0", status: 1 },
])(
  "reports the dispatcher path before checking its count and reachability (case %#)",
  ({ registryEdge, expectedCount, status }) => {
    const directory = tempDirs.make("dispatcher-retention-");
    const file = path.join(directory, "settled.heapsnapshot");
    const marker = "DispatcherRetentionProbeContext";
    const registry = "Symbol(openclaw.activeReplyDispatchers)";
    writeFileSync(
      file,
      snapshot([
        [1, "root", 0, properties({ 1: registry, 2: registry })],
        [3, "first 🦊", 0, [[registryEdge, 3, "first"]]],
        [5, "second", 0, [[registryEdge, 3, "second"]]],
        [7, marker, 8, properties({ 4: "payload", 6: "unrelated" })],
        [
          9,
          "Array",
          16,
          [
            [3, 5, "elements"],
            [0, 6, "elements"],
          ],
        ],
        [11, "elements", 64, [], "array"],
        [13, marker, 4096, [], "string"],
      ]),
    );
    const result = spawnSync(
      process.execPath,
      ["scripts/perf/dispatcher-retention-snapshot.mjs", file, expectedCount],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(status);
    expect(JSON.parse(result.stdout)).toEqual({
      snapshot: "settled.heapsnapshot",
      marker_objects: 1,
      payload_backing_store_bytes: 64,
      registry_to_marker_strong_path:
        registryEdge === 1
          ? []
          : [
              {
                from_type: "object",
                from_name: "first 🦊",
                edge_type: "shortcut",
                edge: "first",
                to_type: "object",
                to_name: marker,
              },
            ],
    });
    if (registryEdge !== 1) {
      expect(result.stdout).toContain("first \\ud83e\\udd8a");
    }
    if (status !== 0) {
      expect(result.stderr).toContain(
        registryEdge === 1 ? "without the expected registry strong path" : "Marker count differs",
      );
      expect(result.stderr).toContain("[dispatcher-retention-snapshot] FAILED (exit 1)");
    }
  },
);

it("requires a dispatcher registry even when no synthetic markers remain", () => {
  const directory = tempDirs.make("dispatcher-retention-");
  const file = path.join(directory, "settled.heapsnapshot");
  const args = ["scripts/perf/dispatcher-retention-snapshot.mjs", file, "0"];
  writeFileSync(file, snapshot([[1, "root", 0]]));
  let result = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("No production dispatcher registry");
  writeFileSync(
    file,
    snapshot([
      [1, "root", 0, properties({ 1: "Symbol(openclaw.activeReplyDispatchers)" })],
      [3, "Set", 0],
    ]),
  );
  result = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    marker_objects: 0,
    registry_to_marker_strong_path: [],
  });
});

it.each([
  ["last registry target", "edges", 5, null],
  ["marker type", "nodes", 10, nodeTypes.length],
  ["marker name", "nodes", 11, 4096],
] as const)(
  "rejects a damaged %s before publishing a zero-marker report",
  (field, table, index, value) => {
    const registry = "Symbol(openclaw.activeReplyDispatchers)";
    const subject = field === "last registry target" ? "Set" : "DispatcherRetentionProbeContext";
    const damaged = JSON.parse(
      snapshot([
        [1, "root", 0, properties({ 1: registry, 2: registry })],
        [3, "Set", 0],
        [5, subject, 0],
      ]),
    ) as Record<"nodes" | "edges", (number | null)[]>;
    damaged[table][index] = value;
    const file = path.join(tempDirs.make("dispatcher-retention-"), "damaged.heapsnapshot");
    writeFileSync(file, JSON.stringify(damaged));
    for (const args of [
      ["scripts/perf/dispatcher-retention-snapshot.mjs", file, "0"],
      ["scripts/perf/run-tool-retention-counts.mjs", file],
    ]) {
      const result = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("FAILED (exit 1)");
    }
  },
);

it.each([false, true])(
  "rejects a damaged outgoing reference even if traversal ends early (retained=%s)",
  (hasMarker) => {
    const graph = JSON.parse(
      snapshot([
        [1, "root", 0, properties({ 1: "Symbol(openclaw.activeReplyDispatchers)" })],
        [3, "Set", 0, hasMarker ? properties({ 2: "entry" }) : internals(2)],
        [
          5,
          hasMarker ? "DispatcherRetentionProbeContext" : "Array",
          0,
          hasMarker ? properties({ 3: "unrelated" }) : [],
        ],
        [7, "Object", 0],
      ]),
    ) as { edges: (number | null)[] };
    graph.edges[graph.edges.length - 1] = null;
    const file = path.join(tempDirs.make("dispatcher-retention-"), "damaged.heapsnapshot");
    writeFileSync(file, JSON.stringify(graph));
    const result = spawnSync(
      process.execPath,
      ["scripts/perf/dispatcher-retention-snapshot.mjs", file, hasMarker ? "1" : "0"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("FAILED (exit 1)");
  },
);

it("shows how to invoke the dispatcher report when its snapshot path is missing", () => {
  const script = "scripts/perf/dispatcher-retention-snapshot.mjs";
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(`Usage: node ${script} SNAPSHOT [EXPECTED_COUNT]`);
});

it("counts run tools by property shape and the first shortest strong owner path", () => {
  const directory = tempDirs.make("run-tool-retention-");
  const file = path.join(directory, "settled.heapsnapshot");
  const marker = "synthetic-only Symbol(openclaw.beforeToolCallWrapped)";
  const ephemeron = "synthetic-only part of key in WeakMap";
  const tool = (id: number): FixtureNode => [id, "synthetic-only tool", 10, [[0, 11, marker]]];
  for (const firstOwner of [1, 2]) {
    const roots: Edges = [
      ...refs(firstOwner, 3 - firstOwner),
      [1, 6],
      [2, 7],
      [3, 8, ephemeron],
      [4, 9, ephemeron],
      [5, 10, ephemeron],
    ];
    writeFileSync(
      file,
      snapshot([
        [0, "root", 0, roots],
        [1, "AsyncContextFrame", 0, refs(3, 4)],
        [2, "AgentSession", 0, refs(3, 5)],
        ...Array.from({ length: 8 }, (_, index) => tool(index + 3)),
        [11, "synthetic-only marker target", 0],
        [12, "assertCurrent", 0, [], "closure"],
        [13, "rejectClosedToolExecutionValidation", 0, [], "closure"],
        [14, "live", 0, properties({ 12: "validate", 11: "toolCallId" })],
        [15, "closed", 0, properties({ 13: "validate", 11: "toolCallId" })],
        [16, "attempt", 0, properties({ 1: "runId", 11: "continuation" })],
        [17, "active", 0, properties({ 12: "onRateLimitWait", 11: "requestId" })],
        [18, "inactive", 0, properties({ 11: "onRateLimitWait", 12: "requestId" })],
        [19, "false marker", 0, [[3, 11, marker]]],
      ]),
    );
    const output = execFileSync(
      process.execPath,
      ["scripts/perf/run-tool-retention-counts.mjs", file],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: directory },
      },
    );
    expect(output).not.toContain("synthetic-only");
    const report = JSON.parse(output);
    expect(report).toMatchObject({
      nodes: 20,
      snapshotShallowMiB: 80 / 1048576,
      wrappedToolObjects: 8,
      toolMetadataMarkerKeys: 1,
      validationScopeFrames: 2,
      liveValidatorStores: 1,
      closedValidationScopes: 1,
      attemptsWithContinuation: 1,
      modelTransportScopes: 2,
      liveModelTransportCallbacks: 1,
      strongReachableToolsExcludingEphemerons: 5,
      toolRetainingAsyncContextFramesOnSelectedPaths: 1,
      knownTypes: {
        "object:AsyncContextFrame": 1,
        "object:AgentSession": 1,
        "closure:assertCurrent": 1,
        "closure:rejectClosedToolExecutionValidation": 1,
      },
    });
    const first = firstOwner === 1 ? "AsyncContextFrame" : "AgentSession";
    const second = firstOwner === 1 ? "AgentSession" : "AsyncContextFrame";
    expect(report.toolRootPathKnownOwners).toEqual([
      { owners: [first], tools: 2 },
      { owners: [], tools: 2 },
      { owners: [second], tools: 1 },
    ]);
  }
});

it("counts a wrapped tool retained at a sparse V8 array index", () => {
  const directory = tempDirs.make("run-tool-retention-");
  const file = "settled.heapsnapshot";
  const node = resolveTestNodeExecPath();
  const capture = `
    if (process.release.name !== "node" || process.versions.bun || !process.versions.v8) {
      throw new Error("Sparse V8 capture requires Node");
    }
    const list = [];
    list[2 ** 31] = { [Symbol("openclaw.beforeToolCallWrapped")]: {} };
    globalThis.syntheticSparseRoot = list;
    require("node:v8").writeHeapSnapshot(process.argv[1]);
  `;
  execFileSync(node, ["-e", capture, file], { cwd: directory, env: {} });
  const saved = JSON.parse(readFileSync(path.join(directory, file), "utf8"));
  const { edge_fields: fields, edge_types: types } = saved.snapshot.meta;
  const typeOffset = fields.indexOf("type");
  const nameOffset = fields.indexOf("name_or_index");
  const element = types[typeOffset].indexOf("element");
  expect(
    saved.edges.some(
      (value: number, offset: number) =>
        value === -(2 ** 31) &&
        offset % fields.length === nameOffset &&
        saved.edges[offset - nameOffset + typeOffset] === element,
    ),
  ).toBe(true);
  const output = execFileSync(
    node,
    ["scripts/perf/run-tool-retention-counts.mjs", path.join(directory, file)],
    { encoding: "utf8" },
  );
  expect(JSON.parse(output)).toMatchObject({
    wrappedToolObjects: 1,
    toolMetadataMarkerKeys: 1,
    strongReachableToolsExcludingEphemerons: 1,
  });
});

it("rejects missing or malformed run-tool snapshots without disclosing their contents", () => {
  const directory = tempDirs.make("run-tool-retention-");
  const file = path.join(directory, "settled.heapsnapshot");
  writeFileSync(file, '{"synthetic-only invalid snapshot": "nodes"');
  for (const args of [[], [file, file], [path.join(directory, "absent")], [file]]) {
    const result = spawnSync(
      process.execPath,
      ["scripts/perf/run-tool-retention-counts.mjs", ...args],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("FAILED (exit 1)");
    expect(result.stderr).not.toContain("synthetic-only");
  }
});

it("reads owner paths across dense node, edge and string column pages", () => {
  const directory = tempDirs.make("run-tool-retention-");
  const file = path.join(directory, "settled.heapsnapshot");
  const data = JSON.parse(snapshot([[1, "root", 0]]));
  const owner = 14000;
  const weakEdges = 22000;
  data.strings = Array(66000).fill("");
  const agent = data.strings.push("AgentSession") - 1;
  const marker = data.strings.push("openclaw.beforeToolCallWrapped") - 1;
  data.nodes = [0, 0, 1, 0, weakEdges + 1];
  for (let index = 1; index < owner; index++) {
    data.nodes.push(1, 0, index + 1, 0, 0);
  }
  data.nodes.push(0, agent, owner + 1, 64, 1, 0, 0, owner + 2, 32, 1);
  data.edges = [];
  for (let edge = 0; edge < weakEdges; edge++) {
    data.edges.push(1, 0, 0);
  }
  data.edges.push(0, 0, owner * 5, 0, 0, (owner + 1) * 5, 0, marker, 0);
  data.snapshot.node_count = owner + 2;
  data.snapshot.edge_count = weakEdges + 3;
  writeFileSync(file, JSON.stringify(data));
  const report = JSON.parse(
    execFileSync(process.execPath, ["scripts/perf/run-tool-retention-counts.mjs", file], {
      encoding: "utf8",
    }),
  );
  expect(report).toMatchObject({
    nodes: owner + 2,
    snapshotShallowMiB: 96 / 1048576,
    toolMetadataMarkerKeys: 1,
    strongReachableToolsExcludingEphemerons: 1,
    toolRootPathKnownOwners: [{ owners: ["AgentSession"], tools: 1 }],
  });
});

it("validates the whole saved JSON document across array batches and property order", () => {
  const directory = tempDirs.make("run-tool-retention-");
  const file = path.join(directory, "settled.heapsnapshot");
  const data = JSON.parse(snapshot([[1, "root", 32]]));
  // The island of escaped punctuation is inside a string at the batch boundary.
  const padding = 'synthetic-only ], {" \\ 🦞'.repeat(64000);
  const reordered = JSON.stringify({
    strings: [...data.strings, padding, "last"],
    metadata: [{ nested: ["unused", "format"] }],
    edges: data.edges,
    nodes: data.nodes,
    snapshot: data.snapshot,
  });
  const analyzeSnapshot = (contents: string | Buffer) => {
    writeFileSync(file, contents);
    return spawnSync(process.execPath, ["scripts/perf/run-tool-retention-counts.mjs", file], {
      encoding: "utf8",
    });
  };
  const valid = analyzeSnapshot(reordered);
  expect(valid.status).toBe(0);
  expect(JSON.parse(valid.stdout)).toMatchObject({
    nodes: 1,
    snapshotShallowMiB: 32 / 1048576,
    wrappedToolObjects: 0,
  });
  expect(valid.stdout).not.toContain("synthetic-only");
  const withoutTotals = analyzeSnapshot(
    JSON.stringify({ ...data, snapshot: { meta: data.snapshot.meta } }),
  );
  expect(withoutTotals.status).toBe(0);
  expect(JSON.parse(withoutTotals.stdout)).toEqual(JSON.parse(valid.stdout));
  const oneEdge = JSON.parse(
    snapshot([[1, "synthetic-only root", 32, properties({ 0: "openclaw.beforeToolCallWrapped" })]]),
  );
  const ignored = JSON.parse(snapshot([[1, "synthetic-only root", 32, refs(0)]]));
  for (const invalid of [
    reordered.slice(0, -1),
    reordered.replace(',"last"]', ",]"),
    reordered.replace('"unused","format"', '"unused" "format"'),
    JSON.stringify({ ...oneEdge, edges: [] }),
    JSON.stringify({ ...oneEdge, snapshot: { ...oneEdge.snapshot, edge_count: 0 }, edges: [] }),
    JSON.stringify({ ...oneEdge, nodes: oneEdge.nodes.slice(0, -1) }),
    JSON.stringify({ ...oneEdge, edges: oneEdge.edges.slice(0, -1) }),
    JSON.stringify({ ...oneEdge, edges: [0, oneEdge.edges[1], 1] }),
    JSON.stringify({ ...oneEdge, edges: [0, oneEdge.edges[1], null] }),
    JSON.stringify({ ...ignored, edges: [0, ignored.edges[1], null] }),
    JSON.stringify({ ...ignored, edges: [1, ignored.strings.length, 0] }),
    JSON.stringify({ ...ignored, nodes: [1, 1, 1, 32, 1], edges: [4, null, 0] }),
    JSON.stringify({ ...oneEdge, edges: [0, oneEdge.edges[1], oneEdge.nodes.length] }),
    JSON.stringify({ ...oneEdge, edges: [edgeTypes.length, oneEdge.edges[1], 0] }),
    JSON.stringify({ ...oneEdge, nodes: [nodeTypes.length, 1, 1, 32, 1] }),
    JSON.stringify({ ...oneEdge, nodes: [0, oneEdge.strings.length, 1, 32, 1] }),
    JSON.stringify({ ...oneEdge, nodes: [0, 1, 1, null, 1] }),
    JSON.stringify({ ...oneEdge, nodes: [0, 1, 1, "32", 1] }),
    JSON.stringify({ ...oneEdge, nodes: [0, 1, 1, 32, 0] }),
    JSON.stringify({ ...oneEdge, snapshot: { ...oneEdge.snapshot, node_count: 2 } }),
    JSON.stringify({ ...oneEdge, strings: undefined }),
    Buffer.concat([
      Buffer.from('{"invalid":"'),
      Buffer.from([0xff]),
      Buffer.from('",' + reordered.slice(1)),
    ]),
  ]) {
    const failed = analyzeSnapshot(invalid);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).not.toContain("synthetic-only");
  }
});

function retained(id: number, name: string, bytes: number, edge?: string) {
  return {
    id,
    label: `object: ${name}`,
    retained: bytes,
    ...(edge ? { incomingEdge: { type: "property", name: edge } } : {}),
  };
}

function retainedPath(
  depth: number,
  omittedAncestors: number,
  ...nodes: ReturnType<typeof retained>[]
) {
  return { depth, omittedAncestors, nodes };
}

function collection(id: number, label: string, shallow: number, bytes: number, keys?: number) {
  return {
    id,
    label,
    shallow,
    retained: bytes,
    ...(keys ? { sessionKeyReferences: keys, retainedBytesPerKeyReference: bytes / keys } : {}),
  };
}

function duplicates(stringLimit = 1024, excludedGroups = 0, excludedBytes = 0) {
  return {
    groups: 1,
    copies: 1,
    shallowBytes: 64,
    potentialSavingsBytes: 30,
    excludedTruncatedGroups: excludedGroups,
    excludedTruncatedShallowBytes: excludedBytes,
    stringLimit,
  };
}

it("compares retained class and dominator growth", () => {
  const result = run([fixture(false), fixture(true)]);

  expect(result.classes).toContainEqual({
    label: "object: Cache 🦞",
    before: 75,
    after: 150,
    delta: 75,
    countDelta: 1,
    shallowDelta: 5,
  });
  expect(result.dominators).toEqual(
    expect.arrayContaining([
      { id: 1, label: "object: root", before: 105, after: 220, delta: 115 },
      { id: 17, label: "object: Cache 🦞", before: 0, after: 25, delta: 25 },
    ]),
  );
});

it("compares standalone snapshots without treating reused or changed IDs as object identity", () => {
  const independent = (root: number, cache: number, payload: number, other: number) =>
    snapshot([
      [root, "root", 0, properties({ 1: "cache", 3: "other" })],
      [cache, "Cache", 10, [[0, 2, "payload"]]],
      [payload, "Payload", 40],
      [other, "Other", 20],
    ]);
  const before = independent(1, 3, 5, 7);
  const after = independent(101, 7, 3, 303);
  const args = ["--independent-ids", "--top", "2", "--node", "3", "--node", "303"];
  const result = run([before, after], args);

  expect(result.dominators).toBeUndefined();
  expect(result.classes).toEqual([]);
  expect(result.before.dominators).toEqual([retained(1, "root", 70), retained(3, "Cache", 50)]);
  expect(result.after.dominators).toEqual([retained(101, "root", 70), retained(7, "Cache", 50)]);
  expect(result.before.retainers.map((row: { id: number }) => row.id)).toEqual([1, 3]);
  expect(result.after.retainers.map((row: { id: number }) => row.id)).toEqual([101, 7, 3, 303]);
  const oldCache = result.before.retainers.find((row: { id: number }) => row.id === 3);
  expect(oldCache.rootPath).toEqual(
    retainedPath(1, 0, retained(1, "root", 70), retained(3, "Cache", 50, "cache")),
  );
  const newPayload = result.after.retainers.find((row: { id: number }) => row.id === 3);
  expect(newPayload.rootPath).toEqual(
    retainedPath(
      2,
      0,
      retained(101, "root", 70),
      retained(7, "Cache", 50, "cache"),
      retained(3, "Payload", 40, "payload"),
    ),
  );
  expect(newPayload.dominatorPath.nodes).toEqual([
    retained(101, "root", 70),
    retained(7, "Cache", 50),
    retained(3, "Payload", 40),
  ]);
});

it("reports collections, duplicate flat strings and session scaling without emitting snapshot payloads", () => {
  const message = 'private message with "quotes", \\ and 🦞';
  const sessionA = "agent:private-agent:private-session-a";
  const sessionB = "agent:private-agent:private-session-b";
  const sessionC = "agent:private-agent:private-session-c";
  const contents = snapshot([
    [1, "ApprovedOwnerSuffix", 0, [[0, 1, "approvedProperty"], ...refs(6, 8, 10, 12, 13, 14)]],
    [3, "Map", 40, [[3, 2, "table"]]],
    [5, "", 24, internals(3, 4, 5), "array"],
    [7, sessionA, 32, [], "string"],
    [9, "ApprovedOwner", 64],
    [11, sessionB, 40, [], "string"],
    [13, "Set", 40, [[3, 7, "table"]]],
    [15, "", 24, [[3, 3]], "array"],
    [17, "Array", 32, [[4, 9]]],
    [19, message, 30, [], "string"],
    [21, "Object", 24, properties({ 11: sessionC, 12: "private-property" })],
    [23, message, 34, [], "string"],
    [25, "PrivateClosure", 16, [], "closure"],
    [27, message, 16, [], "sliced string"],
    [29, message, 16, [], "concatenated string"],
  ]);
  const result = run([contents], [], ["ApprovedOwner", "approvedProperty"]);
  expect(result).toMatchObject({ nodes: 15, reachable: 15, retainedBytes: 432 });
  expect(result.duplicateStrings).toEqual(duplicates());
  expect(result.collections).toEqual(
    expect.arrayContaining([
      collection(3, "object: Map", 40, 168),
      collection(17, "object: Array", 32, 62),
    ]),
  );
  expect(result.sessionStructures).toEqual(
    expect.arrayContaining([
      collection(3, "object: Map", 40, 168, 2),
      collection(21, "object: Object", 24, 58, 1),
    ]),
  );
  const output = JSON.stringify(result);
  for (const secret of [
    "private message",
    sessionA,
    sessionB,
    sessionC,
    "private-property",
    "PrivateClosure",
    "ApprovedOwnerSuffix",
  ]) {
    expect(output).not.toContain(secret);
  }
  expect(result.classes).toContainEqual({
    label: "object: ApprovedOwner",
    count: 1,
    shallow: 64,
    retained: 64,
  });
  const map = result.retainers.find((row: { id: number }) => row.id === 3);
  expect(map.rootPath.nodes.at(-1).incomingEdge).toEqual({
    type: "property",
    name: "approvedProperty",
  });
  expect(JSON.stringify(run([contents]))).not.toContain("ApprovedOwner");
});

it.each([
  { stringLimit: 1024, args: [] },
  { stringLimit: 8, args: ["--string-limit", "8"] },
])(
  "excludes ambiguous duplicate prefixes at the snapshot string limit $stringLimit",
  ({ stringLimit, args }) => {
    const prefix = "z".repeat(stringLimit);
    const complete = "y".repeat(stringLimit - 1);
    const contents = snapshot([
      [1, "Object", 0, refs(1, 2, 3, 4)],
      [3, prefix, 1200, [], "string"],
      [5, prefix, 1300, [], "string"],
      [7, complete, 30, [], "string"],
      [9, complete, 34, [], "string"],
    ]);
    expect(run([contents], args).duplicateStrings).toEqual(duplicates(stringLimit, 1, 2500));
  },
);

it("rejects summary flags that could accidentally select the unsanitized comparison mode", () => {
  for (const args of [
    ["--summary", "before", "after"],
    ["--summary", "--independent-ids", "snapshot"],
    ["--labels", "source-labels.txt", "before", "after"],
  ]) {
    const result = spawnSync(process.execPath, ["scripts/heap-snapshot-diff.mjs", ...args], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage:");
  }
});

it("redacts duplicate-string retainer labels and inspected children", () => {
  const secret = "private repeated payload";
  const contents = snapshot([
    [1, "Object", 0, [...refs(1, 2, 3), [1, 7], [2, 7]]],
    [3, secret, 40, [], "string"],
    [5, "Array", 24, [[4, 5]]],
    [7, "system / Context", 24, [[0, 4, "store"]]],
    [9, "Object", 24, properties({ 5: "role", 6: "private-edge" })],
    [11, secret, 32, [], "string"],
    [13, secret, 40, [], "string"],
    [15, secret, 32, [], "string"],
    [17, "Object", 24, [[0, 7, "role"]]],
  ]);
  const result = run([contents], ["--node", "7"], ["store", "role"]);
  expect(result.duplicateStringRetainers).toMatchObject({
    groups: expect.arrayContaining([
      expect.objectContaining({
        ownerId: 7,
        retainer: "object: Object",
        edge: { type: "property", name: "role" },
      }),
      expect.objectContaining({
        ownerId: 7,
        edge: { type: "property", name: "(redacted)" },
      }),
    ]),
  });
  expect(result.inspectedNodes).toEqual([
    {
      ...retained(7, "system / Context", 88),
      children: [
        {
          edge: { type: "property", name: "store" },
          ...retained(9, "Object", 64),
          elementReferences: 0,
        },
      ],
    },
  ]);
  expect(result.retainers.some((row: { id: number }) => row.id === 9)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain("private-edge");
});

it("attributes compiled scripts without exposing unreviewed names or double-counting shared code", () => {
  const data = snapshot([
    [1, "root", 0, refs(1, 2, 3, 4, 5, 6, 20, 22, 23, 24, 25)],
    scriptNode(3, "/product/a.mjs?secret=one", 17, 18),
    scriptNode(5, "/product/a.mjs#secret-two", 17, 19),
    scriptNode(7, "/private/x.mjs?secret=three", 17, 21),
    [
      9,
      "privateFunction",
      1,
      [
        [3, 7, "shared"],
        [3, 11, "code"],
        [3, 10, "feedback_cell"],
      ],
      "closure",
    ],
    [
      11,
      "privateFunction",
      1,
      [
        [3, 8, "shared"],
        [3, 12, "code"],
        [3, 10, "feedback_cell"],
      ],
      "closure",
    ],
    [
      13,
      "privateFunction",
      1,
      [
        [3, 9, "shared"],
        [3, 11, "code"],
        [3, 13, "feedback_cell"],
      ],
      "closure",
    ],
    [
      15,
      "privateFunction",
      20,
      [
        [3, 1, "script"],
        [3, 14, "trusted_function_data"],
        [1, 16, "weak"],
      ],
      "code",
    ],
    [
      17,
      "privateFunction",
      20,
      [
        [3, 2, "script"],
        [3, 14, "trusted_function_data"],
      ],
      "code",
    ],
    [19, "privateFunction", 20, [[3, 3, "script"]], "code"],
    [21, "system / FeedbackCell", 8, [[3, 15, "value"]], "code"],
    [23, "(code)", 30, [], "code"],
    [25, "(InterpreterEntryTrampoline builtin code)", 40, [], "code"],
    [27, "system / FeedbackCell", 8, [], "code"],
    [
      29,
      "system / BytecodeArray",
      50,
      [
        [5, 26],
        [0, 20, "property"],
      ],
      "code",
    ],
    [31, "system / FeedbackVector", 12, [], "code"],
    [33, "weak-only-code", 9000, [], "code"],
    [35, "secret source contents", 100, [], "string"],
    [37, "/product/a.mjs?secret=one", 30, [], "string"],
    [39, "/product/a.mjs#secret-two", 30, [], "string"],
    [41, "unassociated-code", 16, [], "code"],
    [43, "/private/x.mjs?secret=three", 30, [], "string"],
    scriptNode(45, "/private/x.mjs#another", 17, 21),
    scriptNode(47, "", 17, 21),
    scriptNode(49, "", 17, 21),
    scriptNode(51, "/product/a.mjs.evil", 17, 21),
    [53, "system / TrustedByteArray", 6, [[3, 27, "payload"]], "code"],
    [55, "secret payload", 70, [], "string"],
  ]);
  const report = run([data], ["--code-by-script", "--top", "1"], [], ["/product/a.mjs"]);
  const result = report.codeByScript;
  expect(result.scriptCount).toBe(7);
  expect(result.identityCount).toBe(5);
  expect(result.topScripts).toHaveLength(1);
  expect(result.duplicateScripts).toHaveLength(2);
  expect(result.topScripts[0]).toEqual({
    name: "/product/a.mjs",
    identityHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
    instanceCount: 2,
    codeObjects: 8,
    shallowBytes: 136,
    retainedBytes: 266,
  });
  expect(result.duplicateScripts[1]).toMatchObject({
    name: "(redacted)",
    identityHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
    instanceCount: 2,
  });
  expect(result.total).toEqual({ codeObjects: 18, shallowBytes: 300, retainedBytes: 430 });
  const text = JSON.stringify(report);
  for (const forbidden of [
    "secret",
    "/private",
    ".evil",
    "privateFunction",
    "secret source contents",
    "weak-only",
  ]) {
    expect(text).not.toContain(forbidden);
  }
  const all = run([data], ["--code-by-script"], [], ["/product/a.mjs"]).codeByScript;
  expect(
    all.topScripts.filter((row: { identityHash: string | null }) => row.identityHash === null),
  ).toHaveLength(2);
  expect(all.duplicateScripts[0].identityHash).not.toBe(all.duplicateScripts[1].identityHash);
  const truncated = run([data], ["--code-by-script", "--string-limit", "8"]).codeByScript;
  expect(truncated.duplicateScripts).toEqual([]);
  expect(truncated.topScripts).toHaveLength(7);
  expect(
    truncated.topScripts.every((row: { identityHash: string | null }) => row.identityHash === null),
  ).toBe(true);
});

it("matches decorated V8 Script labels and keeps unnamed scripts separate", () => {
  const data = snapshot([
    [1, "root", 0, refs(1, 2, 3, 4)],
    scriptNode(3, "system / Script / /product/b.mjs?one", 5, 6),
    scriptNode(5, "system / Script / /product/b.mjs#two", 5, 6),
    scriptNode(7, "system / Script", 5, 6),
    scriptNode(9, "system / Script", 5, 6),
    [11, "secret source contents", 20, [], "string"],
    [13, "script name", 10, [], "string"],
  ]);
  const result = run([data], ["--code-by-script"], [], ["/product/b.mjs"]).codeByScript;
  expect(result.scriptCount).toBe(4);
  expect(result.duplicateScripts).toEqual([
    expect.objectContaining({ name: "/product/b.mjs", instanceCount: 2 }),
  ]);
  expect(
    result.topScripts.filter((row: { identityHash: string | null }) => row.identityHash === null),
  ).toHaveLength(2);
});

it("unions flat and shared rope source strings without counting other script data", () => {
  const data = snapshot([
    [1, "root", 0, refs(1, 2, 3, 4, 11, 12)],
    scriptNode(3, "/product/a.mjs?private", 5, 10, [[3, 11, "unrelated"]]),
    scriptNode(5, "/product/a.mjs#private", 6, 10, [[3, 11, "unrelated"]]),
    scriptNode(7, "/private/b.mjs", 7, 10, [[3, 11, "unrelated"]]),
    scriptNode(9, "/product/flat.mjs", 13, 10, [[3, 11, "unrelated"]]),
    [
      11,
      "rope",
      32,
      [
        [3, 6, "first"],
        [3, 8, "second"],
        [1, 12, "weak"],
      ],
      "concatenated string",
    ],
    [13, "slice", 24, [[3, 9, "parent"]], "sliced string"],
    [15, "other slice", 24, [[3, 9, "parent"]], "sliced string"],
    [17, "secret flat contents", 40, [], "string"],
    [19, "secret backing contents", 100, [], "string"],
    [21, "private script name", 500, [], "string"],
    [23, "unrelated string", 1000, [], "string"],
    [25, "weak string", 2000, [], "string"],
    [27, "secret independent flat contents", 60, [], "string"],
  ]);
  const report = run(
    [data],
    ["--code-by-script", "--top", "2"],
    [],
    ["/product/a.mjs", "/product/flat.mjs"],
  );
  expect(report.codeByScript.sourceStrings).toEqual({
    stringNodes: 6,
    shallowBytes: 280,
    topScripts: [
      {
        name: "/product/a.mjs",
        identityHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        instanceCount: 2,
        stringNodes: 4,
        shallowBytes: 196,
      },
      {
        name: "(redacted)",
        identityHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        instanceCount: 1,
        stringNodes: 2,
        shallowBytes: 124,
      },
    ],
  });
  expect(report.codeByScript.sourceStrings.topScripts[0].identityHash).toBe(
    report.codeByScript.duplicateScripts[0].identityHash,
  );
  for (const forbidden of ["private", "secret", "unrelated string", "weak string"]) {
    expect(JSON.stringify(report)).not.toContain(forbidden);
  }
});
