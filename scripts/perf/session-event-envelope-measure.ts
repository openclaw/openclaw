import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import { SESSION_ROW_DELTA_MAX_ENTRIES } from "../../packages/gateway-protocol/src/session-row-deltas.js";
import type { SerializedGatewayFrame } from "../../src/gateway/serialized-json.js";
import type { GatewayClient } from "../../src/gateway/server-methods/types.js";
import {
  GATEWAY_PER_MESSAGE_DEFLATE,
  installGatewayDeflateCodec,
} from "../../src/gateway/server/ws-compression.js";
import { createGatewayWebSocketTransport } from "../../src/gateway/server/ws-transport.js";
import type { GatewayWsClient } from "../../src/gateway/server/ws-types.js";
import type { SessionRowProjection } from "../../src/gateway/session-row-projection.js";
import type { GatewaySessionRow } from "../../src/gateway/session-utils.types.js";
import { freezeTrustedJsonSnapshot } from "../../src/shared/immutable-data.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";
import type { CompressionPeerReport } from "./ws-compression-peers.js";

const { values } = parseArgs({
  options: {
    compression: { type: "boolean", default: false },
    "skip-viewers": { type: "boolean", default: false },
    "fragmented-histories": { type: "boolean", default: false },
    "mixed-events": { type: "boolean", default: false },
    "roster-overflow": { type: "boolean", default: false },
    "roster-layout": { type: "string", default: "standard" },
    port: { type: "string", default: "41872" },
    "cpu-profile": { type: "string" },
    "start-at": { type: "string" },
    "broadcast-owner": { type: "string", default: "src/gateway/server-broadcast.ts" },
    "session-kib": { type: "string", default: "0" },
    owner: { type: "string", default: "src/gateway/session-event-projection.ts" },
    "delivery-owner": { type: "string", default: "src/gateway/session-ancestor-references.ts" },
    "fields-owner": { type: "string", default: "src/gateway/session-row-delta-fields.ts" },
    events: { type: "string", default: "3000" },
    clients: { type: "string", default: "65" },
    audiences: { type: "string", default: "2" },
    "distinct-profiles": { type: "boolean", default: false },
    "distinct-viewers": { type: "boolean", default: false },
    sessions: { type: "string", default: "1" },
    allocations: { type: "boolean", default: false },
    profile: { type: "string" },
    "encode-envelopes": { type: "boolean", default: false },
    "reuse-envelope": { type: "boolean", default: false },
    "fresh-fields": { type: "boolean", default: false },
    "source-revisions": { type: "boolean", default: false },
    "yield-events": { type: "boolean", default: false },
  },
});
const sessionKiB = Number(values["session-kib"]);
assert(Number.isSafeInteger(sessionKiB) && sessionKiB >= 0);
const largeText = "Synthetic 🦞\n".repeat(Math.ceil((sessionKiB * 1024) / 15));
const events = Number(values.events);
const clients = Number(values.clients);
const audiences = Number(values.audiences);
const sessions = Number(values.sessions);
assert(Number.isSafeInteger(events) && events > 0);
assert(Number.isSafeInteger(clients) && clients > 0);
assert(Number.isSafeInteger(sessions) && sessions > 0);
assert(Number.isSafeInteger(audiences) && audiences > 0 && audiences <= clients);
const overflow = values["roster-overflow"];
const rosterLayout = values["roster-layout"];
const independent = rosterLayout === "independent";
const deep = rosterLayout === "ordered-deep";
assert(
  rosterLayout === "standard" ||
    (overflow && (rosterLayout === "cold-siblings" || independent) && sessions === 2) ||
    (overflow && (rosterLayout === "oldest-reference" || deep) && sessions === 1),
);
const coldEvents = 8;
if (overflow) {
  assert(values["mixed-events"] && values["reuse-envelope"] && values.compression);
  assert(clients === 2 && audiences === 2 && sessions <= 2 && events > coldEvents);
}
const owner = path.resolve(values.owner);
const ownerSha256 = createHash("sha256").update(readFileSync(owner)).digest("hex");
const fieldsOwner = path.resolve(values["fields-owner"]);
const fieldsUrl = new URL("../../src/gateway/session-row-delta-fields.ts", import.meta.url).href;
const fieldsSource = readFileSync(fieldsOwner, "utf8");
const fieldsHook = registerHooks({
  load(url, context, nextLoad) {
    return url === fieldsUrl
      ? { format: "module-typescript", source: fieldsSource, shortCircuit: true }
      : nextLoad(url, context);
  },
});
let key = "agent:main:stream-envelope";
let row: GatewaySessionRow;
let audienceRows: GatewaySessionRow[];
let includeAncestors = false;
const presentationCounts = { presenters: 0, rows: 0, ancestors: 0 };
const ancestorNames = deep ? ["parent", "grandparent", "root"] : ["root", "parent"];
const ancestors = ancestorNames.map((name, position) => {
  const ancestorKey = `agent:main:stream-envelope-${name}`;
  return {
    key: ancestorKey,
    agentId: "main",
    storeTarget: { storePath: "synthetic" },
    row: freezeTrustedJsonSnapshot({
      key: ancestorKey,
      agentId: "main",
      kind: "direct" as const,
      label: `Synthetic ${name}`,
      ...(overflow && (position === 0 || independent)
        ? {
            childSessions: Array.from(
              { length: 5200 },
              (_, index) =>
                `agent:main:dashboard:${createHash("sha256")
                  .update(String(index + position * 5200))
                  .digest("hex")
                  .slice(0, 36)}`,
            ),
          }
        : {}),
      sessionId: name,
      updatedAt: 1,
      snapshotAt: 1,
    }),
  };
});
const families = independent ? ancestors.map((ancestor) => [ancestor]) : [ancestors];
let family = families[0]!;
function audienceFor(client: GatewayClient): number {
  assert(client.connId);
  return Number(client.connId.slice("synthetic-".length)) % audiences;
}
mock.module(new URL("../../src/gateway/session-row-presentation.ts", import.meta.url), {
  namedExports: {
    prepareSessionRowPublication: () => (client: GatewayClient) => ({
      getAudienceKey: () =>
        values["distinct-viewers"] ? client.connId : String(audienceFor(client)),
      getPresentation: () => {
        if (activeDigest) {
          presentationCounts.presenters++;
        }
        return {
          present: (captured: unknown) => {
            const ancestor = ancestors.find((record) => record === captured);
            if (activeDigest) {
              presentationCounts[ancestor ? "ancestors" : "rows"]++;
            }
            return ancestor?.row ?? audienceRows[audienceFor(client)];
          },
          target: (query: { key: string }) => query,
          sharing: { canReadTarget: () => true },
        };
      },
    }),
  },
});
mock.module(new URL("../../src/gateway/session-event-payload.ts", import.meta.url), {
  namedExports: {
    buildGatewaySessionSnapshot: () => {
      throw new Error("Benchmark must supply its prepared session snapshot");
    },
  },
});
mock.module(new URL("../../src/gateway/gateway-access-revision.ts", import.meta.url), {
  namedExports: { readGatewayAccessRevision: () => 0 },
});
const ownerUrl = new URL("../../src/gateway/session-event-projection.ts", import.meta.url).href;
const loadedOwnerUrl = `${ownerUrl}?measured-owner`;
const broadcastUrl = new URL("../../src/gateway/server-broadcast.ts", import.meta.url).href;
const loadedBroadcastUrl = `${broadcastUrl}?measured-owner`;
const deliveryOwner = path.resolve(values["delivery-owner"]);
const deliveryUrl = new URL("../../src/gateway/session-ancestor-references.ts", import.meta.url)
  .href;
