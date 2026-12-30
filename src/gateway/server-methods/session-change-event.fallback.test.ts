/* @vitest-environment jsdom */
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import {
  createSessionCapabilityHarness,
  sessionsResult,
} from "../../../ui/src/lib/sessions/session-capability.test-support.js";
import { getChatHistoryLoadState } from "../../../ui/src/pages/chat/chat-history-state.js";
import { requestCalls } from "../../../ui/src/pages/chat/chat-host.test-support.js";
import { makeChatPageHost } from "../../../ui/src/pages/chat/chat-pending-inputs.test-support.js";
import { handlePageGatewayEvent } from "../../../ui/src/pages/chat/chat-state-events.js";
import { createTestGatewayClient } from "../../../ui/src/test-helpers/gateway-client.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginRuntimeCapabilityLease } from "../../plugins/capability-lease.js";
import { createPluginServiceGatewayEvents } from "../../plugins/gateway-events.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { SerializedGatewayFrame } from "../serialized-json.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { createBroadcastPeer } from "../server-broadcast.test-support.js";
import { createGatewayConnectionState } from "../server-connection-state.js";
import { MAX_BUFFERED_BYTES } from "../server-constants.js";
import { createLifecycleEventBroadcastHandler } from "../server-session-lifecycle-events.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import { createInertGatewayTestSocket } from "../server/inert-socket.test-support.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import {
  bindSessionRowProjection,
  captureIncognitoEventOwner,
} from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import { createSessionRowProjectionFixture } from "../session-row-projection.test-support.js";
import { emitSessionsChanged, flushPendingSessionsChangedEvents } from "./session-change-event.js";

function pluginNotices(pluginId: string) {
  const lease = createPluginRuntimeCapabilityLease(pluginId);
  const notices = vi.fn();
  createPluginServiceGatewayEvents({ pluginId, broadcast: vi.fn(), lease })!.onSessionsChanged(
    notices,
  );
  return { lease, notices };
}

function expectFrame(frames: unknown[], payload: unknown) {
  expect(frames).toEqual([expect.objectContaining({ event: "sessions.changed", payload })]);
}

