import assert from "node:assert/strict";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { validateChatHistoryParams } from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { seedCanonicalAcpSessionMeta } from "../../acp/runtime/session-meta-fixture.test-support.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import * as sessions from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import * as coldStorageRead from "../../config/sessions/session-cold-storage-read.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureActivePluginRegistrySnapshot } from "../../plugins/runtime.js";
import { changeCanonicalUserChannelIdentity } from "../../state/user-channel-identity-operations.js";
import * as modelAccounts from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileDisplayName } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  activateTestChannelRegistry,
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import { withMentionInbox } from "../mention-inbox.test-support.js";
import { serializeGatewayFrame } from "../serialized-json.js";
import { broadcastFor, createBroadcastPeer } from "../server-broadcast.test-support.js";
import { liveTextDelivery } from "../server-chat-live-text.js";
import {
  createDirectChatContext,
  createHistoryEventHandler,
} from "../server-chat.agent-events.test-helpers.js";
import {
  dispatchProfile,
  gatewayConnect,
  gatewayProfile,
} from "../server/client-fixtures.test-support.js";
import { readSessionMessageByIdAsync } from "../session-transcript-readers.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import * as historyDelta from "./chat-history-delta.js";
import {
  seedHistorySession as seedSession,
  expectHistorySuccess as expectSuccess,
  expectHistoryFailure as expectFailure,
  requestHistory,
} from "./chat-history-fixtures.test-support.js";
import * as historyPages from "./chat-history-pages.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import * as metadataCases from "./chat-metadata-ownership.test-support.js";
import { connectChatMetadataAccount } from "./chat-metadata-runtime.test-support.js";
import {
  captureRpcTargetForTest,
  registerActiveRpcSourceForTest,
} from "./rpc-source-fixtures.test-support.js";
import { identifiedClient } from "./sessions-read-cache.test-support.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

async function withHistoryState(run: () => Promise<void>) {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    await run();
  });
}

function adminClient(id: string) {
  const client = identifiedClient(id);
  client.connect.scopes = ["operator.admin"];
  return client;
}

function appendText(
  scope: Parameters<typeof sessions.appendTranscriptMessage>[0],
  content: string,
  timestamp: number,
  role: "user" | "assistant" = "user",
  eventId?: string,
) {
  return sessions.appendTranscriptMessage(scope, {
    eventId,
    message: { role, content, timestamp },
  });
}

function historyCase(run: (method: string) => Promise<void>) {
  return (method: string) => withHistoryState(() => run(method));
}

function createPersonalMetadataFixture() {
  const owner = ensureProfileForEmail("metadata-owner@example.test");
  const authProfileId = connectChatMetadataAccount(owner.id);
  const client: NonNullable<GatewayRequestHandlerOptions["client"]> & { connId: string } = {
    connId: "metadata-owner-connection",
    connect: gatewayConnect(["operator.read"]),
    authenticatedUserProfile: gatewayProfile(owner.id, owner.displayName, owner.updatedAt),
  };
  const config = {
    gateway: {
      roles: {
        default: "reader",
        definitions: {
          reader: { agents: "*", scopes: ["operator.read"], sessions: { others: "none" } },
        },
      },
    },
  } satisfies OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  const clients = new Set([client]);
  const metadata = { models: [], swarmEnabled: false };
  const readChatMetadata = vi.fn<GatewayRequestContext["readChatMetadata"]>(async () => metadata);
  const context = createDirectChatContext({
    getRuntimeConfig: () => config,
    readChatMetadata,
    getClientConnIds: (filter) =>
      new Set(clients.has(client) && (!filter || filter(client)) ? [client.connId] : []),
  });
  const request = (
    params: Record<string, unknown>,
    overrides: Partial<Pick<GatewayRequestHandlerOptions, "client" | "signal">> = {},
  ) =>
    requestHistory(
      "chat.metadata",
      params,
      context,
      overrides.client === undefined ? client : overrides.client,
      undefined,
      false,
      overrides.signal,
    );
  return { owner, authProfileId, client, clients, config, metadata, readChatMetadata, request };
}

