import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { SerializedGatewayFrame } from "../../src/gateway/serialized-json.js";
import type { GatewayWsClient } from "../../src/gateway/server/ws-types.js";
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
    "active-runs": { type: "string", default: "0" },
    "private-siblings": { type: "string", default: "0" },
    "base-traversals": { type: "string", default: "2" },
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
  name:
    | "events"
    | "pairs"
    | "sessions"
    | "clients"
    | "identities"
    | "base-traversals"
    | "active-runs"
    | "private-siblings",
  fallback: number,
  min = 1,
) => parseStrictIntegerOption({ raw: values[name], label: name, min, fallback });
const events = integer("events", 3000);
const pairs = integer("pairs", 5);
const sessions = integer("sessions", 1600);
const clientCount = integer("clients", 10);
const identities = integer("identities", wide ? clientCount : 2);
const baseTraversals = integer("base-traversals", 2);
const activeRuns = integer("active-runs", 0, 0);
const privateSiblings = integer("private-siblings", 0, 0);
assert(
  wide ? sessions >= 2 : sessions >= 4 && sessions % 4 === 0,
  "Invalid session count for shape",
);
assert(activeRuns <= (wide ? sessions - 1 : sessions / 4), "Active runs exceed leaf sessions");
assert(wide || privateSiblings === 0, "Private siblings require --shape wide");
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
  { createGatewayConnectionState },
  { createTestGatewayScheduler },
  { claimAgentRunContext, releaseAgentRunContext },
  { setRuntimeConfigSnapshot },
] = await Promise.all([
  import("../../src/test-utils/openclaw-test-state.js"),
  import("../../src/config/sessions/session-accessor.sqlite-entry-store.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/gateway/session-row-projection.js"),
  import("../../src/gateway/session-event-prepared-row.js"),
  import("../../src/gateway/server-connection-state.js"),
  import("../../src/test-utils/gateway-scheduler-clock.js"),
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
    const privateOwner = "synthetic-profile-0";
    const privateKeys = Array.from(
      { length: privateSiblings },
      (_, index) => `agent:main:subagent:private-${index}`,
    );
    runOpenClawAgentWriteTransaction(
      (database) => {
        for (let index = 0; index < sessions; index++) {
          writeSessionEntry(database, key(index), {
            sessionId: `ancestor-measure-${index}`,
            updatedAt: anchor - index,
            status: "done",
            visibility: "shared",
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
        for (const [index, privateKey] of privateKeys.entries()) {
          writeSessionEntry(database, privateKey, {
            sessionId: `private-measure-${index}`,
            updatedAt: anchor - sessions - index,
            status: "done",
            visibility: "draft",
            createdActor: { type: "human", source: "profile", id: privateOwner },
            spawnedBy: key(0),
            parentSessionKey: key(0),
          });
        }
      },
      { agentId: "main" },
    );
    const leaves = wide
      ? Array.from({ length: sessions - 1 }, (_, index) => key(index + 1))
      : Array.from({ length: sessions / 4 }, (_, index) => key(index * 4 + 3));
    const runClaims = leaves.slice(0, activeRuns).map((sessionKey, index) => {
      const runId = `synthetic-active-run-${index}`;
      const claim = claimAgentRunContext(
        runId,
        { sessionKey, projectSessionActive: true },
        { trackOwner: true },
      );
      assert(claim, "Active run fixture claim failed");
      return { runId, claim };
    });
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const inspector = new Session();
    const connection = createGatewayConnectionState({
      cfg,
      scheduler: createTestGatewayScheduler(),
      bootId: "session-event-ancestors-measure",
    });
    let detach = connection.attachSessionRowProjection(projection);
    const peers = Array.from({ length: clientCount }, (_, index) => {
      const profileId = `synthetic-profile-${index % identities}`;
      const frames: (string | Buffer | SerializedGatewayFrame)[] = [];
      const client: GatewayWsClient = {
        connId: `synthetic-connection-${index}`,
        usesSharedGatewayAuth: false,
        socket: Object.assign(new EventEmitter(), {
          readyState: 1,
          bufferedAmount: 0,
          send(
            frame: string | Buffer | SerializedGatewayFrame,
            options?: { binary: false } | ((error?: Error) => void),
            done?: (error?: Error) => void,
          ) {
            frames.push(frame);
            (typeof options === "function" ? options : done)?.();
          },
          close() {},
          terminate() {},
        }),
        authenticatedUserId: profileId,
        authenticatedUserProfile: {
          profileId,
          displayName: null,
          hasAvatar: false,
          avatarRevision: "synthetic",
          updatedAt: 1,
        },
        preparedRecipientProfileId: profileId,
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
      };
      connection.clients.add(client);
      connection.sessionEventSubscribers.subscribe(client.connId);
      return { client, profileId, frames, revisions: new Map<string, unknown>(), sequence: 0 };
    });
    try {
      await projection.ensureMaterialized();
      const failures: unknown[] = [];
      let membershipReads = 0;
      let consumeMs: number[] = [];
      const readMembership = projection.readMembership.bind(projection);
      projection.readMembership = (...args) => {
        membershipReads++;
        return readMembership(...args);
      };
      const withPrepared = projection.withPreparedExactRows.bind(projection);
      projection.withPreparedExactRows = (queries, consume, options) => {
        const prepared = withPrepared(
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
        prepared.catch((error: unknown) => failures.push(error));
        return prepared;
      };
      let ancestorTraversals = 0;
      const ancestorRows = projection.ancestorRows;
      projection.ancestorRows = (...args) => {
        ancestorTraversals++;
        return ancestorRows(...args);
      };
      const sessionIds = new Map(
        Array.from({ length: sessions }, (_, index) => [key(index), `ancestor-measure-${index}`]),
      );
      const lineageOf = (sessionKey: string) => {
        if (wide) {
          return [key(0)];
        }
        const leaf = leaves.indexOf(sessionKey) * 4 + 3;
        return [key(leaf - 1), key(leaf - 2), key(leaf - 3)];
      };
      const records = (value: unknown = []) => {
        assert(Array.isArray(value) && value.every(isRecord), "Expected an array of rows");
        return value;
      };
      const sessionKeyAt = (index: number) => leaves[Math.floor(index / 2) % leaves.length]!;
      const lifecycleEventAt = (index: number) => ({
        runId: `synthetic-run-${index}`,
        ts: anchor + index,
      });
      const verifyFrame = (peer: (typeof peers)[number], index: number) => {
        const sessionKey = sessionKeyAt(index);
        const frame: unknown = JSON.parse(String(peer.frames[index]));
        assert(isRecord(frame) && isRecord(frame.payload));
        const { payload } = frame;
        assert.equal(frame.type, "event");
        assert.equal(frame.event, "sessions.changed");
        assert.equal(frame.recipientProfileId, peer.profileId);
        assert.equal(frame.seq, peer.sequence + 1, "Recipient sequence must be contiguous");
        peer.sequence++;
        const { runId, ts } = payload;
        assert.deepEqual({ runId, ts }, lifecycleEventAt(index));
        assert.equal(payload.phase, "model");
        assert.equal(payload.agentId, "main");
        assert.equal(payload.sessionKey, sessionKey);
        assert(isRecord(payload.session));
        assert.equal(payload.session.key, sessionKey);
        assert.equal(payload.session.sessionId, sessionIds.get(sessionKey));
        assert.equal(
          payload.session.hasActiveRun,
          leaves.indexOf(sessionKey) < activeRuns,
          "Active run state must match the fixture",
        );
        const rows = records(payload.ancestorSessions);
        const references = records(payload.ancestorSessionRefs);
        const referenced = new Set(references.map((reference) => reference.key));
        const lineage = lineageOf(sessionKey);
        assert.deepEqual(
          [rows.map((row) => row.key), references.map((reference) => reference.key)],
          [
            lineage.filter((ancestor) => !referenced.has(ancestor)),
            lineage.filter((ancestor) => referenced.has(ancestor)),
          ],
          "Each event must carry its full lineage as rows or references",
        );
        for (const row of rows) {
          assert(typeof row.key === "string" && typeof row.ancestorRevision === "string");
          assert.equal(row.sessionId, sessionIds.get(row.key));
          peer.revisions.set(row.key, row.ancestorRevision);
          row.ancestorRevision = "normalized";
          if (privateSiblings) {
            const { childSessions } = row;
            assert(Array.isArray(childSessions));
            assert.deepEqual(
              privateKeys.filter((child) => childSessions.includes(child)),
              peer.profileId === privateOwner ? privateKeys : [],
              "Only the creator may receive private children",
            );
          }
        }
        for (const reference of references) {
          assert(typeof reference.key === "string" && typeof reference.revision === "string");
          assert.equal(
            reference.sessionId,
            sessionIds.get(reference.key),
            "Ancestor references must name the delivered session",
          );
          assert(Number.isFinite(reference.snapshotAt), "Ancestor references need a snapshot time");
          assert.equal(
            reference.revision,
            peer.revisions.get(reference.key),
            "Ancestor references must resolve to a delivered row",
          );
          reference.revision = "normalized";
        }
        return JSON.stringify(payload);
      };
      const verifyDeliveries = (count: number) => {
        if (failures.length) {
          throw new AggregateError(failures, "Session event publication failed");
        }
        for (const { client, frames } of peers) {
          assert.equal(
            frames.length,
            count,
            `Missing session event for ${client.connId}: received ${frames.length} of ${count}`,
          );
        }
        const digest = createHash("sha256");
        for (let index = 0; index < count; index++) {
          for (const peer of peers) {
            try {
              digest.update(verifyFrame(peer, index));
            } catch (cause) {
              throw new Error(`Malformed session event for ${peer.client.connId}`, { cause });
            }
          }
        }
        return digest.digest("hex");
      };
      const publishers = variants.map((variant) =>
        variant.create({
          broadcastToConnIds: connection.broadcastToConnIds,
          sessionEventSubscribers: connection.sessionEventSubscribers,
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
          const sessionKey = sessionKeyAt(index);
          const { runId, ts } = lifecycleEventAt(index);
          if (values.churn === "state") {
            const leafIndex = (Math.floor(index / 2) % leaves.length) + 1;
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
            clientRunId: runId,
            runContext: undefined,
            event: {
              runId,
              seq: index,
              stream: "lifecycle",
              ts,
              data: {},
              sessionKey,
            },
          });
          await drainSessionEventPublications(projection);
        }
      };
      const resetPeers = () => {
        detach();
        detach = connection.attachSessionRowProjection(projection);
        for (const peer of peers) {
          peer.frames.length = 0;
          peer.revisions.clear();
        }
      };
      for (const index of variants.keys()) {
        resetPeers();
        await run(index, leaves.length);
        verifyDeliveries(leaves.length);
      }
      const digests: string[] = [];
      for (const index of variants.keys()) {
        resetPeers();
        await run(index, leaves.length * 2);
        digests.push(verifyDeliveries(leaves.length * 2));
      }
      if (variants.length > 1) {
        assert.equal(digests[0], digests[1], "Normalized recipient payload bytes must match");
      }
      if (values.allocations) {
        inspector.connect();
      }
      const results = [];
      for (let pair = 0; pair < pairs; pair++) {
        for (const index of values.arm ? [0] : pair % 2 ? [1, 0] : [0, 1]) {
          resetPeers();
          globalThis.gc?.();
          ancestorTraversals = 0;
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
          verifyDeliveries(events);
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
            frames: peers.reduce((sum, { frames }) => sum + frames.length, 0),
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
        activeRuns,
        privateSiblings,
        pairs,
        mode: values.allocations ? "allocation" : "timing",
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
      inspector.disconnect();
      for (const { runId, claim } of runClaims) {
        releaseAgentRunContext(runId, claim);
      }
      for (const { client } of peers) {
        connection.clients.delete(client);
      }
      detach();
      await connection.mentionInbox.dispose();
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