afterEach(async () => {
  await flushPendingSessionsChangedEvents();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["ready", "preparation", "presentation"] as const)(
  "publishes private repository facts or refreshes subscribers when the row reaches %s",
  async (failure) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
      const cfg = { agents: { entries: { main: {} } } };
      const sessionKey = "agent:main:dashboard:incognito-fallback";
      const repository = await getSessionRepositoryWorkspaceStore().create({
        agentId: "main",
        sessionKey,
        url: "https://github.com/synthetic/private-event.git",
        branch: "private-event",
        assertCurrent: () => {},
      });
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        {
          sessionId: "private-session",
          updatedAt: 1,
          incognito: true,
          label: "Private label",
          repositoryWorkspaceId: repository.workspaceId,
        },
      );
      const projection = await createSessionRowProjection({ cfg });
      const connection = createGatewayConnectionState({
        scheduler: createTestGatewayScheduler(vi.isFakeTimers() ? "fake-timers" : undefined),
        bootId: "fallback-proof",
        cfg,
      });
      const detach = connection.attachSessionRowProjection(projection);
      const request = vi.fn(async () => sessionsResult([], 1));
      const client = createTestGatewayClient(request);
      const { sessions, emitEvent } = createSessionCapabilityHarness(client.request.bind(client));
      const frames: unknown[] = [];
      const send = vi.fn((frame: string | Buffer | SerializedGatewayFrame) => {
        const decoded = JSON.parse(frame.toString());
        frames.push(decoded);
        emitEvent(decoded);
      });
      const recipient = {
        connId: "conn-1",
        usesSharedGatewayAuth: false,
        connect: gatewayConnect(["operator.admin"], { id: "test", mode: "test", version: "1" }, 4),
        socket: createInertGatewayTestSocket(send),
      } satisfies GatewayWsClient;
      connection.clients.add(recipient);
      const noRead = vi.fn();
      connection.clients.add({
        ...recipient,
        connId: "no-read",
        connect: { ...recipient.connect, scopes: [] },
        socket: { ...recipient.socket, send: noRead },
      });
      const { lease, notices } = pluginNotices("fallback-proof");
      const reads: { describe: number; snapshot: number; sql: number }[] = [];
      const describe = vi.spyOn(projection, "describe");
      const snapshot = vi.spyOn(projection, "snapshot");
      const sql = [
        vi.spyOn(DatabaseSync.prototype, "exec"),
        ...(["all", "get", "iterate", "run"] as const).map((method) =>
          vi.spyOn(StatementSync.prototype, method),
        ),
      ];
      const broadcast = vi.fn((...args: Parameters<typeof connection.broadcastToConnIds>) => {
        describe.mockClear();
        snapshot.mockClear();
        sql.forEach((statement) => statement.mockClear());
        connection.broadcastToConnIds(...args);
        reads.push({
          describe: describe.mock.calls.length,
          snapshot: snapshot.mock.calls.length,
          sql: sql.reduce((count, statement) => count + statement.mock.calls.length, 0),
        });
      });
      const currentSubscribers = new Set(["conn-1", "no-read"]);
      let subscribers = currentSubscribers;
      const context = {
        ...bindSessionRowProjection({}, () => projection),
        broadcastToConnIds: broadcast,
        getRuntimeConfig: () => cfg,
        getSessionEventSubscriberConnIds: () => subscribers,
      };
      try {
        await sessions.refresh({ agentId: "main", force: true });
        const initialReads = request.mock.calls.length;
        if (failure === "preparation") {
          vi.spyOn(projection, "withPreparedExactRows").mockRejectedValueOnce(
            new Error("synthetic preparation failure"),
          );
          vi.useFakeTimers();
        } else if (failure === "presentation") {
          subscribers = new Set(["departed"]);
          const prepare = projection.withPreparedExactRows.bind(projection);
          vi.spyOn(projection, "withPreparedExactRows").mockImplementationOnce(
            (select, consume, options) =>
              prepare(
                select,
                (read) => {
                  subscribers = currentSubscribers;
                  vi.spyOn(read, "present").mockImplementationOnce(() => {
                    vi.useFakeTimers();
                    throw new Error("synthetic row presentation failure");
                  });
                  return consume(read);
                },
                options,
              ),
          );
        }
        emitSessionsChanged(context, {
          sessionKey,
          sessionId: "private-session",
          reason: "patch",
          compacted: true,
          catalogChanged: true,
        });
        await flushPendingSessionsChangedEvents(context);
        if (failure === "ready") {
          expect(reads).toMatchObject([{ describe: 0, snapshot: 0 }]);
          expectFrame(
            frames,
            expect.objectContaining({
              sessionKey,
              reason: "patch",
              session: expect.objectContaining({
                sessionId: "private-session",
                repository: { url: repository.url, branch: repository.branch },
              }),
            }),
          );
          expect(noRead).not.toHaveBeenCalled();
          expect(projection.selectEntries()).toEqual([]);
          return;
        }
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reads).toEqual([
          { describe: 0, snapshot: 0, sql: 0 },
          { describe: 0, snapshot: 0, sql: 0 },
        ]);
        expect(notices).toHaveBeenCalledExactlyOnceWith({
          sessionKey,
          agentId: "main",
          reason: "patch",
        });
        expectFrame(frames, {
          reason: "update",
          agentId: "main",
          catalogChanged: true,
          ts: expect.any(Number),
        });
        expect(noRead).not.toHaveBeenCalled();
        expect(broadcast.mock.calls[0]?.[2]).toEqual(new Set());
        expect(broadcast.mock.calls[1]?.[2]).toEqual(new Set(["conn-1", "no-read"]));
        expect(broadcast.mock.calls[1]?.[3]).toEqual({ agentId: "main", dropIfSlow: true });
        expect(request).toHaveBeenCalledTimes(initialReads + 1);
      } finally {
        await flushPendingSessionsChangedEvents(context);
        sql.forEach((statement) => statement.mockRestore());
        describe.mockRestore();
        snapshot.mockRestore();
        sessions.dispose();
        lease.revoke();
        detach();
        await connection.mentionInbox.dispose();
        projection.dispose();
        memorySessionActorOwners.closeDatabase({
          agentId: "main",
          path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
        });
        vi.useRealTimers();
      }
    });
  },
);