it("serves notices to browser and native UI through worker history, startup, delta, and exact hydration", () =>
  withHistoryState(async () => {
    const scope = await seedSession("plugin-steering");
    const guidance = "Keep the change small.";
    const plugin = { pluginId: "reviewer", pluginName: "Reviewer" };
    const visibleNote = { display: true, content: [{ type: "text", text: guidance }] };
    await sessions.appendTranscriptMessage(scope, {
      eventId: "question",
      now: 1,
      message: { role: "user", content: "Question" },
    });
    const context = await createHistoryReadContext();
    const client = adminClient("steering-reader");
    const request = async (method: string, params: Record<string, unknown> = {}) =>
      expectSuccess(
        await requestHistory(
          method,
          { sessionKey: scope.sessionKey, ...params },
          context,
          client,
          undefined,
          true,
        ),
      );
    const cursor = (await request("chat.history")).deltaCursor;
    expect(typeof cursor).toBe("string");
    await sessions.appendTranscriptMessage(scope, {
      eventId: "plugin-note",
      now: 2,
      message: {
        role: "user",
        display: false,
        content: `Private model prefix\n\n${guidance}`,
        provenance: { kind: "internal_system", sourceTool: "plugin:reviewer" },
        __openclaw: { pluginSteering: { ...plugin, displayText: guidance } },
      },
    });
    await sessions.appendTranscriptMessage(scope, {
      eventId: "hidden-exec",
      now: 3,
      message: {
        role: "user",
        display: false,
        content: "Private exec output",
        provenance: { kind: "internal_system", sourceTool: "exec" },
      },
    });
    for (const [id, mode, visible] of [
      [GATEWAY_CLIENT_IDS.CONTROL_UI, "webchat", true],
      [GATEWAY_CLIENT_IDS.MACOS_APP, "ui", true],
      [GATEWAY_CLIENT_IDS.LINUX_APP, "ui", true],
      [GATEWAY_CLIENT_IDS.IOS_APP, "ui", true],
      [GATEWAY_CLIENT_IDS.ANDROID_APP, "ui", true],
      [GATEWAY_CLIENT_IDS.ANDROID_APP, "node", false],
      [GATEWAY_CLIENT_IDS.TUI, "webchat", false],
    ] as const) {
      client.connect.client = { ...client.connect.client, id, mode };
      for (const method of ["chat.history", "chat.startup"]) {
        const response = await request(method);
        expect(response.messages).toHaveLength(visible ? 2 : 1);
        if (visible) {
          expect(response.messages).toContainEqual(
            expect.objectContaining({
              ...visibleNote,
              __openclaw: expect.objectContaining({
                pluginSteering: expect.objectContaining(plugin),
              }),
            }),
          );
        }
      }
      const delta = await request("chat.history", { cursor });
      expect(delta.kind).toBe("delta");
      expect(delta.messages).toHaveLength(visible ? 1 : 0);
      const exact = await request("chat.message.get", { messageId: "plugin-note" });
      expect(exact.ok).toBe(visible);
      if (visible) {
        expect(exact.message).toMatchObject(visibleNote);
      }
    }
  }));

it("chat.history reports the session agent's own verboseDefault", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
    const cfg = {
      agents: {
        defaults: { verboseDefault: "off" },
        entries: { main: {}, ops: { verboseDefault: "full" } },
      },
    } satisfies OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const context = await createHistoryReadContext({ getRuntimeConfig: () => cfg });
    const client = { connect: { scopes: ["operator.admin"] } } as never;
    for (const [agentId, expected] of [
      ["ops", "full"],
      ["main", "off"],
    ] as const) {
      const scope = { agentId, sessionKey: `agent:${agentId}:main`, sessionId: `${agentId}-main` };
      await sessions.upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const payload = expectSuccess(
        await requestHistory("chat.history", { sessionKey: scope.sessionKey }, context, client),
      );
      expect(payload.verboseLevel).toBe(expected);
      expect(payload.sessionInfo).toMatchObject({ verboseLevel: expected });
    }
  }));

it.each(["chat.history", "chat.startup"] as const)(
  "%s projects unbound canonical ACP metadata without host ACP reads",
  historyCase(async (method) => {
    const sessionKey = "agent:main:acp:unbound-history";
    seedCanonicalAcpSessionMeta({
      sessionKey,
      meta: {
        backend: "acpx",
        agent: "main",
        runtimeSessionName: "unbound-history",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    });
    const context = await createHistoryReadContext();
    const client = adminClient("unbound-history-operator");
    const respond = vi.fn<RespondFn>();
    const hostSql = observeHostDataSql();
    try {
      await requestHistory(method, { sessionKey }, context, client, respond);
      const info = asOptionalRecord(expectSuccess(respond).sessionInfo);
      assert(info, "session info");
      expect(info.runtimeSelectionLocked).toBe(true);
      expect(info.agentRuntime).toEqual({
        id: "acpx",
        source: "session-key",
        cloudPlacementSupported: false,
        devicePlacementSupported: false,
      });
      expect(hostSql.queries.filter((sql) => /\bacp_sessions\b/i.test(sql))).toEqual([]);
    } finally {
      hostSql.restore();
    }
  }),
);

it.each(["chat.history", "chat.startup"] as const)(
  "%s carries current caller sharing controls on sessionInfo",
  historyCase(async (method) => {
    const scope = { agentId: "main", sessionKey: "agent:main:sharing-history" };
    await sessions.upsertSessionEntryCore(scope, {
      sessionId: "sharing-history",
      updatedAt: Date.now(),
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: "owner" },
    });
    for (const role of ["owner", "admin", "viewer"] as const) {
      const client = identifiedClient(role);
      if (role === "admin") {
        client.connect.scopes = ["operator.admin"];
      }
      const respond = await requestHistory(method, scope, await createHistoryReadContext(), client);
      expect(expectSuccess(respond).sessionInfo).toMatchObject({
        sessionId: "sharing-history",
        sharingRole: role,
        visibility: "read-only",
      });
    }
  }),
);

it.each(["chat.history", "chat.startup"] as const)(
  "%s refreshes sharing after startup work and rejects a replaced session",
  historyCase(async (method) => {
    const scope = { agentId: "main", sessionKey: "agent:main:sharing-history-race" };
    await sessions.upsertSessionEntryCore(scope, {
      sessionId: "sharing-history-race",
      updatedAt: Date.now(),
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "owner" },
    });
    const client = adminClient("viewer");
    const readChatStartupProjection = vi.fn(async () => {
      client.connect.scopes = ["operator.read", "operator.write"];
      await sessions.patchSessionEntryCore(scope, () => ({ visibility: "read-only" }));
      return undefined;
    });
    const context = await createHistoryReadContext({ readChatStartupProjection });
    const call = () => requestHistory(method, scope, context, client);
    expect(expectSuccess(await call()).sessionInfo).toMatchObject({
      sharingRole: "viewer",
      visibility: "read-only",
    });
    readChatStartupProjection.mockImplementationOnce(async () => {
      await sessions.patchSessionEntryCore(scope, () => ({ visibility: "draft" }));
      return undefined;
    });
    expectFailure(await call(), "INVALID_REQUEST");
    await sessions.patchSessionEntryCore(scope, () => ({ visibility: "read-only" }));
    readChatStartupProjection.mockImplementationOnce(async () => {
      await sessions.patchSessionEntryCore(scope, () => ({ sessionId: "replacement-history" }));
      return undefined;
    });
    expectFailure(await call(), "UNAVAILABLE", true);
  }),
);

