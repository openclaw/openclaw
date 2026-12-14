import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type {
  GatewayBroadcastToConnIdsFn,
  PrepareSessionEventProjection,
} from "../../src/gateway/server-broadcast-types.js";
import type { GatewayClient } from "../../src/gateway/server-methods/types.js";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    arm: { type: "string" },
    shape: { type: "string", default: "tree" },
    churn: { type: "string", default: "steady" },
    owner: { type: "string", default: "src/gateway/server-chat-lifecycle-publication.ts" },
    "base-owner": { type: "string" },
    pairs: { type: "string", default: "5" },
    events: { type: "string", default: "3000" },
    sessions: { type: "string", default: "1600" },
    clients: { type: "string", default: "10" },
    identities: { type: "string" },
    "base-traversals": { type: "string", default: "2" },
    "active-run": { type: "boolean", default: false },
    "private-sibling": { type: "boolean", default: false },
    allocations: { type: "boolean", default: false },
    profiles: { type: "boolean", default: false },
    "state-root": { type: "string", default: ".local/session-event-ancestors-measure" },
  },
});
assert(values.arm || values["base-owner"], "Use --arm or --base-owner");
assert(["tree", "wide"].includes(values.shape));
assert(["steady", "state"].includes(values.churn));
assert(values.churn === "steady" || values.shape === "wide");
const wide = values.shape === "wide";
const integer = (
  name: "events" | "pairs" | "sessions" | "clients" | "identities" | "base-traversals",
  fallback: number,
) => parseStrictIntegerOption({ raw: values[name], label: name, min: 1, fallback });
const events = integer("events", 3000);
const pairs = integer("pairs", 5);
const sessions = integer("sessions", 1600);
const clientCount = integer("clients", 10);
const identities = integer("identities", wide ? clientCount : 2);
const privateSibling = values["private-sibling"];
assert(
  !privateSibling || (wide && sessions >= 3 && identities >= 2 && clientCount >= 2),
  "--private-sibling requires wide, three sessions and two distinct viewers",
);
const baseTraversals = integer("base-traversals", 2);
assert(
  wide ? sessions >= 2 : sessions >= 4 && sessions % 4 === 0,
  "Invalid session count for shape",
);
const stateRoot = path.resolve(values["state-root"]);
mkdirSync(stateRoot, { recursive: true });
const previousTmp = process.env.TMPDIR;
process.env.TMPDIR = stateRoot;
const owner = path.resolve(values.owner);
const baseOwner = path.resolve(values["base-owner"] ?? values.owner);
type Owner = typeof import("../../src/gateway/server-chat-lifecycle-publication.js");
const candidate: Owner = await import(pathToFileURL(owner).href);
const base: Owner = await import(pathToFileURL(baseOwner).href);
const variants = values.arm
  ? [{ name: values.arm, create: candidate.createSessionLifecyclePublisher, source: owner }]
  : [
      { name: "base", create: base.createSessionLifecyclePublisher, source: baseOwner },
      { name: "candidate", create: candidate.createSessionLifecyclePublisher, source: owner },
    ];
const [
  { withOpenClawTestState },
  { writeSessionEntry },
  { runOpenClawAgentWriteTransaction },
  { createSessionRowProjection },
  { drainSessionEventPublications },
  { createSessionEventSubscriberRegistry },
  { ConnectionSessionRows },
  { createVisibleActiveSessionRunProjector },
  { registerAgentRunContext, clearAgentRunContext },
  { setRuntimeConfigSnapshot },
] = await Promise.all([
  import("../../src/test-utils/openclaw-test-state.js"),
  import("../../src/config/sessions/session-accessor.sqlite-entry-store.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/gateway/session-row-projection.js"),
  import("../../src/gateway/session-event-prepared-row.js"),
  import("../../src/gateway/server-chat-state.js"),
  import("../../src/gateway/session-ancestor-references.js"),
  import("../../src/gateway/server-methods/session-active-runs.js"),
  import("../../src/infra/agent-run-registry.js"),
  import("../../src/config/runtime-snapshot.js"),
]);
const anchor = Date.UTC(2026, 9, 26);
const previousNow = Date.now;
Date.now = () => anchor;
const sampledBytes = (node: HeapProfiler.SamplingHeapProfileNode): number =>
  node.selfSize + node.children.reduce((sum, child) => sum + sampledBytes(child), 0);
