import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import type { SessionEntry } from "../../src/agents/sessions/session-manager-types.js";
import type {
  PreparedSessionTranscriptReload,
  SessionManagerBoundedContext,
} from "../../src/agents/sessions/session-manager-view-types.js";
import type { SessionTranscriptBoundedActiveContext } from "../../src/config/sessions/session-accessor.sqlite-contract.js";
import type { SessionActorHotState } from "../../src/config/sessions/session-actor-state.types.js";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    entries: { type: "string", default: "5000" },
    samples: { type: "string", default: "5" },
    baseline: { type: "string" },
    counts: { type: "boolean" },
    "cache-ttl": { type: "boolean" },
  },
});
assert(values.root, "--root must name an existing scratch directory");
const count = Number(values.entries);
const samples = Number(values.samples);
const replacements = [
  "agents/sessions/session-manager-core",
  "agents/sessions/session-manager-append",
  "config/sessions/session-actor-transcript-replica",
  ...(values["cache-ttl"] ? ["config/sessions/session-cache-ttl-prefix"] : []),
].map((name) =>
  registerPerfOwnerReplacement(
    new URL(`../../src/${name}.ts`, import.meta.url).href,
    values.baseline && path.join(values.baseline, `${path.basename(name)}.ts`),
  ),
);
const { SessionManagerAppend } =
  await import("../../src/agents/sessions/session-manager-append.js");
const { consumeSessionManagerReload } =
  await import("../../src/agents/sessions/session-manager-reload.js");
const { createSessionActorCommittedOutcome } =
  await import("../../src/config/sessions/session-actor-receipt.js");
const { createSessionActorReplica } =
  await import("../../src/config/sessions/session-actor-replica.js");
const { scopedWriteToken } =
  await import("../../src/config/sessions/session-actor-replica-receipts.js");
const { SessionEntryNavigation } =
  await import("../../src/config/sessions/session-entry-navigation.js");
const { freezeTranscriptSnapshot } =
  await import("../../src/config/sessions/transcript-snapshot.js");
const { readDatabasePathIdentitySync } = await import("../../src/infra/sqlite-worker-identity.js");
const { openOpenClawAgentDatabase, closeOpenClawAgentDatabaseByPathAsync } =
  await import("../../src/state/openclaw-agent-db.js");