it.each([
  { method: "chat.history", change: "revocation", code: "INVALID_REQUEST" },
  { method: "chat.startup", change: "revocation", code: "INVALID_REQUEST" },
  { method: "chat.history", change: "replacement", code: "UNAVAILABLE" },
  { method: "chat.startup", change: "replacement", code: "UNAVAILABLE" },
  { method: "chat.history", change: "reset", code: "UNAVAILABLE" },
  { method: "chat.startup", change: "reset", code: "UNAVAILABLE" },
  { method: "chat.history", change: "sharing metadata", code: "UNAVAILABLE" },
  { method: "chat.startup", change: "sharing metadata", code: "UNAVAILABLE" },
] as const)(
  "$method rejects a delta after $change during transcript restoration",
  ({ method, change, code }) =>
    withHistoryState(async () => {
      const scope = await seedSession("delta-publication", {
        lifecycleRevision: "before-reset",
        sessionStartedAt: 1,
        updatedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: "owner" },
      });
      await appendText(scope, "before cursor", 1);
      const client = identifiedClient("viewer");
      const context = await createHistoryReadContext();
      const call = (cursor?: string) =>
        requestHistory(
          method,
          { sessionKey: scope.sessionKey, ...(cursor ? { cursor } : {}) },
          context,
          client,
        );
      const initial = await call();
      const initialResponse = expectSuccess(initial);
      expect(initialResponse).toMatchObject({
        sessionInfo: { sessionId: scope.sessionId, lifecycleRevision: "before-reset" },
      });
      const cursor = initialResponse.deltaCursor;
      assert(typeof cursor === "string", "expected initial delta cursor");
      await appendText(scope, "private delta content", 2, "assistant");
      const entered = createDeferred();
      const release = createDeferred();
      const read = coldStorageRead.readRestoredSessionTranscript;
      using readSpy = vi.spyOn(coldStorageRead, "readRestoredSessionTranscript");
      readSpy.mockImplementationOnce(async function delayedRead<T>(
        readScope: sessions.SessionTranscriptReadScope,
        readSnapshot: () => T,
      ): Promise<T> {
        const result = await read(readScope, readSnapshot);
        entered.resolve();
        await release.promise;
        return result;
      });
      const pending = call(cursor);
      try {
        await Promise.race([entered.promise, pending]);
        expect(readSpy).toHaveBeenCalledOnce();
        await sessions.patchSessionEntryCore(scope, () =>
          change === "replacement"
            ? { sessionId: "replacement" }
            : change === "reset"
              ? { lifecycleRevision: "after-reset", sessionStartedAt: 3 }
              : { visibility: change === "revocation" ? "draft" : "read-only" },
        );
      } finally {
        release.resolve();
        await pending;
      }
      const respond = await pending;
      expectFailure(respond, code, code === "UNAVAILABLE");
      expect(JSON.stringify(respond.mock.calls)).not.toContain("private delta content");
      if (change === "reset") {
        // A reset can retain the physical transcript ID while invalidating cached full messages.
        expect(expectSuccess(await call()).sessionInfo).toMatchObject({
          sessionId: scope.sessionId,
          lifecycleRevision: "after-reset",
        });
      }
    }),
);

it.each([
  { inputRunIds: Array.from({ length: 51 }, (_, index) => `run-${index}`) },
  { inputRunIds: ["r".repeat(257)] },
])("rejects oversized receipt queries before reading session state", async ({ inputRunIds }) => {
  const respond = await requestHistory(
    "chat.history",
    { sessionKey: "main", inputRunIds },
    createDirectChatContext(),
  );
  expectFailure(respond, "INVALID_REQUEST");
});

it.each(["chat.history", "chat.startup"] as const)(
  "%s projects fresh owned session state without another preparation copy",
  historyCase(async (method) => {
    const now = Date.now();
    const childScope = { agentId: "main", sessionKey: "agent:main:subagent:history-child" };
    const toolOverrides = { mcpToolsDeny: { synthetic: ["blocked"] } };
    const skillsSnapshot = { prompt: "history unused saved prompt", skills: [] };
    const scope = await seedSession("history-owned", {
      updatedAt: now,
      thinkingLevel: "high",
      toolOverrides,
      skillsSnapshot,
    });
    await sessions.upsertSessionEntryCore(childScope, {
      sessionId: "history-child",
      updatedAt: now,
      parentSessionKey: scope.sessionKey,
      spawnedBy: scope.sessionKey,
      skillsSnapshot,
    });
    const context = await createHistoryReadContext();
    const call = async () => {
      const respond = vi.fn<RespondFn>();
      await requestHistory(method, { sessionKey: scope.sessionKey }, context, null, respond);
      return expectSuccess(respond);
    };

    const first = await call();
    expect(first).toMatchObject({ thinkingLevel: "high", toolOverrides });
    expect(first.sessionInfo).toMatchObject({ childSessions: [childScope.sessionKey] });
    const deniedTools = asOptionalRecord(
      asOptionalRecord(first.toolOverrides)?.mcpToolsDeny,
    )?.synthetic;
    assert(Array.isArray(deniedTools), "expected nested denied tool array");
    deniedTools.push("response-only");
    expect(toolOverrides.mcpToolsDeny.synthetic).toEqual(["blocked"]);
    expect((await call()).toolOverrides).toEqual(toolOverrides);

    await sessions.updateSessionEntry(scope, () => ({ thinkingLevel: "low", updatedAt: now + 1 }));
    await sessions.updateSessionEntry(childScope, () => ({
      parentSessionKey: "agent:main:other-parent",
      spawnedBy: "agent:main:other-parent",
      updatedAt: now + 1,
    }));
    const fresh = await call();
    expect(fresh).toMatchObject({ thinkingLevel: "low", toolOverrides });
    expect(asOptionalRecord(fresh.sessionInfo)?.childSessions).toBeUndefined();
    expect(first.thinkingLevel).toBe("high");
  }),
);