const ownerHook = registerHooks({
  load(url, context, nextLoad) {
    if (url === deliveryUrl) {
      return {
        format: "module-typescript",
        source: readFileSync(deliveryOwner, "utf8"),
        shortCircuit: true,
      };
    }
    if (url === loadedBroadcastUrl) {
      return {
        format: "module-typescript",
        source: readFileSync(values["broadcast-owner"], "utf8"),
        shortCircuit: true,
      };
    }
    if (url !== loadedOwnerUrl) {
      return nextLoad(url, context);
    }
    let source = readFileSync(owner, "utf8");
    if (values["mixed-events"]) {
      const revision = "const ancestorRevision = randomUUID();";
      assert(source.includes(revision));
      source = `let fixtureRevision = 0;\n${source.replace(revision, "const ancestorRevision = String(++fixtureRevision);")}`;
    }
    return { format: "module-typescript", source, shortCircuit: true };
  },
});
const {
  prepareSessionEventProjection,
}: typeof import("../../src/gateway/session-event-projection.js") = await import(loadedOwnerUrl);
const { createGatewayBroadcaster }: typeof import("../../src/gateway/server-broadcast.js") =
  await import(loadedBroadcastUrl);
const { GatewayClientRegistry } = await import("../../src/gateway/server/client-registry.js");
ownerHook.deregister();
const {
  ConnectionSessionRows,
  prepareSessionAncestor,
}: typeof import("../../src/gateway/session-ancestor-references.js") = await import(deliveryUrl);
fieldsHook.deregister();
const fields = Object.fromEntries(
  `createdActor owner participants participantCount visibility channel subject groupChannel space
   chatType origin archived archivedAt archivedBy archiveReason pinned sidebarRoot pinnedAt
   snoozedUntil snoozedAt unread lastReadAt markedUnreadAt agentStatus observerDigest lastActivityAt
   spawnedBy controlOwnerSessionKey swarmGroupId spawnedWorkspaceDir spawnedCwd deviceFolder
   permissionMode communication effectiveCommunication permissionModePending sessionRoot forkedFromParent
   spawnDepth subagentRole subagentControlScope createdVia createdAt forkSource previousSessionId label
   autoLabel icon color channelAvatarUrl category boardPresentation displayName titlePending
   lastAssistantMessage deliveryContext parentSessionKey childSessions thinkingLevel cyberAccessProgram
   fastMode effectiveFastMode effectiveFastModeSource fastAutoOnSeconds toolOverrides verboseLevel
   traceLevel reasoningLevel reasoningDefault elevatedLevel sendPolicy systemSent abortedLastRun
   restartRecoveryStatus restartRecoveryCycleId inputTokens outputTokens usageReport lastChannel lastTo
   lastAccountId lastThreadId totalTokens totalTokensFresh goal contextTokens contextBudgetStatus
   estimatedCostUsd responseUsage effectiveResponseUsage modelProvider model activeModelProvider
   activeModel modelOverrideSource agentRuntime runtimeSelectionLocked status lastRunError
   suppressErrorNotice providerReview lastRunId hasAutomation startedAt endedAt`
    .trim()
    .split(/\s+/)
    .map((name) => [name, null]),
);
const rowFields = freezeTrustedJsonSnapshot({
  createdActor: { type: "human", id: "synthetic-profile" },
  participantCount: 0,
  channel: "webchat",
  subject: "Synthetic task",
  chatType: "direct",
  archived: false,
  pinned: false,
  sidebarRoot: false,
  unread: false,
  lastReadAt: 1,
  lastActivityAt: 1,
  spawnedBy: "agent:main:parent",
  parentSessionKey: "agent:main:parent",
  controlOwnerSessionKey: "agent:main:parent",
  spawnedWorkspaceDir: "/synthetic/workspace",
  spawnedCwd: "/synthetic/workspace",
  permissionMode: "workspace",
  permissionModePending: false,
  sessionRoot: "/synthetic/workspace",
  forkedFromParent: false,
  spawnDepth: 1,
  subagentRole: "leaf",
  subagentControlScope: "none",
  createdVia: "spawn",
  createdAt: 1,
  autoLabel: "Synthetic task",
  icon: "chat",
  color: "blue",
  category: "task",
  boardPresentation: "split",
  displayName: "Synthetic task",
  titlePending: false,
  thinkingLevel: "off",
  verboseLevel: "off",
  traceLevel: "off",
  reasoningLevel: "off",
  elevatedLevel: "off",
  sendPolicy: "allow",
  systemSent: true,
  abortedLastRun: false,
  totalTokens: 3200,
  totalTokensFresh: true,
  contextTokens: 3200,
  estimatedCostUsd: 0,
  responseUsage: "off",
  effectiveResponseUsage: "off",
  modelProvider: "synthetic",
  model: "synthetic",
  status: "running",
  suppressErrorNotice: false,
  lastRunId: "synthetic-run",
  hasAutomation: false,
  activeRunIds: ["synthetic-run"],
  childSessions: ["agent:main:synthetic-child"],
  participants: [],
  lastAssistantMessage: {
    text: largeText || "Synthetic streamed progress with tool calls",
    timestamp: 1,
  },
} satisfies Partial<GatewaySessionRow>);
const materializedRows = Array.from({ length: sessions }, (_, index) =>
  freezeTrustedJsonSnapshot({
    ...rowFields,
    key: `agent:main:stream-envelope-${index}`,
    agentId: "main",
    kind: "direct" as const,
    updatedAt: 1,
    sessionId: `synthetic-session-${index}`,
    lifecycleRevision: "1",
    label: "Streaming tool turn",
  }),
);
const record = {
  entry: { sessionId: "synthetic-session", lifecycleRevision: "1" },
  materialized: { row: materializedRows[0]!, publicationIdentity: materializedRows[0]! },
};
const projection = {
  state: { revision: {} },
  describe: () => record,
  isCurrent: () => true,
  ancestorRows: () => (includeAncestors ? family : []),
} as unknown as SessionRowProjection;
const transports = new Map<number, ReturnType<typeof createGatewayWebSocketTransport>>();
let receiver: ChildProcess | undefined;
let server: WebSocketServer | undefined;
let completeBroadcast: (() => void) | undefined;
let failBroadcast: ((error: Error) => void) | undefined;
const sockets: WebSocket[] = [];
let measuredBroadcastCpuUs = 0;
let measuredBroadcastMs: number[] = [];
const overflowSamples: Array<{
  raw: number[];
  wire: number[];
  cpuUs: number;
  elapsedMs: number;
  rss: number;
}> = [];
let sample: (typeof overflowSamples)[number] | undefined;
const peers = Array.from({ length: clients }, (_, index) => ({
  client: {
    connId: `synthetic-${index}`,
    preparedRecipientProfileId: values["distinct-profiles"] ? `profile-${index}` : undefined,
    usesSharedGatewayAuth: false,
    socket: Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send(
        frame: string | Buffer | SerializedGatewayFrame,
        options?: { binary: false } | ((error?: Error) => void),
        done?: (error?: Error) => void,
      ) {
        deliveries++;
        if (activeDigest) {
          const text =
            typeof frame === "string"
              ? frame
              : (Buffer.isBuffer(frame) ? frame : Buffer.concat(frame.segments)).toString();
          activeDigest.update(JSON.stringify(JSON.parse(text).payload));
        }
        if (activeWireDigest) {
          if (typeof frame === "string" || Buffer.isBuffer(frame)) {
            activeWireDigest.update(frame);
          } else {
            if (!frames.has(frame)) {
              frames.add(frame);
              distinctFrames++;
            }
            for (const segment of frame.segments) {
              activeWireDigest.update(segment);
            }
          }
        }
        const transport = transports.get(index);
        if (transport) {
          const wire = transport.send(
            typeof frame === "string" ? Buffer.from(frame) : frame,
            { binary: false },
            typeof options === "function" ? options : done,
          );
          if (sample) {
            assert(wire !== undefined);
            sample.raw[index] =
              typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
            sample.wire[index] = wire;
          }
        } else {
          (typeof options === "function" ? options : done)?.();
        }
      },
      close() {},
      terminate() {},
    }),
    connect: {
      role: "operator",
      client: { id: "openclaw-control-ui", version: "bench", platform: "bench", mode: "ui" },
      minProtocol: 3,
      maxProtocol: 3,
      scopes: ["operator.admin"],
      caps:
        (index + 1) % 10 === 0
          ? []
          : ["session-row-deltas", ...((index + 1) % 5 ? ["session-event-field-refs"] : [])],
    },
  } satisfies GatewayWsClient,
  rows: new ConnectionSessionRows(),
}));
const references = new Map<GatewayClient, InstanceType<typeof ConnectionSessionRows>>(
  peers.map((peer) => [peer.client, peer.rows]),
);
const context: Parameters<ReturnType<typeof prepareSessionEventProjection>>[3] = {
  isCurrentProjection: () => true,
  resolveAgentScope: () => ["main", "main", undefined],
  forgetAncestors: () => {},
  references: (client) => references.get(client)!,
  createRunProjector: () => () => ({ active: false }),
};
const reuseEnvelope = values["reuse-envelope"] || undefined;
const prepare = prepareSessionEventProjection(
  projection,
  undefined,
  values["mixed-events"] || reuseEnvelope
    ? {
        reuseEnvelope,
        encodeMessage: true,
        ...(values["mixed-events"]
          ? { omitMessage: (client: GatewayClient) => audienceFor(client) === 1 }
          : { ancestors: [] }),
      }
    : undefined,
);