it.each(["current", "closed", "replaced", "reset"] as const)(
  "checks the %s private owner before a failed settlement read notifies plugins or subscribers",
  async (lifetime) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const agentId = "main";
      const sessionKey = "agent:main:dashboard:incognito-settled";
      const path = resolveIncognitoOpenClawAgentSqlitePath({ agentId, env });
      const write = (lifecycleRevision: string) =>
        replaceSessionEntry(
          { agentId, sessionKey, storePath: path },
          { sessionId: "same-id", lifecycleRevision, updatedAt: 1, incognito: true },
        );
      using cleanup = new DisposableStack();
      cleanup.defer(() => memorySessionActorOwners.closeDatabase({ agentId, path }));
      await write("before");
      const projection = await createSessionRowProjection({ cfg });
      cleanup.defer(() => projection.dispose());
      const original = captureIncognitoEventOwner(cfg, projection, { agentId, key: sessionKey });
      expect(original?.record?.entry?.sessionId).toBe("same-id");
      const connection = createGatewayConnectionState({
        scheduler: createTestGatewayScheduler(),
        bootId: "settlement-proof",
        cfg,
      });
      const detach = connection.attachSessionRowProjection(projection);
      const frames: unknown[] = [];
      const send = (frame: string | Buffer | SerializedGatewayFrame) => {
        frames.push(JSON.parse(frame.toString()));
      };
      connection.clients.add({
        connId: "recipient",
        usesSharedGatewayAuth: false,
        connect: gatewayConnect(["operator.admin"], { id: "test", mode: "test", version: "1" }, 4),
        socket: createInertGatewayTestSocket(send),
      });
      const { lease, notices } = pluginNotices("settlement-proof");
      const broadcast = vi.fn(connection.broadcastToConnIds);
      const handler = createLifecycleEventBroadcastHandler({
        broadcastToConnIds: broadcast,
        sessionEventSubscribers: { getAll: () => new Set(["recipient"]) },
        getSessionRowProjection: () => projection,
      });
      const failure = new Error("synthetic settlement read failed");
      const prepare = vi
        .spyOn(projection, "withPreparedExactRows")
        .mockImplementationOnce(async () => {
          if (lifetime === "closed" || lifetime === "replaced") {
            memorySessionActorOwners.read({ agentId, path })!.closeSession(sessionKey);
          }
          if (lifetime === "replaced" || lifetime === "reset") {
            await write(lifetime === "reset" ? "after" : "before");
          }
          throw failure;
        });
      try {
        const event = { agentId, sessionKey, reason: "agent.input.settled" } as const;
        await expect(handler(event, original)).rejects.toBe(failure);
        expect(prepare).toHaveBeenCalledOnce();
        if (lifetime === "current") {
          expect(notices).toHaveBeenCalledExactlyOnceWith(event);
          expectFrame(frames, { ...event, ts: expect.any(Number) });
          expect(broadcast).toHaveBeenCalledExactlyOnceWith(
            "sessions.changed",
            { ...event, ts: expect.any(Number) },
            new Set(["recipient"]),
            expect.objectContaining({
              dropIfSlow: false,
              prepareSessionProjection: expect.any(Function),
            }),
          );
        } else {
          expect(notices).not.toHaveBeenCalled();
          expect(broadcast).not.toHaveBeenCalled();
          expect(frames).toEqual([]);
        }
      } finally {
        lease.revoke();
        detach();
        await connection.mentionInbox.dispose();
      }
    });
  },
);