it.each([
  "restarted Gateway",
  "ahead of the frontier",
  "compacted session",
  "replaced transcript",
  "branch change after 200 appends",
])("requires an authoritative replacement after %s", (scenario) =>
  withHistoryState(async () => {
    const scope = await seedSession("invalid-resume");
    await appendText(scope, "Cached row", 1, "user", "cached");
    const context = await createHistoryReadContext();
    const capable = identifiedClient("replacement-reader");
    capable.connect.caps = ["chat-history-replace-window"];
    const request = async (cursor?: string, client = capable) =>
      expectSuccess(
        await requestHistory(
          "chat.startup",
          { sessionKey: scope.sessionKey, cursor },
          context,
          client,
        ),
      );
    const { deltaCursor } = await request();
    assert(typeof deltaCursor === "string");
    expect(await request(deltaCursor)).toMatchObject({ kind: "delta", messages: [] });
    const separator = deltaCursor.lastIndexOf(":");
    const raw = JSON.parse(Buffer.from(deltaCursor.slice(separator + 1), "base64url").toString());
    let cursor = deltaCursor;
    if (scenario === "restarted Gateway") {
      cursor =
        "chat-delta:00000000-0000-4000-8000-000000000000:" + deltaCursor.slice(separator + 1);
    } else if (scenario === "ahead of the frontier") {
      cursor =
        deltaCursor.slice(0, separator + 1) +
        Buffer.from(JSON.stringify({ ...raw, lastSeq: raw.lastSeq + 100 })).toString("base64url");
    } else if (scenario === "compacted session") {
      await sessions.appendTranscriptEvent(scope, {
        type: "compaction",
        id: "compact",
        parentId: "cached",
        summary: "Summary",
        firstKeptEntryId: "cached",
        tokensBefore: 100,
      });
    } else if (scenario === "branch change after 200 appends") {
      for (let i = 0; i < 200; i++) {
        await appendText(scope, "Missed row", i + 2, "assistant", `missed-${i}`);
      }
      await sessions.appendTranscriptEvent(scope, {
        type: "leaf",
        id: "branch-change",
        parentId: "missed-199",
        targetId: "cached",
      });
    } else {
      await replaceTranscriptEvents(scope, []);
    }
    if (scenario === "restarted Gateway" || scenario === "compacted session") {
      expect(await request(cursor, identifiedClient("replacement-reader"))).toEqual({
        kind: "reset",
      });
    }
    expect(await request(cursor)).toEqual({ kind: "reset", replaceWindow: true });
  }),
);

it.each(["", "First words."])(
  "publishes a run that starts during a cursor read (text %j)",
  (text) =>
    withHistoryState(async () => {
      const scope = await seedSession("history-start");
      await appendText(scope, "Question", 1);
      const context = await createHistoryReadContext();
      const request = async (cursor?: string) =>
        expectSuccess(
          await requestHistory("chat.history", { sessionKey: scope.sessionKey, cursor }, context),
        );
      const { deltaCursor } = await request();
      assert(typeof deltaCursor === "string");
      const runId = "starting";
      const readDelta = historyDelta.readChatHistoryDelta;
      using read = vi
        .spyOn(historyDelta, "readChatHistoryDelta")
        .mockImplementationOnce(async (...args) => {
          await registerActiveRpcSourceForTest(
            runId,
            { controlUiVisible: true },
            { ...scope, storeScope: captureRpcTargetForTest(scope).storeScope },
          );
          if (text) {
            context.chatRunState.updateBuffer(runId, { itemId: "first", text });
          }
          return readDelta(...args);
        });
      expect(await request(deltaCursor)).toMatchObject({
        kind: "delta",
        sessionInfo: { hasActiveRun: true, activeRunIds: [runId] },
        inFlightRun: { runId, text },
      });
      expect(read).toHaveBeenCalledTimes(1);
    }),
);