const frames = new WeakSet<SerializedGatewayFrame>();
let distinctFrames = 0;
let envelopeEncodings = 0;
let deliveries = 0;
let activeWireDigest: ReturnType<typeof createHash> | undefined;
let activeDigest: ReturnType<typeof createHash> | undefined;
let currentSessionEncoder: unknown;
let sessionEncodeCounts: Map<unknown, number> | undefined;
const sessionEncodeHistogram: Record<number, number> = {};
const broadcaster = createGatewayBroadcaster({
  clients: new GatewayClientRegistry(peers.map((peer) => peer.client)),
  canReceiveSessionEvent: () => true,
  prepareSessionEventProjection: (event, payload, scope) => {
    const project = prepare(event, payload, scope, context);
    const encodedPayloads = new Set<unknown>();
    return (
      project &&
      ((client) => {
        const result = project(client);
        assert(result);
        if (sessionEncodeCounts) {
          currentSessionEncoder = result.serializeSession;
        }
        const payloadIdentity = result.payload ?? result.serializePayload;
        if (!encodedPayloads.has(payloadIdentity)) {
          encodedPayloads.add(payloadIdentity);
          envelopeEncodings++;
        }
        return result;
      })
    );
  },
});
function skipsViewer(index: number, position: number) {
  return index % 17 === (position % 7 < 4 ? 0 : position % 7 < 6 ? 1 : 2);
}
const skipViewers = !values.compression || values["skip-viewers"];
async function publish(
  index: number,
  digest?: ReturnType<typeof createHash>,
  wireDigest?: ReturnType<typeof createHash>,
) {
  const mixed = values["mixed-events"];
  const rowIndex = mixed && index % 5 !== 0 ? index % Math.min(12, sessions) : index % sessions;
  key = `agent:main:stream-envelope-${rowIndex}`;
  record.entry.sessionId = `synthetic-session-${rowIndex}`;
  const source = materializedRows[rowIndex]!;
  family = families[independent ? rowIndex : 0]!;
  record.materialized.publicationIdentity = source;
  record.materialized.row = values["source-revisions"]
    ? freezeTrustedJsonSnapshot({
        ...source,
        lastAssistantMessage: {
          text: `${largeText || "Synthetic streamed progress with tool calls"} ${index}`,
          timestamp: index,
        },
      })
    : source;
  row = freezeTrustedJsonSnapshot({
    ...record.materialized.row,
    ...(values["fresh-fields"]
      ? {
          createdActor: { ...rowFields.createdActor },
          activeRunIds: [...rowFields.activeRunIds],
          childSessions: [...rowFields.childSessions],
          participants: [],
          lastAssistantMessage: { ...record.materialized.row.lastAssistantMessage },
        }
      : {}),
    key,
    agentId: "main",
    kind: "direct",
    updatedAt: 1,
    sessionId: record.entry.sessionId,
    lifecycleRevision: "1",
    runtimeMs: index,
    label: "Streaming tool turn",
    sharingRole: "viewer",
    visibility: "shared",
    inputTokens: 3200,
    outputTokens: index,
    startedAt: 1,
    hasActiveRun: true,
  });
  audienceRows = Array.from({ length: audiences }, (_, audience) =>
    freezeTrustedJsonSnapshot({ ...row, sharingRole: audience === 0 ? "owner" : "viewer" }),
  );
  const event = overflow || (mixed && index % 10 < 6) ? "session.message" : "sessions.changed";
  includeAncestors = overflow || (mixed && index % 3 === 0);
  const payload = {
    ...fields,
    ...row,
    sessionKey: key,
    session: row,
    ...(event === "session.message"
      ? {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic tool result" }],
          },
        }
      : { reason: mixed && index % 10 === 9 ? "activity-summary" : "send" }),
  };
  if (values["encode-envelopes"] || wireDigest) {
    activeDigest = digest;
    activeWireDigest = wireDigest;
    sessionEncodeCounts = wireDigest ? new Map() : undefined;
    const completed = receiver
      ? new Promise<void>((resolve, reject) => {
          completeBroadcast = resolve;
          failBroadcast = reject;
        })
      : undefined;
    const cpuBefore = process.threadCpuUsage();
    const started = performance.now();
    broadcaster.broadcastToConnIds(
      event,
      payload,
      new Set(
        peers.flatMap((peer, position) =>
          skipViewers && skipsViewer(index, position) ? [] : [peer.client.connId],
        ),
      ),
    );
    const used = process.threadCpuUsage(cpuBefore);
    measuredBroadcastCpuUs += used.user + used.system;
    measuredBroadcastMs.push(performance.now() - started);
    if (completed) {
      const timeout = setTimeout(
        () => failBroadcast?.(new Error("Receiver batch timed out")),
        30_000,
      );
      try {
        await completed;
      } finally {
        clearTimeout(timeout);
      }
    }
    for (const count of sessionEncodeCounts?.values() ?? []) {
      sessionEncodeHistogram[count] = (sessionEncodeHistogram[count] ?? 0) + 1;
    }
    sessionEncodeCounts = undefined;
    currentSessionEncoder = undefined;
    activeDigest = undefined;
    activeWireDigest = undefined;
  } else {
    const project = prepare(event, payload, { sessionKeys: [key], agentId: "main" }, context);
    assert(project);
    for (const [position, peer] of peers.entries()) {
      if (skipsViewer(index, position)) {
        continue;
      }
      const result = project(peer.client);
      assert(result);
      result.delivered?.(peer.client);
      deliveries++;
    }
  }
}
try {
  if (values.compression) {
    assert(values["encode-envelopes"]);
    const port = Number(values.port);
    assert(Number.isInteger(port) && port >= 40000 && port <= 65535);
    server = new WebSocketServer({
      host: "127.0.0.1",
      port,
      perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
    });
    await once(server, "listening");
    const batchSizes = skipViewers
      ? Array.from(
          { length: 17 },
          (_, index) => peers.filter((_peer, position) => !skipsViewer(index, position)).length,
        )
      : undefined;
    assert(!batchSizes?.includes(0), "Skipping viewers needs at least five clients");
    receiver = fork(
      fileURLToPath(new URL("./ws-compression-peers.ts", import.meta.url)),
      [JSON.stringify({ port, clients, windows: [15], batchSizes, events })],
      {
        execArgv: ["--import", fileURLToPath(new URL("../tsx.mjs", import.meta.url))],
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    console.error(`Owned receiver PID: ${receiver.pid}`);
    receiver.on("message", (message: { type?: string; error?: string }) => {
      if (message.type === "batch") {
        completeBroadcast?.();
      }
      if (message.type === "error") {
        failBroadcast?.(new Error(message.error));
      }
    });
    for (let index = 0; index < clients; index++) {
      const accepted = once(server, "connection", { signal: AbortSignal.timeout(30_000) });
      receiver.send("connect");
      const [socket, request] = (await accepted) as [WebSocket, IncomingMessage];
      assert.equal(socket.extensions, "permessage-deflate");
      sockets.push(socket);
      const codec = installGatewayDeflateCodec(socket);
      assert(
        codec?.acceptsDeflatedSegments,
        "Expected Control UI no-context-takeover codec at window 15",
      );
      transports.set(index, createGatewayWebSocketTransport(socket, request.socket, codec));
    }
  }
  for (let index = 0; index < 200; index++) {
    await publish(index);
    if (values["yield-events"]) {
      await setImmediate();
    }
  }
  for (const peer of peers) {
    peer.rows.clear();
    if (!values["fragmented-histories"]) {
      peer.rows = new ConnectionSessionRows();
      references.set(peer.client, peer.rows);
    }
  }
  const fillRoster = async () => {
    if (!overflow) {
      return;
    }
    const { createSessionRowDeltaDiffer } =
      await import("../../src/gateway/session-row-delta-fields.ts");
    const diff = createSessionRowDeltaDiffer();
    const roster = peers[1]!.rows;
    let occupied = 0;
    if (rosterLayout === "oldest-reference" || deep) {
      const child = materializedRows[0]!;
      const primedAncestors = ancestors
        .slice(1)
        .toReversed()
        .map((ancestor) => prepareSessionAncestor(ancestor.row));
      const revision = "00000000-0000-4000-8000-000000000001";
      roster.deliver(roster.prepareDelivery(child, primedAncestors, revision, diff));
      roster.deliver(roster.prepareDelivery(child, undefined, undefined, diff));
      occupied = 1 + primedAncestors.length;
    } else if (independent) {
      for (const child of materializedRows) {
        roster.deliver(roster.prepareDelivery(child, undefined, undefined, diff));
      }
      occupied = materializedRows.length;
    }
    for (let index = occupied; index < SESSION_ROW_DELTA_MAX_ENTRIES; index++) {
      const slot =
        index === 0 && sessions === 2 && rosterLayout === "standard"
          ? materializedRows[1]!
          : {
              key: "agent:main:slot-" + index,
              agentId: "main",
              kind: "direct" as const,
              updatedAt: 1,
            };
      roster.deliver(roster.prepareDelivery(slot, undefined, undefined, diff));
    }
  };
  await fillRoster();
  envelopeEncodings = 0;
  deliveries = 0;
  if (receiver) {
    const ready = once(receiver, "message", { signal: AbortSignal.timeout(30_000) });
    receiver.send("measure");
    await ready;
  }
  global.gc?.();
  const inspector = new Session();
  if (values.allocations) {
    await startCollectedHeapSampling(inspector, 16384);
  }
  if (values["cpu-profile"] && !values.allocations) {
    inspector.connect();
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.start");
  }
  if (values["start-at"]) {
    const startAt = Number(values["start-at"]);
    assert(Number.isSafeInteger(startAt) && startAt > Date.now(), "Missed synchronized start");
    await delay(startAt - Date.now());
  }
  measuredBroadcastCpuUs = 0;
  measuredBroadcastMs = [];
  const hostLoadBefore = loadavg();
  const memoryBefore = process.memoryUsage();
  const publicationMs: number[] = [];
  const cpuStart = process.threadCpuUsage();
  const start = performance.now();
  for (let index = 0; index < events; index++) {
    const cpuBefore = measuredBroadcastCpuUs;
    if (overflow) {
      sample = { raw: [], wire: [], cpuUs: 0, elapsedMs: 0, rss: 0 };
    }
    const publicationStart = performance.now();
    await publish(index);
    publicationMs.push(performance.now() - publicationStart);
    if (sample) {
      sample.cpuUs = measuredBroadcastCpuUs - cpuBefore;
      sample.elapsedMs = publicationMs.at(-1)!;
      sample.rss = process.memoryUsage.rss();
      overflowSamples.push(sample);
      sample = undefined;
    }
    if (values["yield-events"]) {
      await setImmediate();
    }
  }
  const elapsedMs = performance.now() - start;
  const cpu = process.threadCpuUsage(cpuStart);
  const memoryAfter = process.memoryUsage();
  const sortedEndToEndMs = publicationMs.toSorted((a, b) => a - b);
  const sortedPublicationMs = (values.compression ? measuredBroadcastMs : publicationMs).toSorted(
    (a, b) => a - b,
  );
  const broadcastCpuMs = measuredBroadcastCpuUs / 1000;
  if (values["cpu-profile"] && !values.allocations) {
    writeFileSync(
      values["cpu-profile"],
      JSON.stringify((await inspector.post("Profiler.stop")).profile),
    );
    inspector.disconnect();
  }
  assert(deliveries > 0, "The measured replay must deliver frames");
  const measuredEncoding = { envelopeEncodings, deliveries };
  let sampledBytes: number | undefined;
  if (values.allocations) {
    const { profile } = await inspector.post("HeapProfiler.stopSampling");
    if (values.profile) {
      writeFileSync(values.profile, JSON.stringify(profile));
    }
    sampledBytes = sumSampledHeapBytes(profile.head);
    inspector.disconnect();
  }
  let memoryAfterGc: NodeJS.MemoryUsage | undefined;
  if (global.gc) {
    await setImmediate();
    global.gc();
    memoryAfterGc = process.memoryUsage();
  }
  for (const peer of peers) {
    peer.rows.clear();
    if (!values["fragmented-histories"]) {
      peer.rows = new ConnectionSessionRows();
      references.set(peer.client, peer.rows);
    }
  }
  await fillRoster();
  const digest = createHash("sha256");
  const wireDigest = createHash("sha256");
  const utf8 = { encodings: 0, bytes: 0, sessionEncodings: 0, sessionBytes: 0 };
  const ownedCopies = { calls: 0, bytes: 0 };
  const patchEncoding = { calls: 0, bytes: 0, distinctSets: 0 };
  const patchSets = new WeakSet<object>();
  const stringify = JSON.stringify;
  JSON.stringify = new Proxy(stringify, {
    apply(target, thisArg, args) {
      const encoded: unknown = Reflect.apply(target, thisArg, args);
      const value: unknown = args[0];
      if (
        typeof encoded === "string" &&
        value &&
        typeof value === "object" &&
        "set" in value &&
        "remove" in value
      ) {
        patchEncoding.calls++;
        patchEncoding.bytes += Buffer.byteLength(encoded);
        if (value.set && typeof value.set === "object" && !patchSets.has(value.set)) {
          patchSets.add(value.set);
          patchEncoding.distinctSets++;
        }
      }
      return encoded;
    },
  });
  const ownedDescriptor = Object.getOwnPropertyDescriptor(Buffer, "allocUnsafeSlow");
  assert(ownedDescriptor);
  const ownedAllocate = Buffer.allocUnsafeSlow.bind(Buffer);
  Buffer.allocUnsafeSlow = (size) => {
    if (new Error().stack?.includes("copyOwnedBuffer")) {
      ownedCopies.calls++;
      ownedCopies.bytes += size;
    }
    return ownedAllocate(size);
  };
  const fromDescriptor = Object.getOwnPropertyDescriptor(Buffer, "from");
  assert(fromDescriptor);
  const from = Buffer.from.bind(Buffer);
  Buffer.from = new Proxy(from, {
    apply(target, thisArg, args) {
      if (typeof args[0] === "string") {
        utf8.encodings++;
        utf8.bytes += Buffer.byteLength(args[0]);
        const sessionOffset = args[0].indexOf('"session":');
        if (sessionOffset >= 0) {
          utf8.sessionEncodings++;
          if (sessionEncodeCounts) {
            sessionEncodeCounts.set(
              currentSessionEncoder,
              (sessionEncodeCounts.get(currentSessionEncoder) ?? 0) + 1,
            );
          }
          utf8.sessionBytes += Buffer.byteLength(args[0].slice(sessionOffset));
        }
      }
      return Reflect.apply(target, thisArg, args);
    },
  });
  for (let index = 0; index < events; index++) {
    await publish(index, digest, wireDigest);
    if (values["yield-events"]) {
      await setImmediate();
    }
  }
  JSON.stringify = stringify;
  Object.defineProperty(Buffer, "from", fromDescriptor);
  Object.defineProperty(Buffer, "allocUnsafeSlow", ownedDescriptor);
  let received: CompressionPeerReport | undefined;
  if (receiver) {
    const report = once(receiver, "message", { signal: AbortSignal.timeout(30_000) });
    receiver.send("finish");
    [received] = (await report) as [CompressionPeerReport];
    const expected = peers.map((_, position) => {
      let count = 0;
      for (let index = 0; index < Math.max(200, events); index++) {
        if (!skipViewers || !skipsViewer(index, position)) {
          count += Number(index < 200) + 2 * Number(index < events);
        }
      }
      return count;
    });
    assert.deepEqual(received.received, expected);
  }
  console.log(
    JSON.stringify({
      owner,
      ownerSha256,
      fieldsOwnerSha256: createHash("sha256").update(fieldsSource).digest("hex"),
      deliveryOwnerSha256: createHash("sha256").update(readFileSync(deliveryOwner)).digest("hex"),
      node: process.version,
      events,
      sessionKiB,
      compression: values.compression,
      fragmentedHistories: values["fragmented-histories"],
      skipViewers,
      received,
      broadcastCpuMs,
      ...(overflow ? { rosterLayout, coldEvents, overflowSamples } : {}),
      utf8,
      ownedCopies,
      patchEncoding,
      sessionEncodeHistogram,
      clients,
      audiences,
      distinctViewers: values["distinct-viewers"],
      distinctProfiles: values["distinct-profiles"],
      distinctFrames,
      sessions,
      freshFields: values["fresh-fields"],
      sourceRevisions: values["source-revisions"],
      yieldEvents: values["yield-events"],
      encodeEnvelopes: values["encode-envelopes"],
      reuseEnvelope: values["reuse-envelope"],
      ...measuredEncoding,
      mode: values.allocations ? "allocation" : "timing",
      elapsedMs,
      threadCpuMs: (cpu.user + cpu.system) / 1000,
      publicationSamples: publicationMs.length,
      endToEndP95Ms: sortedEndToEndMs[Math.floor(events * 0.95)],
      endToEndP99Ms: sortedEndToEndMs[Math.floor(events * 0.99)],
      publicationP99Ms: sortedPublicationMs[Math.floor(publicationMs.length * 0.99)],
      publicationP50Ms: sortedPublicationMs[Math.floor(publicationMs.length * 0.5)],
      publicationP95Ms: sortedPublicationMs[Math.floor(publicationMs.length * 0.95)],
      publicationsOver180Ms: sortedPublicationMs.filter((ms) => ms > 180).length,
      publicationMaxMs: sortedPublicationMs.at(-1),
      sampledBytes,
      presentationCounts,
      payloadDigest: digest.digest("hex"),
      wireDigest: wireDigest.digest("hex"),
      hostLoadBefore,
      hostLoadAfter: loadavg(),
      memoryBefore,
      memoryAfter,
      memoryAfterGc,
    }),
  );
  for (const peer of peers) {
    peer.rows.clear();
  }
} finally {
  for (const socket of sockets) {
    socket.terminate();
  }
  if (receiver && receiver.exitCode === null && receiver.signalCode === null) {
    const exited = once(receiver, "exit");
    receiver.kill();
    await exited;
  }
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server!.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
  mock.restoreAll();
}