assert(!values.baseline || replacements.every((loaded) => loaded()));
assert(Number.isInteger(count) && count > 1 && Number.isInteger(samples) && samples > 0);
const timestamp = "2026-12-17T00:00:00.000Z";
const directory = mkdtempSync(path.join(path.resolve(values.root), "manager-nav-"));
const target = {
  agentId: "main",
  sessionKey: "agent:main:synthetic",
  sessionId: "synthetic",
  storePath: path.join(directory, "openclaw-agent.sqlite"),
};
const database = openOpenClawAgentDatabase({ path: target.storePath, agentId: target.agentId });
const identity = readDatabasePathIdentitySync(database.path);
const actorTarget = {
  sessionKey: target.sessionKey,
  database: {
    kind: "file" as const,
    nativeLocation: database.path,
    physicalIdentity: identity.key.slice(5),
    birthtime: identity.birthtime,
  },
};
const dependencySessionIds = [target.sessionId];
const token = scopedWriteToken(actorTarget, dependencySessionIds);
assert(token);
const writeToken = token;
const replica = createSessionActorReplica({
  target: actorTarget,
  currentGeneration: () => "fixture-admission",
  lifetime: { assertCurrent() {}, assertReadable() {} },
});
const limits = { maxBytes: 1024 * 1024 * 1024, maxEvents: count + 3 };
const events: SessionTranscriptBoundedActiveContext["events"] = [
  { type: "session", id: target.sessionId, version: 4, timestamp, cwd: "/synthetic" },
];
const parents = new Map<string, string | null>();
const cacheTtlPrefix = {
  anchorIds: ["entry-2"],
  entries: [
    {
      type: "custom",
      customType: "openclaw.cache-ttl",
      id: "entry-1",
      parentId: null,
      timestamp,
      data: { prunedToolResults: [], frozenToolResults: [], ambiguousToolResultBaseKeys: [] },
    },
  ],
};
function message(index: number): SessionEntry {
  return {
    type: "message",
    id: `entry-${index}`,
    parentId: index === 1 ? null : `entry-${index - 1}`,
    timestamp,
    message: { role: "user", content: `Synthetic message ${index}`, timestamp: index },
  };
}
function createSnapshot(
  length: number,
): SessionManagerBoundedContext & SessionTranscriptBoundedActiveContext {
  const omitted = values["cache-ttl"] ? 1 : 0;
  while (events.length + omitted <= length) {
    const entry = message(events.length + omitted);
    events.push(entry);
    parents.set(entry.id, entry.parentId);
  }
  return freezeTranscriptSnapshot({
    events: structuredClone(events),
    parents: new Map(parents),
    opaqueParents: new Map(omitted ? [["entry-1", null]] : []),
    firstKeptRanges: new Map(),
    activeLeafEntryId: `entry-${length}`,
    version: { generation: "synthetic-generation", rawSeq: length, updatedAt: length },
    totalEvents: length,
    persistedSuffixStartSeq: 1 + omitted,
    boundaryCount: 0,
    serializedBytes: 0,
    truncated: Boolean(omitted),
    ...(omitted
      ? { cacheTtlProjectionPrefixes: [cacheTtlPrefix] }
      : { completeActivePath: true as const }),
    transcriptMutationAt: length,
    limits,
  });
}
const before = createSnapshot(count);
const foreign = createSnapshot(count + 1);
const committed = createSnapshot(count + 2);
const sameVersion = freezeTranscriptSnapshot(
  structuredClone({
    ...before,
    parents: new Map(before.parents),
    opaqueParents: new Map(before.opaqueParents),
    firstKeptRanges: new Map(before.firstKeptRanges),
  }),
);

function actorState(snapshot: typeof before): SessionActorHotState {
  return {
    target: actorTarget,
    version: { epoch: "fixture", sequence: snapshot.version.rawSeq! },
    writeToken,
    dependencySessionIds,
    entry: { sessionId: target.sessionId, updatedAt: 1 },
    hasBoard: false,
    pendingInputs: [],
    participants: [],
    members: [],
    completionKeys: [],
    transcript: {
      watermark: { generation: snapshot.version.generation, maxSeq: snapshot.version.rawSeq },
      version: snapshot.version,
      anchorsState: "resident",
      anchors: [],
      idempotency: [],
      modelContext: { kind: "resident", entries: [] },
    },
  };
}

function settleAppend(prior: typeof before, next: typeof before) {
  const rawSeq = next.version.rawSeq!;
  const event = message(rawSeq);
  const outcome = createSessionActorCommittedOutcome({
    phase: "appendTranscriptEvent",
    command: { commandId: event.id, phaseId: "fixture" },
    before: actorState(prior),
    after: actorState(next),
    payloads: new Map([[rawSeq, { event, serializedBytes: 128 }]]),
    applied: {
      value: {
        kind: "metadata",
        value: {
          snapshot: {
            ok: true,
            value: {
              result: { appended: true, effectiveParentId: event.parentId },
              before: prior.version,
              after: next.version,
            },
          },
          projectionNeedsReconcile: false,
        },
      },
      reducers: [],
    },
  });
  assert(replica.beginCommand().settle(outcome));
}

let residentEntryLookups = 0;

class Manager extends SessionManagerAppend {
  constructor(snapshot: typeof before) {
    super("/synthetic", target, snapshot.events, snapshot);
    if (values.counts) {
      const get = this.byId.get.bind(this.byId);
      Object.defineProperty(this.byId, "get", {
        value(key: string) {
          if (key.startsWith("entry-")) {
            residentEntryLookups++;
          }
          return get(key);
        },
      });
    }
  }

  reload(snapshot: typeof before): void {
    this.adoptPreparedTranscriptReload({ kind: "bounded", snapshot });
  }