it("hands live tool events only to the replacement that resumes its own chat-send run", () =>
  withHistoryState(async () => {
    const scope = await seedSession("tool-recovery");
    const runId = "active-chat-send";
    const owner = GATEWAY_OWNER_PROFILE_ID;
    const other = ensureProfileForEmail("other-reader@example.test").id;
    const device = "acp-device";
    const readers = [
      ["ordinary", owner, device, true, undefined],
      ["wrong-run", owner, device, true, runId + "-other"],
      ["wrong-device", owner, "other-device", true, runId],
      ["wrong-profile", other, device, true, runId],
      ["no-profile", undefined, device, true, runId],
      ["no-cap", owner, device, false, runId],
      ["replacement", owner, device, true, runId],
    ] as const;
    const peers = readers.map(([connId, profileId, id, toolCap, resumeToolEventsForRun]) => {
      const peer = createBroadcastPeer(connId, true, {
        ...gatewayConnect(["operator.admin"], { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli" }),
        device: { id, publicKey: "key", signature: "signature", signedAt: 1, nonce: "nonce" },
        caps: toolCap ? [GATEWAY_CLIENT_CAPS.TOOL_EVENTS] : [],
      });
      peer.client.authenticatedUserProfile = profileId ? dispatchProfile(profileId) : undefined;
      peer.client.internal = { authenticatedOperator: true };
      return Object.assign(peer, { resumeToolEventsForRun });
    });
    const { broadcastToConnIds } = broadcastFor(peers);
    const context = await createHistoryReadContext({ broadcastToConnIds });
    context.registerToolEventRecipient = context.chatRunState.toolEventRecipients.add;
    const admitted = createTestOperatorAuthority({ profileId: owner, scopes: [] });
    const source = await registerActiveRpcSourceForTest(
      runId,
      {
        kind: "chat-send",
        requester: { connectionId: "disconnected", deviceId: device },
        admittedOperatorAuthority: admitted,
        initiatingPersonalOperator: admitted,
      },
      { ...scope, storeScope: captureRpcTargetForTest(scope).storeScope },
    );
    context.chatRunState.registry.add(runId, { sessionKey: scope.sessionKey, clientRunId: runId });
    const handler = await createHistoryEventHandler(context);
    try {
      for (const { client, resumeToolEventsForRun } of peers) {
        const plain = { sessionKey: scope.sessionKey };
        const resume = { ...plain, resumeToolEventsForRun };
        // An older Gateway gets the same plain history read as the bridge's compatibility path.
        const params = resumeToolEventsForRun && validateChatHistoryParams(resume) ? resume : plain;
        const response = await requestHistory("chat.history", params, context, client);
        expect(expectSuccess(response).inFlightRun).toMatchObject({ runId });
      }
      await handler({
        runId,
        seq: 1,
        ts: 1,
        stream: "tool",
        data: { phase: "start", name: "read", toolCallId: "after-snapshot" },
      });
      const deliveries = peers.flatMap(({ client, frames }) =>
        frames
          .filter((frame) => frame.event === "agent")
          .map(({ payload }) => [client.connId, payload]),
      );
      expect(deliveries).toMatchObject([
        ["replacement", { runId, stream: "tool", data: { toolCallId: "after-snapshot" } }],
      ]);
      const { client, frames } = expectDefined(peers.at(-1), "replacement");
      context.chatRunState.toolEventRecipients.removeConnection(client.connId);
      expectDefined(source.input.claim?.operation, "live operation").updateSessionId(
        "next-transcript",
      );
      const response = await requestHistory(
        "chat.history",
        { sessionKey: scope.sessionKey, resumeToolEventsForRun: runId },
        context,
        client,
      );
      expect(expectSuccess(response).inFlightRun).toMatchObject({ runId });
      await handler({
        runId,
        seq: 2,
        ts: 2,
        stream: "tool",
        data: { phase: "result", name: "read", toolCallId: "after-snapshot" },
      });
      expect(frames.filter((frame) => frame.event === "agent")).toHaveLength(1);
    } finally {
      await handler.dispose();
      context.chatRunState.clear();
    }
  }));

it.each(["delta", "tail"] as const)(
  "%s pairs committed history with only the remaining live occurrences when a read crosses a commit",
  (kind) =>
    withHistoryState(async () => {
      const scope = await seedSession("history-live-cut");
      await appendText(scope, "Question", 1);
      const reader = createBroadcastPeer(
        "history-reader",
        false,
        gatewayConnect(["operator.read"]),
      );
      const other = createBroadcastPeer("other");
      const { broadcast, captureChatHistoryEventSeq } = broadcastFor([reader, other]);
      const context = {
        ...(await createHistoryReadContext()),
        captureChatHistoryEventSeq,
      };
      const request = async (params: Record<string, unknown> = {}) =>
        expectSuccess(
          await requestHistory(
            "chat.history",
            { sessionKey: scope.sessionKey, ...params },
            context,
            reader.client,
          ),
        );
      const { deltaCursor } = await request();
      assert(typeof deltaCursor === "string", "expected initial delta cursor");
      const runId = "queued-reply";
      const registration = registerChatAbortController({
        ...scope,
        target: captureRpcTargetForTest(scope),
        runId,
        timeoutMs: 60_000,
      });
      const release = await claimRpcSourceForTest(expectDefined(registration.entry, "chat source"));
      const handler = await createHistoryEventHandler(context);
      const published = createDeferred<boolean>();
      const text = "Ready for review.";
      try {
        const state = context.chatRunState;
        state.registry.add(runId, { sessionKey: scope.sessionKey, clientRunId: runId });
        state.updateBuffer(runId, { itemId: "first", text });
        state.updateBuffer(runId, { itemId: "second", text });
        broadcast("tick", {});
        broadcast(
          "chat",
          { runId, deltaText: text },
          {
            liveText: liveTextDelivery(state, runId, {
              key: "chat",
              merge: (_previous, next) => next,
            }),
          },
        );
        const commitFirst = async () => {
          const { message, messageId } = await sessions.appendTranscriptMessage(scope, {
            eventId: "saved-first",
            message: {
              role: "assistant",
              content: [{ type: "text", text }],
              stopReason: "stop",
              __openclaw: { runId },
            },
          });
          handler.retireTranscript(
            { ...scope, message, messageId, assistantItemIds: ["first"] },
            published.promise,
          );
        };
        const readDelta = historyDelta.readChatHistoryDelta;
        const readPage = historyPages.readChatHistoryPage;
        using delta = vi.spyOn(historyDelta, "readChatHistoryDelta");
        using page = vi.spyOn(historyPages, "readChatHistoryPage");
        if (kind === "delta") {
          // The old snapshot still contains both occurrences, but the delta now owns the first.
          delta.mockImplementationOnce(async (...args) => {
            await commitFirst();
            return readDelta(...args);
          });
        } else {
          // Inverse cut: this page lacks the row, but the live buffer no longer contains it.
          page.mockImplementationOnce(async (...args) => {
            const result = await readPage(...args);
            await commitFirst();
            return result;
          });
        }
        const response = await request(kind === "delta" ? { cursor: deltaCursor } : {});
        const saved = {
          role: "assistant",
          content: [{ type: "text", text }],
          __openclaw: { id: "saved-first", runId },
        };
        expect(response).toMatchObject({
          messages: kind === "delta" ? [{ message: saved }] : [{ role: "user" }, saved],
          inFlightRun: { runId, text, textThroughEventSeq: 2 },
        });
        expect(reader.frames.at(-1)).toMatchObject({
          seq: 2,
          event: "chat",
          payload: { deltaText: text },
        });
        expect(other.frames).toHaveLength(1);
      } finally {
        published.resolve(true);
        release();
        registration.cleanup();
        await handler.dispose();
        context.chatRunState.clear();
      }
    }),
);

it.each(["chat.history", "chat.startup"] as const)(
  "%s reuses measured history bytes while preserving the recovery boundary",
  historyCase(async (method) => {
    const scope = await seedSession("history-bytes");
    const marker = "history-byte-fixture";
    for (let index = 0; index < 12; index++) {
      await appendText(
        scope,
        `${marker}-${index}: ${'漢字\n"\\'.repeat(100)}`,
        index + 1,
        index % 2 === 0 ? "user" : "assistant",
      );
    }
    const context = await createHistoryReadContext();
    const call = async (params: Record<string, unknown> = {}, wire = false) => {
      let json: string | undefined;
      const respond = vi.fn<RespondFn>();
      if (wire) {
        respond.mockImplementation((ok, payload, error) => {
          json = serializeGatewayFrame({
            type: "res",
            id: "history-test",
            ok,
            payload,
            error,
          }).toString();
        });
      }
      await requestHistory(
        method,
        { sessionKey: scope.sessionKey, ...params },
        context,
        null,
        respond,
        false,
        undefined,
        wire,
      );
      const payload = expectSuccess(respond);
      if (json !== undefined) {
        expect(json).toBe(JSON.stringify({ type: "res", id: "history-test", ok: true, payload }));
        return JSON.parse(json).payload as typeof payload;
      }
      return payload;
    };
    const inactive = await call();
    expect(inactive.messages).toHaveLength(12);
    expect(inactive.inFlightRun).toBeUndefined();
    const historyJson = JSON.stringify(inactive.messages);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const registration = registerChatAbortController({
      target: captureRpcTargetForTest(scope),
      runId: "run-history-bytes",
      ...scope,
      timeoutMs: 60_000,
    });
    assert(registration.entry, "history source");
    const releaseSource = await claimRpcSourceForTest(registration.entry);
    const run = context.chatRunState.getOrCreate("run-history-bytes");
    run.buffer = 'partial 雪🦞\n"\\\ud800 '.repeat(1_000);
    run.planSnapshot = { steps: [{ step: "Read history", status: "in_progress" }] };
    const expected = {
      runId: "run-history-bytes",
      text: run.buffer,
      startedAt: 1_000,
      plan: run.planSnapshot,
    };
    const exactBytes = Buffer.byteLength(historyJson) + Buffer.byteLength(JSON.stringify(expected));
    clock.mockReturnValue(1_800_000_000_000);
    try {
      const bounded = await call({ maxBytes: exactBytes - 1 }, true);
      expect(bounded.messages).toEqual(inactive.messages);
      expect(bounded.inFlightRun).toEqual({ ...expected, text: "" });
      const exact = await call({ maxBytes: exactBytes });
      expect(exact.messages).toEqual(inactive.messages);
      expect(exact.inFlightRun).toEqual(expected);
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        const wire = await call({ maxBytes: exactBytes }, true);
        const snapshotWalks = stringify.mock.calls.filter(([value]) => {
          const record = asOptionalRecord(value);
          return (
            record?.runId === expected.runId ||
            asOptionalRecord(record?.inFlightRun)?.runId === expected.runId
          );
        });
        expect(snapshotWalks).toHaveLength(1);
        expect(wire).toEqual(exact);
      } finally {
        stringify.mockRestore();
      }
      const delta = await call({ cursor: exact.deltaCursor, maxBytes: exactBytes }, true);
      expect(delta).toMatchObject({ kind: "delta", messages: [], inFlightRun: expected });
      await appendText(scope, `${marker}: ${'漢字\n"\\🤖'.repeat(100)}`, 13, "user", "delta-user");
      await sessions.appendTranscriptMessage(scope, {
        eventId: "delta-tool",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "read-delta", name: "read", arguments: {} }],
          timestamp: 14,
        },
      });
      const appended = await call({ cursor: exact.deltaCursor });
      expect(appended).toMatchObject({
        kind: "delta",
        messages: [{ messageId: "delta-user" }, { messageId: "delta-tool" }],
        activity: [{ messageId: "delta-tool" }],
        inFlightRun: expected,
      });
      const deltaBytes =
        Buffer.byteLength(JSON.stringify(appended.messages)) +
        Buffer.byteLength(JSON.stringify({ activity: appended.activity })) -
        1 +
        Buffer.byteLength(JSON.stringify(expected));
      for (const extraBytes of [0, -1]) {
        const page = await call(
          { cursor: exact.deltaCursor, maxBytes: deltaBytes + extraBytes },
          true,
        );
        expect(page.messages).toEqual(appended.messages);
        expect(page.activity).toEqual(appended.activity);
        expect(page.inFlightRun).toEqual(extraBytes === 0 ? expected : { ...expected, text: "" });
        expect(page).not.toHaveProperty("messagesBytes");
        expect(page).not.toHaveProperty("activityBytes");
      }
      expect(delta).not.toHaveProperty("messagesBytes");
      expect(delta).not.toHaveProperty("activityBytes");
      expect(JSON.stringify(inactive.messages)).toBe(historyJson);
    } finally {
      clock.mockRestore();
      releaseSource();
      registration.cleanup();
      context.chatRunState.clearRun("run-history-bytes");
    }
    const completed = await call();
    expect(completed.messages).toHaveLength(14);
    assert(Array.isArray(completed.messages), "Expected completed history messages");
    expect(completed.messages.slice(0, 12)).toEqual(inactive.messages);
    expect(completed.inFlightRun).toBeUndefined();
  }),
);