it.each(["main", "global"])(
  "keeps fallback plugin notices bound to the configured %s owner",
  async (sessionKey) => {
    const canonicalKey = sessionKey === "main" ? "agent:ops:inbox" : "global";
    const cfg: OpenClawConfig =
      sessionKey === "main"
        ? { session: { mainKey: "inbox" }, agents: { entries: { ops: {} } } }
        : {
            session: { scope: "global", store: "/stores/shared.sqlite" },
            agents: {
              ownership: "explicit",
              defaults: { sessionStore: { agentId: "ops" } },
              entries: { ops: {}, research: {} },
            },
          };
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const projection = createSessionRowProjectionFixture({ cfg, agentId: "ops", store: {} });
      vi.spyOn(projection, "withPreparedExactRows").mockRejectedValue(
        new Error("synthetic preparation failure"),
      );
      const broadcaster = createGatewayBroadcaster({ clients: new GatewayClientRegistry() });
      const broadcast = vi.fn(broadcaster.broadcastToConnIds);
      const { lease, notices } = pluginNotices("fallback-scope");
      const context = {
        ...bindSessionRowProjection({}, () => projection),
        broadcastToConnIds: broadcast,
        getRuntimeConfig: () => cfg,
        getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
      };
      try {
        emitSessionsChanged(context, { sessionKey, reason: "patch" });
        await flushPendingSessionsChangedEvents(context);
        expect(notices).toHaveBeenCalledExactlyOnceWith({
          sessionKey: canonicalKey,
          agentId: "ops",
          reason: "patch",
        });
        expect(broadcast.mock.calls[1]?.slice(1)).toEqual([
          { reason: "update", agentId: "ops", ts: expect.any(Number) },
          new Set(["conn-1"]),
          { agentId: "ops", dropIfSlow: true },
        ]);
        emitSessionsChanged(context, {
          sessionKey: "agent:research:wrong-owner",
          agentId: "ops",
          reason: "patch",
        });
        await flushPendingSessionsChangedEvents(context);
        expect(notices).toHaveBeenCalledOnce();
        expect(broadcast).toHaveBeenCalledTimes(2);
      } finally {
        await flushPendingSessionsChangedEvents(context);
        lease.revoke();
        projection.dispose();
      }
    });
  },
);