  adopt(snapshot: typeof before, reload: boolean) {
    const entry = message(snapshot.version.rawSeq!);
    if (reload) {
      entry.parentId = before.activeLeafEntryId;
    }
    return this.adoptWorkerCommittedEntry(entry, {
      result: {
        appended: true,
        effectiveParentId: `entry-${snapshot.version.rawSeq! - 1}`,
        reloadAfterAppend: reload,
      },
      committedVersion: snapshot.version,
      ...(reload ? { reload: { kind: "bounded", snapshot } } : {}),
    });
  }

  publish(snapshot: typeof before): void {
    const prepared: PreparedSessionTranscriptReload = { kind: "bounded", snapshot };
    this.adoptPreparedTranscriptReload(prepared);
    consumeSessionManagerReload(
      prepared,
      (_prepared, assertView) => assertView(),
      () => this.captureTranscriptView(),
      () => {},
    );
  }
}

const operations = [
  ["cold", () => () => new Manager(before)],
  [
    "reload",
    () => {
      const manager = new Manager(before);
      settleAppend(before, foreign);
      return () => manager.reload(foreign);
    },
  ],
  [
    "worker-contended",
    () => {
      const manager = new Manager(before);
      settleAppend(before, foreign);
      settleAppend(foreign, committed);
      return () => manager.adopt(committed, true);
    },
  ],
  [
    "worker-direct",
    () => {
      const manager = new Manager(before);
      return () => manager.adopt(foreign, false);
    },
  ],
  [
    "publish",
    () => {
      const manager = new Manager(before);
      return () => manager.publish(sameVersion);
    },
  ],
] as const;

async function countWork(operation: () => unknown) {
  const counts = { indexed: 0, resolvedParents: 0, maps: 0, sets: 0 };
  residentEntryLookups = 0;
  const globals = { Map, Set };
  const navigation = SessionEntryNavigation.prototype;
  const index = Reflect.get(navigation, "appendCanonicalNavigationEntry");
  const resolve = Reflect.get(navigation, "resolveCanonicalParentId");
  Reflect.set(
    navigation,
    "appendCanonicalNavigationEntry",
    function (this: unknown, ...args: unknown[]) {
      counts.indexed++;
      return Reflect.apply(index, this, args);
    },
  );
  Reflect.set(navigation, "resolveCanonicalParentId", function (this: unknown, ...args: unknown[]) {
    counts.resolvedParents++;
    return Reflect.apply(resolve, this, args);
  });
  globalThis.Map = new Proxy(Map, {
    construct(constructor, args, newTarget) {
      counts.maps++;
      return Reflect.construct(constructor, args, newTarget);
    },
  });
  globalThis.Set = new Proxy(Set, {
    construct(constructor, args, newTarget) {
      counts.sets++;
      return Reflect.construct(constructor, args, newTarget);
    },
  });
  try {
    await Promise.resolve(operation());
    return { ...counts, entryLookups: residentEntryLookups };
  } finally {
    Object.assign(globalThis, globals);
    Reflect.set(navigation, "appendCanonicalNavigationEntry", index);
    Reflect.set(navigation, "resolveCanonicalParentId", resolve);
  }
}

try {
  const results = [];
  for (const [name, prepare] of operations) {
    if (values["cache-ttl"] && name !== "reload") {
      continue;
    }
    if (values.counts) {
      results.push({ name, work: await countWork(prepare()) });
      continue;
    }
    const runs = [];
    for (let index = -1; index < samples; index++) {
      const operation = prepare();
      globalThis.gc?.();
      const allocation = getHeapStatistics().total_allocated_bytes;
      assert(Number.isFinite(allocation));
      const started = performance.now();
      await Promise.resolve(operation());
      const ms = performance.now() - started;
      const bytes = getHeapStatistics().total_allocated_bytes - allocation;
      if (index >= 0) {
        runs.push({ ms, bytes });
      }
    }
    results.push({ name, runs });
  }
  console.log(JSON.stringify({ count, node: process.version, load: loadavg(), results }));
} finally {
  replica.close();
  await closeOpenClawAgentDatabaseByPathAsync(database.path);
  rmSync(directory, { recursive: true, force: true });
}