it("previews a retained personal account with read scope without changing its cleared default", () =>
  withOpenClawTestState({ layout: "state-only", prepareProfileCatalog: true }, async () => {
    const { owner, authProfileId, metadata, readChatMetadata, request } =
      createPersonalMetadataFixture();
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    modelAccounts.clearUserProfileAuthLink({ profileId: owner.id, provider: "openai" });
    const before = modelAccounts.readUserModelAuthProfile(authProfileId);

    const respond = await request({ agentId: "main", authProfileId });

    expect(respond).toHaveBeenCalledWith(true, metadata);
    expect(readChatMetadata.mock.lastCall?.[0]).toMatchObject({
      agentId: "main",
      requesterProfileId: owner.id,
      draftAccountSelection: { owner: owner.id, authProfileId },
    });
    expect(modelAccounts.listUserProfileAuthLinks(owner.id)).toEqual([]);
    expect(modelAccounts.readUserModelAuthProfile(authProfileId)).toEqual(before);
  }));

metadataCases.registerMetadataCallerCases(createPersonalMetadataFixture);

metadataCases.registerMetadataRevocationCases(createPersonalMetadataFixture);

it("reads the persisted session profile without contaminating neutral agent metadata", () =>
  withHistoryState(async () => {
    const sessionKey = "agent:main:locked";
    await seedSession("locked", {
      authProfileOverride: "test:locked",
      authProfileOverrideSource: "user",
    });
    const readChatMetadata = vi.fn<GatewayRequestContext["readChatMetadata"]>(async () => ({
      commands: [],
      models: [],
      swarmEnabled: false,
    }));
    const respond = vi.fn<RespondFn>();
    const context = createDirectChatContext({ readChatMetadata });
    const call = (params: Record<string, unknown>) =>
      requestHistory("chat.metadata", params, context, null, respond);
    for (const params of [{ agentId: "   ", sessionKey }, { agentId: "main" }]) {
      await call(params);
    }
    const saved = readChatMetadata.mock.calls[0]?.[0];
    expect(saved).toMatchObject({
      agentId: "main",
      sessionKey,
      sessionEntry: { authProfileOverride: "test:locked", authProfileOverrideSource: "user" },
    });
    const neutral = expectDefined(readChatMetadata.mock.calls[1]?.[0], "neutral metadata read");
    expect(neutral).toMatchObject({ agentId: "main", requesterProfileId: undefined });
    expect(neutral).not.toHaveProperty("sessionEntry");
    expect(neutral).not.toHaveProperty("draftAccountSelection");
    expect(neutral.isCurrent?.()).toBe(true);
    expectDefined(neutral.assertCurrent, "neutral metadata authority check")();
    expect(respond).toHaveBeenCalledTimes(2);
    readChatMetadata.mockClear();
    await call({ agentId: "other", sessionKey });
    expect(readChatMetadata).not.toHaveBeenCalled();
    expect(respond).toHaveBeenLastCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  }));