try {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: { enabled: false },
      gateway: {
        roles: {
          default: "viewer",
          definitions: {
            viewer: {
              sessions: { others: "view" },
              agents: "*",
              scopes: ["operator.read", "operator.write"],
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const key = (index: number) =>
      wide
        ? index === 0
          ? "agent:main:parent"
          : `agent:main:subagent:measure-${index}`
        : `agent:main:ancestor-measure-${index}`;
    runOpenClawAgentWriteTransaction(
      (database) => {
        for (let index = 0; index < sessions; index++) {
          writeSessionEntry(database, key(index), {
            sessionId: `ancestor-measure-${index}`,
            updatedAt: anchor - index,
            status: "done",
            ...(privateSibling && index === sessions - 1
              ? {
                  visibility: "draft" as const,
                  createdActor: {
                    type: "human" as const,
                    source: "profile" as const,
                    id: "synthetic-profile-0",
                  },
                }
              : { visibility: "shared" as const }),
            label: `Synthetic ancestor row ${index}`,
            ...(wide
              ? index
                ? { spawnedBy: key(0), parentSessionKey: key(0) }
                : {}
              : index % 4
                ? { spawnedBy: key(index - 1) }
                : {}),
          });
        }
      },
      { agentId: "main" },
    );
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const inspector = new Session();
    const peers = Array.from({ length: clientCount }, (_, index) => {
      const profileId = `synthetic-profile-${index % identities}`;
      return {
        client: {
          connId: `synthetic-connection-${index}`,
          authenticatedUserId: profileId,
          authenticatedUserProfile: {
            profileId,
            displayName: null,
            hasAvatar: false,
            updatedAt: 1,
          },
          preparedSessionProfile: {
            profileId,
            aliases: new Set([profileId]),
            role: "viewer",
            githubLogin: null,
          },
          connect: {
            minProtocol: 3,
            maxProtocol: 3,
            client: { id: "openclaw-control-ui", version: "bench", platform: "bench", mode: "ui" },
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            caps: [],
          },
        } satisfies GatewayClient,
        rows: new ConnectionSessionRows(),
        revisions: new Map<string, string>(),
      };
    });
    try {
      let parentActive = false;
      const setParentActive = (active: boolean) => {
        if (active) {
          registerAgentRunContext("ancestor-run", {
            sessionKey: key(0),
            sessionId: "ancestor-measure-0",
            agentId: "main",
            projectSessionActive: true,
          });
        } else {
          clearAgentRunContext("ancestor-run");
        }
        parentActive = active;
        for (const peer of peers) {
          peer.revisions.delete(key(0));
        }
      };
      if (values["active-run"]) {
        setParentActive(true);
      }
      await projection.ensureMaterialized();
      const leaves = wide
        ? Array.from({ length: sessions - 1 - Number(privateSibling) }, (_, index) =>
            key(index + 1),
          )
        : Array.from({ length: sessions / 4 }, (_, index) => key(index * 4 + 3));
      const subscribers = createSessionEventSubscriberRegistry();
      const references = new Map<GatewayClient, InstanceType<typeof ConnectionSessionRows>>(
        peers.map((peer) => [peer.client, peer.rows]),
      );
      for (const peer of peers) {
        subscribers.subscribe(peer.client.connId);
      }
      const context: Parameters<PrepareSessionEventProjection>[3] = {
        isCurrentProjection: (current) => current === projection,
        resolveAgentScope: () => ["main", "main", undefined],
        forgetAncestors: () => {},
        references: (client) => references.get(client)!,
        createRunProjector: createVisibleActiveSessionRunProjector,
      };
      let membershipReads = 0;
      let consumeMs: number[] = [];
      const readMembership = projection.readMembership.bind(projection);
      projection.readMembership = (...args) => {
        membershipReads++;
        return readMembership(...args);
      };
      const withPrepared = projection.withPreparedExactRows.bind(projection);
      projection.withPreparedExactRows = (queries, consume, options) =>
        withPrepared(
          queries,
          (read) => {
            const started = performance.now();
            try {
              return consume(read);
            } finally {
              consumeMs.push(performance.now() - started);
            }
          },
          options,
        );
      let ancestorTraversals = 0;
      let frames = 0;
      let fragmentSerializations = 0;
      let verifiedReferences = 0;
      let digest: ReturnType<typeof createHash> | undefined;
      let leafIndex = 0;
      const failures: unknown[] = [];
      const verify = (peer: (typeof peers)[number], payload: unknown) => {
        assert(isRecord(payload) && isRecord(payload.session));
        assert.equal(payload.sessionKey, key(leafIndex));
        assert.equal(payload.session.key, key(leafIndex));
        const rows = payload.ancestorSessions;
        const refs = payload.ancestorSessionRefs ?? [];
        assert(Array.isArray(rows) && Array.isArray(refs));
        const expected = wide ? [0] : [leafIndex - 1, leafIndex - 2, leafIndex - 3];
        assert.equal(rows.length + refs.length, expected.length, "Incomplete ancestor lineage");
        const remaining = new Map(expected.map((index) => [key(index), index]));
        for (const group of [rows, refs]) {
          let previous = leafIndex;
          for (const ancestor of group) {
            assert(isRecord(ancestor) && typeof ancestor.key === "string");
            const index = remaining.get(ancestor.key);
            assert(index !== undefined, "Unexpected or duplicate ancestor");
            remaining.delete(ancestor.key);
            assert(index < previous, "Ancestor order changed");
            previous = index;
            assert.equal(ancestor.sessionId, `ancestor-measure-${index}`);
            assert.equal(ancestor.agentId, "main");
            if (group === refs) {
              assert(typeof ancestor.revision === "string");
              assert.equal(
                ancestor.revision,
                peer.revisions.get(ancestor.key),
                "Unknown ancestor reference",
              );
              verifiedReferences++;
              ancestor.revision = "revision";
              continue;
            }
            assert.equal(ancestor.hasActiveRun, parentActive && index === 0);
            const children = wide ? leaves : [key(index + 1)];
            const visible =
              privateSibling && peer.client.authenticatedUserId === "synthetic-profile-0"
                ? [...children, key(sessions - 1)]
                : children;
            assert(Array.isArray(ancestor.childSessions));
            assert.equal(ancestor.childSessions.length, visible.length);
            assert.deepEqual(new Set(ancestor.childSessions), new Set(visible));
            assert(typeof ancestor.ancestorRevision === "string" && ancestor.ancestorRevision);
            peer.revisions.set(ancestor.key, ancestor.ancestorRevision);
            ancestor.ancestorRevision = "revision";
          }
        }
        digest?.update(
          JSON.stringify([peer.client.connId, peer.client.authenticatedUserId, payload]),
        );
      };
      const ancestorRows = projection.ancestorRows;
      projection.ancestorRows = (...args) => {
        ancestorTraversals++;
        return ancestorRows(...args);
      };
      const deliver: GatewayBroadcastToConnIdsFn = (event, sourcePayload, connIds, options) => {
        const project = options?.prepareSessionProjection?.(
          event,
          sourcePayload,
          { sessionKeys: [], agentId: "main", singleRecipient: connIds.size === 1 },
          context,
        );
        assert(project, "Lifecycle publication must retain its prepared projector");
        if (digest) {
          assert.equal(connIds.size, peers.length, "Missing or unexpected recipient");
        }
        const fragments = new Map<() => readonly Buffer[], readonly Buffer[]>();
        for (const peer of peers) {
          assert(connIds.has(peer.client.connId), "Missing recipient");
          const projected = project(peer.client);
          assert(projected, "Shared synthetic row must reach each recipient");
          const serialize = projected.serializePayload;
          if (serialize) {
            let bytes = fragments.get(serialize);
            if (!bytes) {
              bytes = serialize();
              fragments.set(serialize, bytes);
              fragmentSerializations++;
            }
            if (digest) {
              const frame: unknown = JSON.parse(
                `{"type":"event","event":${JSON.stringify(event)}${Buffer.concat(bytes).toString()}}`,
              );
              assert(isRecord(frame));
              verify(peer, frame.payload);
            }
          } else {
            const bytes = JSON.stringify(projected.payload);
            if (digest) {
              verify(peer, JSON.parse(bytes));
            }
          }
          projected.delivered?.(peer.client);
          frames++;
        }
      };
      const broadcast: GatewayBroadcastToConnIdsFn = (...args) => {
        try {
          deliver(...args);
        } catch (error) {
          failures.push(error);
        }
      };
      const publishers = variants.map((variant) =>
        variant.create({
          broadcastToConnIds: broadcast,
          sessionEventSubscribers: subscribers,
          getSessionRowProjection: () => projection,
          loadGatewaySessionLifecycleSnapshotForEvent(sessionKey, options) {
            const read = options?.sessionRows ?? projection;
            const row = read.describe({ key: sessionKey, agentId: "main" });
            return {
              row: row ? read.present(row) : null,
              lifecycleRunId: row?.entry.lifecycleRunId,
              storePath: row?.storeTarget.storePath,
            };
          },
          persistGatewaySessionLifecycleEventForEvent: async () => {},
        }),
      );
      const run = async (variantIndex: number, count: number) => {
        for (let index = 0; index < count; index++) {
          const position = Math.floor(index / 2) % leaves.length;
          leafIndex = wide ? position + 1 : position * 4 + 3;
          const sessionKey = leaves[position]!;
          const before = frames;
          if (digest && wide && values["active-run"] && index < 2) {
            setParentActive(index === 1);
          }
          if (values.churn === "state") {
            runOpenClawAgentWriteTransaction(
              (database) => {
                writeSessionEntry(database, sessionKey, {
                  sessionId: `ancestor-measure-${leafIndex}`,
                  updatedAt: anchor + index + 1,
                  status: index % 2 ? "failed" : "done",
                  visibility: "shared",
                  label: `Synthetic ancestor row ${leafIndex}`,
                  spawnedBy: key(0),
                  parentSessionKey: key(0),
                });
              },
              { agentId: "main" },
            );
          }
          publishers[variantIndex]!.publish({
            phase: "model",
            sessionKey,
            agentId: "main",
            clientRunId: "synthetic-run",
            runContext: undefined,
            event: {
              runId: "synthetic-run",
              seq: index,
              stream: "lifecycle",
              ts: anchor,
              data: {},
              sessionKey,
            },
          });
          await drainSessionEventPublications(projection);
          if (failures.length) {
            throw failures[0];
          }
          if (digest) {
            assert.equal(frames - before, clientCount, "Expected one frame per recipient");
          }
        }
      };
      const clearHistories = () => {
        for (const peer of peers) {
          peer.rows.clear();
          peer.revisions.clear();
        }
      };
      for (const index of variants.keys()) {
        await run(index, leaves.length);
      }
      const digests: string[] = [];
      for (const index of variants.keys()) {
        clearHistories();
        frames = 0;
        verifiedReferences = 0;
        fragmentSerializations = 0;
        digest = createHash("sha256");
        await run(index, leaves.length * 2);
        assert.equal(frames, leaves.length * 2 * clientCount);
        digests.push(digest.digest("hex"));
        digest = undefined;
      }
      const verifiedFrames = frames;
      const verifiedFragmentSerializations = fragmentSerializations;
      if (variants.length > 1) {
        assert.equal(digests[0], digests[1], "Normalized recipient payload bytes must match");
      }
      if (values.allocations) {
        inspector.connect();
      }
      const results = [];
      for (let pair = 0; pair < pairs; pair++) {
        for (const index of values.arm ? [0] : pair % 2 ? [1, 0] : [0, 1]) {
          clearHistories();
          globalThis.gc?.();
          ancestorTraversals = 0;
          frames = 0;
          fragmentSerializations = 0;
          membershipReads = 0;
          consumeMs = [];
          if (values.allocations) {
            await inspector.post("HeapProfiler.startSampling", {
              samplingInterval: 4096,
              includeObjectsCollectedByMajorGC: true,
              includeObjectsCollectedByMinorGC: true,
            });
          }
          const hostLoadBefore = loadavg();
          const memoryBefore = process.memoryUsage();
          const cpu = process.threadCpuUsage();
          const started = performance.now();
          await run(index, events);
          const elapsedMs = performance.now() - started;
          const used = process.threadCpuUsage(cpu);
          const memoryAfter = process.memoryUsage();
          assert.equal(frames, events * clientCount);
          assert.equal(
            ancestorTraversals,
            events * (!values.arm && variants[index]!.name === "base" ? baseTraversals : 1),
          );
          let allocatedBytes: number | undefined;
          if (values.allocations) {
            const { profile } = await inspector.post("HeapProfiler.stopSampling");
            allocatedBytes = sampledBytes(profile.head);
            if (values.profiles) {
              writeFileSync(
                path.join(stateRoot, `${variants[index]!.name}-${pair}.heapprofile`),
                JSON.stringify(profile),
              );
            }
          }
          const result = {
            membershipReadsPerEvent: membershipReads / events,
            consumeMeanMs: consumeMs.reduce((sum, value) => sum + value, 0) / consumeMs.length,
            consumeP99Ms: consumeMs.toSorted((a, b) => a - b)[Math.floor(consumeMs.length * 0.99)],
            consumeMaxMs: Math.max(...consumeMs),
            consumeStallsOver100Ms: consumeMs.filter((ms) => ms > 100).length,
            consumeSamples: consumeMs.length,
            pair,
            arm: variants[index]!.name,
            events,
            frames,
            fragmentSerializations,
            ancestorTraversals,
            elapsedMs,
            threadCpuMs: (used.user + used.system) / 1000,
            cpuUsPerOperation: (used.user + used.system) / events,
            allocatedBytes,
            allocatedBytesPerOperation:
              allocatedBytes === undefined ? undefined : allocatedBytes / events,
            hostLoadBefore,
            hostLoadAfter: loadavg(),
            memoryBefore,
            memoryAfter,
          };
          results.push(result);
          console.log(JSON.stringify(result));
        }
      }
      const report = {
        node: process.version,
        shape: values.shape,
        churn: values.churn,
        sessions,
        leafSessions: leaves.length,
        clients: clientCount,
        identities,
        pairs,
        mode: values.allocations ? "allocation" : "timing",
        activeRun: values["active-run"],
        privateSibling,
        verifiedFrames,
        verifiedReferences,
        verifiedFragmentSerializations,
        normalizedPayloadDigest: digests[0],
        sources: variants.map((variant) => ({
          arm: variant.name,
          sha256: createHash("sha256").update(readFileSync(variant.source)).digest("hex"),
        })),
        results,
      };
      writeFileSync(
        path.join(stateRoot, `${report.mode}.json`),
        `${JSON.stringify(report, null, 2)}\n`,
      );
      console.log(JSON.stringify(report));
    } finally {
      if (values["active-run"]) {
        clearAgentRunContext("ancestor-run");
      }
      inspector.disconnect();
      for (const peer of peers) {
        peer.rows.clear();
      }
      projection.dispose();
    }
  });
} finally {
  Date.now = previousNow;
  if (previousTmp === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = previousTmp;
  }
}