it("shares row buffers but preserves each subscriber's input notification cadence", async () => {
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
  const sessionKey = "agent:main:dashboard:reuse-envelope";
  const projection = createSessionRowProjectionFixture({
    cfg,
    agentId: "main",
    store: { [sessionKey]: { sessionId: "reuse-session", updatedAt: 1, label: "Shared" } },
  });
  const connection = createGatewayConnectionState({
    scheduler: createTestGatewayScheduler(),
    bootId: "reuse-proof",
    cfg,
  });
  const detach = connection.attachSessionRowProjection(projection);
  const deliveredA: Array<string | Buffer | SerializedGatewayFrame> = [];
  const deliveredB: Array<string | Buffer | SerializedGatewayFrame> = [];
  const clientA = {
    connId: "conn-a",
    preparedRecipientProfileId: "user-a",
    usesSharedGatewayAuth: false,
    connect: {
      ...gatewayConnect(
        ["operator.admin"],
        { id: "openclaw-control-ui", mode: "ui", version: "1" },
        4,
      ),
      caps: ["session-row-deltas", "chat-input-echo-v1"],
    },
    socket: createInertGatewayTestSocket((frame) => {
      deliveredA.push(frame);
    }),
  } satisfies GatewayWsClient;
  const clientB = {
    connId: "conn-b",
    preparedRecipientProfileId: "user-b",
    usesSharedGatewayAuth: false,
    connect: {
      ...gatewayConnect(
        ["operator.admin"],
        { id: "openclaw-control-ui", mode: "ui", version: "1" },
        4,
      ),
      caps: [],
    },
    socket: createInertGatewayTestSocket((frame) => {
      deliveredB.push(frame);
    }),
  } satisfies GatewayWsClient;
  connection.clients.add(clientA);
  connection.clients.add(clientB);
  const connIds = new Set(["conn-a", "conn-b"]);
  const context = {
    broadcastToConnIds: connection.broadcastToConnIds,
    getRuntimeConfig: () => cfg,
    ...bindSessionRowProjection({}, () => projection),
    getSessionEventSubscriberConnIds: () => connIds,
  };
  const { lease, notices } = pluginNotices("input-notices");
  try {
    // 1. emitSessionsChanged (session-change-event.ts:239)
    const first = "00000000-0000-4000-8000-000000000001";
    const second = "00000000-0000-4000-8000-000000000002";
    const sent = { reason: "send", inputIds: [first] };
    emitSessionsChanged(context, { sessionKey, ...sent });
    await flushPendingSessionsChangedEvents(context);
    expect(deliveredA).toHaveLength(1);
    expect(deliveredB).toHaveLength(1);
    const changeA = deliveredA[0];
    const changeB = deliveredB[0];
    expect(changeA).toBeInstanceOf(SerializedGatewayFrame);
    expect(changeB).toBeInstanceOf(SerializedGatewayFrame);
    expect((changeA as SerializedGatewayFrame).segments[1]).toBe(
      (changeB as SerializedGatewayFrame).segments[1],
    );

    // 2. Fallback broadcastToConnIds without explicit prepareSessionProjection (server-connection-state.ts:190)
    connection.broadcastToConnIds(
      "sessions.changed",
      { sessionKey, agentId: "main", reason: "patch", ts: 2 },
      connIds,
    );
    expect(deliveredA).toHaveLength(2);
    expect(deliveredB).toHaveLength(2);
    const fallbackA = deliveredA[1];
    const fallbackB = deliveredB[1];
    expect(fallbackA).toBeInstanceOf(SerializedGatewayFrame);
    expect(fallbackB).toBeInstanceOf(SerializedGatewayFrame);
    expect((fallbackA as SerializedGatewayFrame).segments[1]).toBe(
      (fallbackB as SerializedGatewayFrame).segments[1],
    );

    setRuntimeConfigSnapshot(cfg);
    const lifecycle = createLifecycleEventBroadcastHandler({
      broadcastToConnIds: connection.broadcastToConnIds,
      sessionEventSubscribers: { getAll: () => connIds },
      getSessionRowProjection: () => projection,
    });
    const queued = { sessionKey, agentId: "main", reason: "agent.input.queued" };
    await Promise.all([first, second, first].map((id) => lifecycle({ ...queued, inputIds: [id] })));
    const decode = (frame: (typeof deliveredA)[number]) => JSON.parse(frame.toString());
    const payloadsOf = (frames: typeof deliveredA) => frames.map((frame) => decode(frame).payload);
    for (const frames of [deliveredA, deliveredB]) {
      const payloads = payloadsOf(frames);
      expect(payloads).toMatchObject([
        sent,
        { reason: "patch" },
        { ...queued, inputIds: [first, second] },
      ]);
      expect(payloads[1]).not.toHaveProperty("inputIds");
      expect(payloads[1]).not.toHaveProperty("inputIdsIncomplete");
    }
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
    const denied = createBroadcastPeer("denied", true, { ...clientA.connect, scopes: [] });
    connection.clients.add(denied.client);
    connIds.add(denied.client.connId);
    const currentSessionId = "reuse-session";
    const patch = { sessionKey, reason: "patch" };
    const settled = { sessionKey, reason: "agent.input.settled" };
    const incomplete = { reason: "send", inputIdsIncomplete: true };
    const staged = { sessionKey, agentId: "main", ...sent };
    const burst = async (...changes: Parameters<typeof emitSessionsChanged>[1][]) => {
      deliveredA.length = 0;
      deliveredB.length = 0;
      notices.mockClear();
      for (const change of [patch, ...changes]) {
        emitSessionsChanged(
          context,
          change,
          change === settled ? { accessChanged: false, rowScope: "runtime" } : undefined,
        );
      }
      await flushPendingSessionsChangedEvents(context);
      expect
        .soft(notices.mock.calls)
        .toMatchObject([[patch], [{ sessionKey, reason: changes.at(-1)?.reason }]]);
    };
    for (const [earlier, latest, echoTail] of [
      [{ ...staged, inputIds: undefined }, settled, [incomplete, settled]],
      [staged, settled, [sent, settled]],
      [settled, staged, [sent]],
    ] as const) {
      const history = Promise.withResolvers<unknown>();
      const requestHandlers = { "chat.history": history.promise };
      const host = makeChatPageHost({ sessionKey, currentSessionId, requestHandlers });
      await burst(earlier, latest);
      for (const frame of deliveredB) {
        handlePageGatewayEvent(host, decode(frame), () => false);
      }
      const load = getChatHistoryLoadState(host);
      history.resolve({ sessionId: currentSessionId, messages: [] });
      expect.soft(payloadsOf(deliveredB)).toMatchObject([patch, latest]);
      expect.soft(payloadsOf(deliveredA)).toMatchObject([patch, ...echoTail]);
      if (load.phase === "in-flight") {
        expect.soft(load.refresh).toBeUndefined();
        await (load.refresh?.promise ?? load.promise);
      }
      expect.soft(getChatHistoryLoadState(host).phase).toBe("committed");
      expect.soft(requestCalls(host.request, "chat.history")).toHaveLength(1);
    }
    const slow = createBroadcastPeer("slow", true, clientA.connect);
    connection.clients.add(slow.client);
    connIds.add(slow.client.connId);
    let buffered = MAX_BUFFERED_BYTES - 1;
    context.broadcastToConnIds = (...args) => {
      const payload = args[1];
      const staging = isRecord(payload) && payload.reason === "send";
      clientB.socket.bufferedAmount = staging ? MAX_BUFFERED_BYTES + 1 : 0;
      slow.socket.bufferedAmount = staging ? buffered : 0;
      connection.broadcastToConnIds(...args);
    };
    await burst(staged, settled, patch);
    expect.soft(payloadsOf(deliveredB)).toMatchObject([patch, patch]);
    const [leading, trailing] = deliveredB.map(decode);
    expect.soft(trailing.seq).toBe(leading.seq + 1);
    expect.soft(slow.frames).toMatchObject([
      { seq: 1, payload: patch },
      { seq: 2, payload: patch },
    ]);
    expect.soft(payloadsOf(deliveredA)).toMatchObject([patch, sent, patch]);
    const update = { reason: "update", agentId: "main", ts: expect.any(Number) };
    const notice = { ...incomplete, sessionKey, agentId: "main", ts: expect.any(Number) };
    buffered = MAX_BUFFERED_BYTES + 1;
    for (const failed of [true, false]) {
      using _ = failed
        ? vi
            .spyOn(projection, "withPreparedExactRows")
            .mockRejectedValue(new Error("Row unavailable"))
        : vi.spyOn(projection, "describe").mockReturnValue(undefined);
      await burst(staged, settled);
      expect.soft(clientB.socket.close).not.toHaveBeenCalled();
      expect.soft(payloadsOf(deliveredB)).toEqual(failed ? [update, update] : []);
      expect.soft(payloadsOf(deliveredA)).toEqual(failed ? [update, notice, update] : [notice]);
    }
    expect.soft(slow.frames.map((frame) => frame.seq)).toEqual([1, 2, 3, 4]);
    expect.soft(slow.socket.close).not.toHaveBeenCalled();
    clientB.socket.bufferedAmount = MAX_BUFFERED_BYTES + 1;
    using _ = vi.spyOn(projection, "capture").mockReturnValue(undefined);
    await lifecycle(queued);
    expect(payloadsOf(deliveredA).at(-1)).toEqual({
      ...queued,
      inputIdsIncomplete: true,
      ts: expect.any(Number),
    });
    expect(clientB.socket.close).not.toHaveBeenCalled();
    expect(denied.frames).toEqual([]);
  } finally {
    lease.revoke();
    vi.unstubAllGlobals();
    clearRuntimeConfigSnapshot();
    await flushPendingSessionsChangedEvents(context);
    detach();
    projection.dispose();
  }
});