it("returns a typed selection error for an ownerless explicit fleet", async () => {
  const config: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
  };
  const readChatMetadata = vi.fn();
  const respond = await requestHistory(
    "chat.metadata",
    {},
    createDirectChatContext({ getRuntimeConfig: () => config, readChatMetadata }),
  );

  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: "INVALID_REQUEST",
      message: expect.stringContaining("has no explicit owner"),
    }),
  );
  expect(readChatMetadata).not.toHaveBeenCalled();
});

it("projects manually linked Slack mentions for the captured account without rewriting stored text", async () => {
  await withMentionInbox(async (fixture) => {
    const { alice, bob: profile, aliceClient, bobClient, inbox } = fixture;
    const registry = expectDefined(
      captureActivePluginRegistrySnapshot().activeRegistry,
      "test plugin registry",
    );
    registry.channels = registry.channels.filter((entry) => entry.plugin.id !== "slack");
    registry.channelSetups = registry.channelSetups.filter((entry) => entry.plugin.id !== "slack");
    // Keep the Gateway contract test independent of extension runtime graphs;
    // the browser test exercises the real Slack parser and registration.
    const tokens = [
      {
        token: "<@U1111111111> (Slack Alice)",
        senderId: "u1111111111",
        fallbackLabel: "Slack Alice",
      },
      { token: "<@U2222222222> (Roboclaw)", senderId: "u2222222222", fallbackLabel: "Roboclaw" },
      { token: "<@U3333333333>", senderId: "u3333333333", fallbackLabel: undefined },
    ];
    const channelPlugin = {
      ...createChannelTestPluginBase({ id: "slack" }),
      mentions: {
        readDisplayMentions(text: string) {
          const references = tokens.flatMap(({ token, senderId, fallbackLabel }) => {
            const ranges: Array<{
              start: number;
              end: number;
              senderId: string;
              fallbackLabel?: string;
            }> = [];
            for (
              let start = text.indexOf(token);
              start >= 0;
              start = text.indexOf(token, start + token.length)
            ) {
              ranges.push({
                start,
                end: start + token.length,
                senderId,
                ...(fallbackLabel ? { fallbackLabel } : {}),
              });
            }
            return ranges;
          });
          return references.toSorted((left, right) => left.start - right.start);
        },
      },
    };
    await activateTestChannelRegistry(
      createTestRegistry([
        { pluginId: "slack", plugin: channelPlugin, source: "slack-display-fixture" },
      ]),
    );
    await setCanonicalUserProfileDisplayName(profile.id, "Gateway Alice");
    await changeCanonicalUserChannelIdentity("link", profile.id, {
      channelId: "slack",
      accountId: "work",
      senderId: "u1111111111",
    });
    await prepareUserProfileCatalog();
    const scope = await seedSession("slack-inline-identity", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: alice.id },
    });
    const source =
      "<@U1111111111> (Slack Alice), ask <@U2222222222> (Roboclaw). Unknown: <@U3333333333>. Code: `<@U1111111111> (Slack Alice)`.";
    await sessions.appendTranscriptMessage(scope, {
      eventId: "slack-inline-proof",
      message: {
        role: "user",
        content: source,
        timestamp: 1,
        __openclaw: {
          requesterOrigin: {
            sessionKey: scope.sessionKey,
            messageProvider: "slack",
            accountId: "work",
            senderId: "u9999999999",
          },
          transport: { channel: "slack", messageId: "1793736900.000001" },
        },
      },
    });
    for (const [id, accountId] of [
      ["slack-other-account", "home"],
      ["slack-missing-account", undefined],
    ] as const) {
      await sessions.appendTranscriptMessage(scope, {
        eventId: id,
        message: {
          role: "user",
          content: source,
          timestamp: 2,
          __openclaw: {
            requesterOrigin: {
              sessionKey: scope.sessionKey,
              messageProvider: "slack",
              ...(accountId ? { accountId } : {}),
              senderId: "u9999999999",
            },
            transport: { channel: "slack", messageId: id },
          },
        },
      });
    }
    const context = await createHistoryReadContext({ mentionInbox: inbox });
    expect(getChannelPlugin("slack")).toBe(channelPlugin);
    const response = expectSuccess(
      await requestHistory("chat.history", { sessionKey: scope.sessionKey }, context, aliceClient),
    );
    expect(JSON.stringify(response.messages)).toContain("@Gateway Alice, ask @Roboclaw");
    await setCanonicalUserProfileDisplayName(profile.id, `Gateway ${"A".repeat(100)}`);
    await prepareUserProfileCatalog();
    const capped = expectSuccess(
      await requestHistory(
        "chat.history",
        { sessionKey: scope.sessionKey, maxChars: 32 },
        context,
        aliceClient,
      ),
    );
    expect(JSON.stringify(capped.messages)).toContain("@Gateway");
    expect(JSON.stringify(capped.messages)).not.toContain("A".repeat(40));
    await setCanonicalUserProfileDisplayName(profile.id, "Gateway Alice");
    await prepareUserProfileCatalog();
    expect(JSON.stringify(response.messages)).toContain("<@U3333333333>");
    expect(JSON.stringify(response.messages)).toContain("`<@U1111111111> (Slack Alice)`");
    expect(JSON.stringify(response.messages)).toContain("@Slack Alice, ask @Roboclaw");
    expect(JSON.stringify(response.messages)).toContain(source);
    expect(JSON.stringify(response.messages)).not.toContain("requesterOrigin");
    const internal = expectSuccess(
      await requestHistory(
        "chat.history",
        { sessionKey: scope.sessionKey },
        context,
        adminClient("unlinked-display-reader"),
      ),
    );
    expect(JSON.stringify(internal.messages)).not.toContain("@Gateway Alice");
    const self = expectSuccess(
      await requestHistory("chat.history", { sessionKey: scope.sessionKey }, context, bobClient),
    );
    expect(JSON.stringify(self.messages)).toContain("@Gateway Alice, ask @Roboclaw");
    const full = expectSuccess(
      await requestHistory(
        "chat.message.get",
        { sessionKey: scope.sessionKey, messageId: "slack-inline-proof" },
        context,
        aliceClient,
      ),
    );
    expect(JSON.stringify(full.message)).toContain("@Gateway Alice, ask @Roboclaw");
    const stored = await readSessionMessageByIdAsync(scope, "slack-inline-proof");
    expect(asOptionalRecord(stored.message)?.content).toBe(source);
    await setCanonicalUserProfileDisplayName(profile.id, 'Gateway [Alice] <b>& "co"');
    await prepareUserProfileCatalog();
    const escaped = expectSuccess(
      await requestHistory("chat.history", { sessionKey: scope.sessionKey }, context, aliceClient),
    );
    expect(JSON.stringify(escaped.messages)).toContain("&lt;b&gt;&amp; &quot;co&quot;");
    expect(JSON.stringify(escaped.messages)).not.toContain("<b>");
    expect(await fixture.items()).toHaveLength(0);
  });
});
