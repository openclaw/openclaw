import path from "node:path";
import { createSessionProjection, reduceSessionProjection } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveMessageSender } from "../../ui/src/lib/chat/sender-label.ts";
import { handleChatGatewayEvent } from "../../ui/src/pages/chat/chat-gateway.ts";
import {
  loadChatHistory,
  requiresChatHistoryReload,
} from "../../ui/src/pages/chat/chat-history.ts";
import { makeChatHost } from "../../ui/src/pages/chat/chat-host.test-support.ts";
import { reduceChatSessionProjection } from "../../ui/src/pages/chat/history-merge.ts";
import { applySessionMessagePayload } from "../../ui/src/pages/chat/session-message-apply.ts";
import { applyChatCacheSnapshot } from "../../ui/src/pages/chat/session-message-cache.ts";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import { composeTranscriptDisplay } from "../chat/transcript-display-position.js";
import { clearConfigCache } from "../config/config.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import {
  linkUserChannelIdentity,
  unlinkUserChannelIdentity,
} from "../state/user-channel-identities.js";
import * as userProfileList from "../state/user-profile-list.js";
import { setAvatar } from "../state/user-profile-writes.worker.js";
import * as userProfiles from "../state/user-profiles.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import { buildControlUiUserAvatarPath } from "./control-ui-contract.js";
import * as managedOutgoingMedia from "./managed-image-attachments.js";
import { serializeGatewayFrame } from "./serialized-json.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import {
  disposeSessionReadContexts,
  initializeSessionReadContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { createTranscriptUpdateBroadcastHandler } from "./server-session-events.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { readSessionMessageByIdAsync } from "./session-transcript-readers.js";
import { installGatewayTestHooks, testState, writeSessionStore } from "./test-helpers.js";
installGatewayTestHooks({ scope: "suite" });
const tempDirs = createTempDirTracker();
const prepareProfileCatalog = useUserProfileCatalogForTest();

type ChatMethod = "chat.history" | "chat.startup";
type History = {
  deltaCursor: string;
  messages: unknown[];
  displayRevision?: string;
  olderCursor?: string;
};
type Envelope = { message: unknown; messageId: string; messageSeq: number };
type Delta = { kind: string; deltaCursor: string; messages: Envelope[] };
type RpcResult<T = Record<string, unknown>> = {
  error?: unknown;
  ok: boolean;
  payload?: T;
};

const sessionKey = "agent:main:main";
const sessionId = "cursor-session";

function transcriptEvent(id: string, parentId: string | null, role: string, content: unknown) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role, content, timestamp: Date.now() },
  };
}

function telegramObservation(id: string) {
  return {
    type: "observation",
    senderKind: "human",
    pluginId: "telegram",
    accountId: "default",
    id,
  };
}

function currentScope(storePath: string) {
  return { agentId: "main", sessionId, sessionKey, storePath };
}

function appendMessage(
  storePath: string,
  eventId: string,
  parentId: string,
  message: Parameters<typeof appendTranscriptMessage>[1]["message"],
) {
  return appendTranscriptMessage(currentScope(storePath), { eventId, parentId, message });
}

async function createCursorSession(
  initialEvents?: unknown[],
  metadata: Record<string, unknown> = {},
) {
  const directory = tempDirs.make("openclaw-history-cursor-");
  const storePath = path.join(directory, "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: {
      main: { ...metadata, sessionId, updatedAt: Date.now() },
    },
  });
  await replaceTranscriptEvents(
    currentScope(storePath),
    (initialEvents ?? [transcriptEvent("cached", null, "user", "cached")]) as Parameters<
      typeof replaceTranscriptEvents
    >[1],
  );
  const config = { session: { store: storePath } };
  const context = createDirectChatContext({ getRuntimeConfig: () => config });
  await initializeSessionReadContext(context);
  return { context, storePath };
}

async function callChat<T extends Record<string, unknown>>(
  context: GatewayRequestContext,
  method: ChatMethod,
  params: Record<string, unknown> = {},
): Promise<RpcResult<T>> {
  const { chatHandlers } = await import("./server-methods/chat.js");
  const result: RpcResult<T> = { ok: false };
  await chatHandlers[method]?.({
    client: null,
    context,
    acceptsSerializedJson: true,
    isWebchatConnect: () => false,
    params: { sessionKey: "main", ...params },
    req: { id: method, method, params, type: "req" },
    respond: (ok, payload, error) => {
      result.ok = ok;
      result.payload = JSON.parse(
        serializeGatewayFrame({ type: "res", payload }).toString(),
      ).payload;
      result.error = error;
    },
  });
  return result;
}

function renderedMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((message) => {
    const record = asOptionalRecord(message);
    const metadata = asOptionalRecord(record?.["__openclaw"]);
    if (!metadata) {
      return message;
    }
    const { recordTimestampMs: _recordTimestampMs, ...visibleMetadata } = metadata;
    return { ...record, __openclaw: visibleMetadata };
  });
}

function messageIds(messages: readonly unknown[]) {
  return messages.map((message) => asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id);
}

function expectSenderDisplay(messages: unknown[], profileId: string, avatarUrl: string) {
  for (const message of messages) {
    expect(message).toMatchObject({
      __openclaw: {
        senderIdentity: { type: "profile", id: profileId },
        senderProfileAvatarUrl: avatarUrl,
      },
    });
  }
}

afterEach(async () => {
  await disposeSessionReadContexts();
  for (const directory of tempDirs.dirs) {
    await closeOpenClawAgentDatabasesAsync(directory);
    closeOpenClawAgentDatabasesForTest(directory);
  }
  testState.sessionStorePath = undefined;
  clearConfigCache();
  tempDirs.cleanup();
});

describe("chat.history cursor catch-up", () => {
  test("keeps live and cursor sequences identical after compaction and a same-session reset", async () => {
    const oldEvents: Array<Record<string, unknown>> = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      oldEvents.push({
        type: "message",
        id: `old-user-${turn}`,
        message: { role: "user", content: `ARCHIVED_USER_${turn}` },
      });
      if (turn === 1) {
        oldEvents.push(
          { type: "thinking_level_change", id: "thinking", thinkingLevel: "off" },
          { type: "custom", id: "model", customType: "model-snapshot" },
        );
      }
      oldEvents.push(
        {
          type: "message",
          id: `old-reply-${turn}`,
          message: { role: "assistant", content: `ARCHIVED_REPLY_${turn}` },
        },
        {
          type: "custom",
          id: `old-bootstrap-${turn}`,
          customType: "openclaw:bootstrap-context:full",
        },
      );
    }
    for (const [index, event] of oldEvents.entries()) {
      event.parentId = oldEvents[index - 1]?.id ?? null;
    }
    const { context, storePath } = await createCursorSession(
      [{ type: "session", version: 3, id: sessionId }, ...oldEvents],
      {
        compactionCheckpoints: [
          {
            preCompaction: { sessionId },
            postCompaction: { sessionId, entryId: "fresh-compaction" },
            tokensBefore: 42_000,
            tokensAfter: 8_000,
          },
        ],
      },
    );
    const scope = currentScope(storePath);
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "old-compaction",
      parentId: "old-bootstrap-3",
      summary: "old summary",
      firstKeptEntryId: "old-user-3",
      timestamp: new Date().toISOString(),
    });
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "reset",
      parentId: "old-compaction",
      reason: "reset",
      timestamp: new Date().toISOString(),
    });
    const cleanup = vi
      .spyOn(managedOutgoingMedia, "cleanupManagedOutgoingMediaRecords")
      .mockResolvedValue(undefined);
    onTestFinished(() => cleanup.mockRestore());
    const cached = await callChat<History>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
    cleanup.mockRestore();
    expect(cached.payload?.messages).toMatchObject([
      { __openclaw: { id: "reset", seq: 1, transcriptPosition: { rawSeq: 13 } } },
    ]);
    let cursor = cached.payload!.deltaCursor;
    let projection = createSessionProjection({ sessionId, sessionKey }, cached.payload!.messages);
    const broadcast = vi.fn();
    const handler = createTranscriptUpdateBroadcastHandler({
      getSessionRowProjection: () => getSessionRowProjection(context),
      broadcastToConnIds: broadcast,
      sessionEventSubscribers: { getAll: () => new Set<string>() },
      sessionMessageSubscribers: { get: () => new Set(["subscriber"]) },
    });
    const replay = (envelope: Envelope) => {
      projection = reduceSessionProjection(projection, {
        type: "messagePersisted",
        message: envelope.message,
        envelope,
        sessionId,
        sessionKey,
      });
    };
    let parentId = "reset";
    for (let turn = 1; turn <= 3; turn += 1) {
      for (const role of ["user", "assistant"] as const) {
        const id = `fresh-${role}-${turn}`;
        const message = { role, content: `FRESH_${role === "user" ? "USER" : "REPLY"}_${turn}` };
        await appendTranscriptMessage(scope, { eventId: id, parentId, message });
        parentId = id;
        broadcast.mockClear();
        await handler({ target: scope, messageId: id, message });
        expect(broadcast).toHaveBeenCalledTimes(1);
        expect(broadcast.mock.calls[0]?.[0]).toBe("session.message");
        const live = broadcast.mock.calls[0]?.[1] as Envelope;
        replay(live);
        const delta = await callChat<Delta>(context, "chat.history", { cursor });
        expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
        expect(delta.payload!.messages).toHaveLength(1);
        const caughtUp = delta.payload!.messages[0]!;
        expect.soft(caughtUp.messageSeq).toBe(live.messageSeq);
        expect.soft(renderedMessages([caughtUp.message])).toEqual(renderedMessages([live.message]));
        replay(caughtUp);
        cursor = delta.payload!.deltaCursor;
      }
      const bootstrapId = `fresh-bootstrap-${turn}`;
      await appendTranscriptEvent(scope, {
        type: "custom",
        id: bootstrapId,
        parentId,
        customType: "openclaw:bootstrap-context:full",
      });
      parentId = bootstrapId;
    }
    const fresh = await callChat<History>(context, "chat.history");
    expect
      .soft(renderedMessages(projection.messages))
      .toEqual(renderedMessages(fresh.payload!.messages));
    const expectedIds = [
      "reset",
      ...[1, 2, 3].flatMap((n) => [`fresh-user-${n}`, `fresh-assistant-${n}`]),
    ];
    expect.soft(messageIds(projection.messages)).toEqual(expectedIds);
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "fresh-compaction",
      parentId,
      summary: "fresh summary",
      firstKeptEntryId: "fresh-user-3",
      timestamp: new Date().toISOString(),
    });
    expect(await callChat(context, "chat.history", { cursor })).toMatchObject({
      ok: true,
      payload: { kind: "reset" },
    });
    const reloaded = await callChat<History>(context, "chat.history");
    expect(messageIds(reloaded.payload!.messages)).toEqual([...expectedIds, "fresh-compaction"]);
    expect(reloaded.payload!.messages.at(-1)).toMatchObject({
      __openclaw: { tokensBefore: 42_000, tokensAfter: 8_000 },
    });
  });

  test("composes nested completions identically after cursor catch-up and fresh history", async () => {
    const { context, storePath } = await createCursorSession();
    const cached = await callChat<History>(context, "chat.history");
    let parentId = "cached";
    for (const [id, afterEntryId, startOrder] of [
      ["exec", undefined, 0],
      ["wait", undefined, 0],
      ["second", "exec", 1],
      ["first", "exec", 0],
      ["later", "second", 2],
    ] as const) {
      const message =
        afterEntryId === undefined
          ? { role: "assistant", content: id }
          : createNestedToolActivity({
              runId: "nested-run",
              scopeId: "attempt",
              afterEntryId,
              startOrder,
              parentToolCallId: "exec",
              toolCallId: id,
              toolName: "read",
              input: {},
              result: { content: [{ type: "text", text: id }] },
              isError: false,
              startedAt: 1,
              timestamp: 2,
            });
      await appendMessage(storePath, id, parentId, message);
      parentId = id;
    }
    const delta = await callChat<Delta>(context, "chat.history", {
      cursor: cached.payload?.deltaCursor,
    });
    const fresh = await callChat<History>(context, "chat.history");
    expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
    expect(fresh.ok).toBe(true);
    let projection = createSessionProjection(
      { sessionId, sessionKey },
      cached.payload?.messages ?? [],
    );
    for (const envelope of delta.payload?.messages ?? []) {
      projection = reduceSessionProjection(projection, {
        type: "messagePersisted",
        message: envelope.message,
        envelope,
        sessionId,
        sessionKey,
      });
    }
    const composed = composeTranscriptDisplay([...projection.messages]);
    expect(renderedMessages(composed)).toEqual(renderedMessages(fresh.payload?.messages ?? []));
    expect(messageIds(composed)).toEqual(["cached", "exec", "first", "second", "wait", "later"]);
  });

  test("batches adjacent linked creators in one cursor delta without authority reads", async () => {
    await prepareProfileCatalog();
    const { context, storePath } = await createCursorSession();
    const profiles = ["alex", "sam"].map((senderId) => {
      const { id } = userProfiles.ensureProfileForEmail(senderId + "@example.test");
      linkUserChannelIdentity(id, { channelId: "telegram", accountId: "default", senderId });
      return { senderId, id };
    });
    const cached = await callChat<History>(context, "chat.history");
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    let parent = "cached";
    for (const { senderId, id } of profiles) {
      await appendMessage(storePath, senderId, parent, {
        role: "user",
        content: senderId,
        __openclaw: {
          senderIdentity: telegramObservation(senderId),
          requesterOrigin: { sessionKey, operatorProfileId: id },
        },
      });
      parent = senderId;
    }
    using reads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
    const delta = await callChat<Delta>(context, "chat.history", {
      cursor: cached.payload?.deltaCursor,
    });
    expect(delta).toMatchObject({
      ok: true,
      payload: {
        kind: "delta",
        messages: profiles.map(({ senderId, id }) => ({
          messageId: senderId,
          message: { __openclaw: { senderDisplayProfileId: id } },
        })),
      },
    });
    expect(
      reads.mock.calls
        .map(([, command]) => command.type)
        .filter((type) => type.startsWith("userProfiles.channelIdentity.")),
    ).toEqual(["userProfiles.channelIdentity.displays"]);
    const tail = await callChat<History>(context, "chat.history", { limit: 1 });
    expect(tail.payload).toMatchObject({
      olderCursor: expect.any(String),
      deltaCursor: expect.any(String),
    });
    const older = () =>
      callChat<History>(context, "chat.history", { cursor: tail.payload?.olderCursor, limit: 1 });
    const linked = await older();
    const alex = profiles[0]!;
    expect(linked.payload?.messages).toMatchObject([
      { __openclaw: { id: "alex", senderDisplayProfileId: alex.id } },
    ]);
    const saved = (await callChat<History>(context, "chat.history")).payload!;
    expect(saved.messages).toContainEqual(
      expect.objectContaining({
        __openclaw: expect.objectContaining({ senderDisplayProfileId: alex.id }),
      }),
    );
    unlinkUserChannelIdentity(alex.id, {
      channelId: "telegram",
      accountId: "default",
      senderId: alex.senderId,
    });
    const preview = makeChatHost({
      sessionKey: "main",
      connectionEpoch: 1,
      requestHandlers: {
        "chat.history": async (params: Record<string, unknown>) =>
          (await callChat<History>(context, "chat.history", params)).payload,
      },
    });
    applyChatCacheSnapshot(preview, {
      sessionId,
      messages: saved.messages,
      deltaCursor: saved.deltaCursor,
      pagination: { hasMore: false, displayRevision: saved.displayRevision },
    });
    const restored = () => preview.chatMessages[messageIds(preview.chatMessages).indexOf("alex")];
    expect(restored()).toHaveProperty("__openclaw.senderIdentity.type", "observation");
    expect(restored()).not.toHaveProperty("__openclaw.senderDisplayProfileId");
    await loadChatHistory(preview, { deferBranches: true });
    expect(restored()).not.toHaveProperty("__openclaw.senderDisplayProfileId");
    const unlinked = await older();
    expect(unlinked.payload?.messages).toMatchObject([{ __openclaw: { id: "alex" } }]);
    expect(unlinked.payload?.messages[0]).not.toHaveProperty("__openclaw.senderDisplayProfileId");
    expect(tail.payload?.displayRevision).toBeTruthy();
    expect(linked.payload?.displayRevision).toBe(tail.payload?.displayRevision);
    expect(unlinked.payload?.displayRevision).not.toBe(tail.payload?.displayRevision);
    expect(
      (await callChat<History>(context, "chat.history", { limit: 1 })).payload?.displayRevision,
    ).toBe(unlinked.payload?.displayRevision);
  });

  test.each(["gap", "wider"])("discards a tail superseded during %s refill", async (probe) => {
    await prepareProfileCatalog();
    const profile = userProfiles.ensureProfileForEmail("refill@example.test");
    const identity = { channelId: "telegram", accountId: "default", senderId: "42" };
    linkUserChannelIdentity(profile.id, identity);
    const gap = probe === "gap";
    const events = Array.from({ length: gap ? 79 : 80 }, (_, i) =>
      transcriptEvent(String(i), i ? String(i - 1) : null, "user", "Earlier " + i),
    );
    const { context, storePath } = await createCursorSession(events);
    await appendMessage(storePath, "linked", events.at(-1)!.id, {
      role: "user",
      content: "Linked",
      __openclaw: {
        requesterOrigin: { sessionKey, operatorProfileId: profile.id },
        senderIdentity: telegramObservation("42"),
      },
    });
    const replies: History[] = [];
    const append = () =>
      appendMessage(storePath, "new", "linked", { role: "user", content: "New" });
    const state = makeChatHost({
      sessionKey: "main",
      connectionEpoch: 1,
      requestHandlers: {
        "chat.history": async (params: Record<string, unknown>) => {
          if (replies.length === 3) {
            if (gap) {
              unlinkUserChannelIdentity(profile.id, identity);
            } else {
              await append();
            }
          }
          const result = await callChat<History>(context, "chat.history", params);
          if (!result.ok || !result.payload) {
            throw new Error("history unavailable");
          }
          replies.push(result.payload);
          return result.payload;
        },
      },
    });
    await loadChatHistory(state, { deferBranches: true });
    expect(state.chatMessages.at(-1)).toHaveProperty(
      "__openclaw.senderDisplayProfileId",
      profile.id,
    );
    expect(setAvatar(profile.id, new Uint8Array([1]), "image/png").ok).toBe(true);
    if (gap) {
      await append();
    }
    await loadChatHistory(state, { deferBranches: true });
    expect(replies[1]).toMatchObject({ kind: "reset" });
    expect(replies[2]?.messages).toHaveLength(80);
    expect(replies[3]?.displayRevision === replies[2]?.displayRevision).toBe(!gap);
    if (gap) {
      expect(messageIds(replies[3]!.messages)).toEqual(["0"]);
      expect(state.chatMessages.at(-2)).not.toHaveProperty("__openclaw.senderDisplayProfileId");
      expect(messageIds(state.chatMessages)[0]).toBe("0");
    } else {
      expect(replies[3]).toMatchObject({ offset: 0, sessionInfo: { activeLeafEntryId: "new" } });
    }
    expect(state.chatDisplayedLeafEntryId).toBe("new");
    expect(messageIds(state.chatMessages).at(-1)).toBe("new");
  });

  test("reads prior Telegram observations and keeps linked display only on a genuine duplicate", async () => {
    await prepareProfileCatalog();
    const senderIdentity = telegramObservation("42");
    const observed = { senderId: "42", senderName: "Channel author", senderIdentity };
    const message = { role: "user", content: "Same content", __openclaw: observed };
    const { context, storePath } = await createCursorSession([
      { ...transcriptEvent("cached", null, "user", "Same content"), message },
    ]);
    const profile = userProfiles.ensureProfileForEmail("duplicate@example.test");
    linkUserChannelIdentity(profile.id, {
      channelId: "telegram",
      accountId: "default",
      senderId: "42",
    });
    const scope = currentScope(storePath);
    await appendMessage(storePath, "same", "cached", {
      ...message,
      __openclaw: {
        ...observed,
        requesterOrigin: { sessionKey, operatorProfileId: profile.id },
      },
    });
    for (const id of ["cached", "same"]) {
      const stored = (await readSessionMessageByIdAsync(scope, id)).message;
      expect(stored).toMatchObject(message);
      expect(stored).not.toHaveProperty("__openclaw.senderDisplayProfileId");
      expect(stored).not.toHaveProperty("__openclaw.senderDisplayName");
      expect(stored).not.toHaveProperty("__openclaw.senderProfileAvatarUrl");
    }
    const state = makeChatHost({
      sessionKey: "main",
      connectionEpoch: 1,
      requestHandlers: {
        "chat.history": async () => (await callChat<History>(context, "chat.history")).payload,
      },
    });
    await loadChatHistory(state, { deferBranches: true });
    const authors = state.chatMessages.map((row) =>
      resolveMessageSender(asOptionalRecord(asOptionalRecord(row)?.["__openclaw"])),
    );
    expect(authors[0]).toEqual({ id: "42", name: "Channel author", identity: senderIdentity });
    expect(authors[1]).toMatchObject({ identity: senderIdentity, displayProfileId: profile.id });
    const held = state.chatMessages.at(-1);
    expect(held).not.toHaveProperty("__openclaw.requesterOrigin");
    expect(held).toHaveProperty("__openclaw.senderDisplayProfileId", profile.id);
    const send = vi.fn();
    const publish = createTranscriptUpdateBroadcastHandler({
      getSessionRowProjection: () => getSessionRowProjection(context),
      broadcastToConnIds: send,
      sessionEventSubscribers: { getAll: () => new Set<string>() },
      sessionMessageSubscribers: { get: () => new Set(["subscriber"]) },
    });
    const replay = async () => {
      send.mockClear();
      await publish({ target: scope, messageId: "same", message });
      expect(send.mock.calls[0]?.[0]).toBe("session.message");
      const live = send.mock.calls[0]?.[1];
      expect(live).toMatchObject({ messageId: "same", messageSeq: 2 });
      applySessionMessagePayload(state, live, false, { kind: "live", activeRunId: null });
      return asOptionalRecord(asOptionalRecord(live.message)?.["__openclaw"])?.transcriptPosition;
    };
    const before = await replay();
    const heldRevision = state.chatHistoryPagination.displayRevision;
    expect(heldRevision).toBeTruthy();
    expect(held).toHaveProperty("__openclaw.transcriptPosition", before);
    expect(state.chatMessages.at(-1)).toHaveProperty(
      "__openclaw.senderDisplayProfileId",
      profile.id,
    );
    await replaceTranscriptEvents(scope, [
      transcriptEvent("cached", null, "user", "cached"),
      { ...transcriptEvent("same", "cached", "user", "Same content"), message },
    ]);
    await waitForSessionTranscriptProjection(scope);
    const reopened = await callChat<History>(context, "chat.history", {
      sessionId,
      messageId: "same",
      limit: 1,
    });
    expect(reopened.payload?.messages).toMatchObject([{ __openclaw: { id: "same" } }]);
    expect(reopened.payload?.displayRevision).toBeTruthy();
    expect(reopened.payload?.displayRevision).not.toBe(heldRevision);
    expect(requiresChatHistoryReload(reopened.payload!, sessionId, "id:same", heldRevision)).toBe(
      true,
    );
    expect(await replay()).not.toEqual(before);
    expect(state.chatMessages.at(-1)).not.toHaveProperty("__openclaw.senderDisplayProfileId");
  });

  test("refreshes sender display across transferred history pages and cursor deltas", async () => {
    await prepareProfileCatalog();
    const { context, storePath } = await createCursorSession();
    const profile = userProfiles.ensureProfileForEmail("cursor-profile@example.test");
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    let parentId = "cached";
    for (let index = 0; index < 3; index += 1) {
      const eventId = `profile-message-${index}`;
      await appendMessage(storePath, eventId, parentId, {
        role: "user",
        content: `question ${index}`,
        __openclaw: { senderIdentity: { type: "profile", id: profile.id } },
      });
      parentId = eventId;
    }
    const avatarUrls: string[] = [];
    let cursor = cached.payload?.deltaCursor;
    for (const byte of [1, 2]) {
      expect(setAvatar(profile.id, new Uint8Array([byte]), "image/png").ok).toBe(true);
      const { avatarRevision } = userProfileList.getUserProfileDisplay(profile.id);
      const avatarUrl = buildControlUiUserAvatarPath(profile.id, avatarRevision);
      avatarUrls.push(avatarUrl);
      expect(await callChat(context, "chat.history", { cursor })).toMatchObject({
        ok: true,
        payload: { kind: "reset" },
      });
      const history = await callChat<History>(context, "chat.history");
      expect(history.ok).toBe(true);
      expect(history.payload?.messages).toHaveLength(3 + byte);
      expectSenderDisplay(history.payload?.messages.slice(1) ?? [], profile.id, avatarUrl);
      const eventId = "profile-delta-" + byte;
      await appendMessage(storePath, eventId, parentId, {
        role: "user",
        content: "after profile refresh",
        __openclaw: { senderIdentity: { type: "profile", id: profile.id } },
      });
      parentId = eventId;
      const delta = await callChat<Delta>(context, "chat.history", {
        cursor: history.payload?.deltaCursor,
      });
      expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
      expect(delta.payload?.messages).toHaveLength(1);
      cursor = delta.payload?.deltaCursor;
      expectSenderDisplay(
        delta.payload?.messages.map(({ message }) => message) ?? [],
        profile.id,
        avatarUrl,
      );
    }
    expect(avatarUrls[1]).not.toBe(avatarUrls[0]);
  });

  test.each([
    { name: "no sibling", sibling: [] },
    {
      name: "a tool sibling",
      sibling: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    },
  ])("keeps heartbeat boundaries after filtered commentary with $name", async ({ sibling }) => {
    const { context, storePath } = await createCursorSession();
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached.ok).toBe(true);
    expect(cached.payload?.deltaCursor).toEqual(expect.any(String));
    await appendMessage(storePath, "heartbeat", "cached", {
      role: "user",
      content: HEARTBEAT_PROMPT,
      timestamp: 2,
    });
    await appendMessage(storePath, "commentary", "heartbeat", {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "NO_REPLY",
          textSignature: JSON.stringify({ v: 1, id: "commentary", phase: "commentary" }),
        },
        ...sibling,
      ],
      timestamp: 3,
    });
    await appendMessage(storePath, "after-commentary", "commentary", {
      role: "assistant",
      content: "visible after commentary",
      timestamp: 4,
    });

    const delta = await callChat<{
      kind: string;
      messages: Array<{ messageId: string; message: Record<string, unknown> }>;
    }>(context, "chat.history", { cursor: cached.payload?.deltaCursor });
    expect(delta).toMatchObject({ ok: true, payload: { kind: "delta" } });
    // Hidden commentary must not consume the boundary owed to the next visible row.
    expect(
      delta.payload?.messages.map(({ messageId, message }) => ({
        messageId,
        content: message.content,
        turnBoundary: asOptionalRecord(message["__openclaw"])?.turnBoundary === true,
      })),
    ).toEqual([
      ...(sibling.length > 0
        ? [{ messageId: "commentary", content: sibling, turnBoundary: true }]
        : []),
      {
        messageId: "after-commentary",
        content: "visible after commentary",
        turnBoundary: sibling.length === 0,
      },
    ]);
  });

  test.each(["hidden", "rewrite", "contaminated"])(
    "keeps pending and concurrent rows only on the active path (%s)",
    async (mode) => {
      await prepareProfileCatalog();
      const { context, storePath } = await createCursorSession();
      const scope = currentScope(storePath);
      const profile = userProfiles.ensureProfileForEmail("refresh@example.test");
      const hidden = mode === "hidden";
      await appendMessage(storePath, "prior", "cached", {
        role: "assistant",
        content: mode !== "rewrite" ? "NO_REPLY" : "Visible",
      });
      await waitForSessionTranscriptProjection(scope);
      const replies: History[] = [];
      const state = makeChatHost({
        sessionKey: "main",
        connectionEpoch: 1,
        requestHandlers: {
          "chat.history": async (params: Record<string, unknown>) => {
            const response = await callChat<History>(context, "chat.history", params);
            if (!response.ok || !response.payload) {
              throw new Error("history unavailable");
            }
            replies.push(response.payload);
            expect(response.payload).not.toHaveProperty("nativeSource");
            return response.payload;
          },
        },
      });
      await loadChatHistory(state, { deferBranches: true });
      expect(state.chatDisplayedLeafEntryId).toBe("prior");
      expect(messageIds(state.chatMessages)).toEqual(
        mode !== "rewrite" ? ["cached"] : ["cached", "prior"],
      );
      const pending = {
        role: "user",
        content: "Pending",
        __openclaw: { idempotencyKey: "queued:user" },
      };
      reduceChatSessionProjection(state, {
        type: "sendPending",
        runId: "queued",
        message: pending,
      });
      if (hidden) {
        expect(setAvatar(profile.id, new Uint8Array([1]), "image/png").ok).toBe(true);
        await appendMessage(storePath, "next", "prior", { role: "user", content: "Next" });
      } else {
        await replaceTranscriptEvents(scope, [
          transcriptEvent("cached", null, "user", "Replacement"),
          transcriptEvent(
            "prior",
            "cached",
            "assistant",
            mode === "rewrite" ? "Reused ID" : "NO_REPLY",
          ),
          transcriptEvent("next", "prior", "user", "Next"),
        ]);
      }
      await waitForSessionTranscriptProjection(scope);
      if (mode === "contaminated") {
        const latest = await callChat<History>(context, "chat.history", { limit: 1 });
        applySessionMessagePayload(state, { message: latest.payload?.messages[0] }, false, {
          kind: "live",
          activeRunId: null,
        });
        expect(messageIds(state.chatMessages)).toContain("next");
      }
      const refresh = loadChatHistory(state, { deferBranches: true });
      handleChatGatewayEvent(state, {
        state: "final",
        sessionKey: "main",
        runId: "live",
        message: { role: "assistant", content: "Concurrent" },
      });
      await refresh;
      expect(replies[1]).toMatchObject({ kind: "reset" });
      expect(state.chatDisplayedLeafEntryId).toBe("next");
      expect(state.chatMessages.includes(pending)).toBe(hidden);
      expect(
        state.chatMessages.some((row) => asOptionalRecord(row)?.content === "Concurrent"),
      ).toBe(hidden);
      if (hidden) {
        expect(replies.at(-1)).toMatchObject({
          sessionInfo: { activeLeafEntryId: "next" },
          messages: [],
          newerCursor: expect.any(String),
        });
      }
    },
  );

  test.each(["sibling", "append"])(
    "publishes concurrent actual fanout only on the selected branch (%s)",
    async (mode) => {
      await prepareProfileCatalog();
      const profile = userProfiles.ensureProfileForEmail("order@example.test");
      const sibling = mode === "sibling";
      const kinds: string[] = [];
      const { context, storePath } = await createCursorSession();
      const scope = currentScope(storePath);
      const append = async (id: string, parent: string) => {
        await appendMessage(storePath, id, parent, { role: "user", content: id });
        await waitForSessionTranscriptProjection(scope);
      };
      const gate = Promise.withResolvers<void>();
      let hold = false;
      const state = makeChatHost({
        sessionKey: "main",
        connectionEpoch: 1,
        requestHandlers: {
          "chat.history": async (params: Record<string, unknown>) => {
            if (hold) {
              await gate.promise;
            }
            const payload = (
              await callChat<History & { kind?: string }>(context, "chat.history", params)
            ).payload;
            kinds.push(payload?.kind ?? "page");
            return payload;
          },
        },
      });
      await loadChatHistory(state, { deferBranches: true });
      hold = true;
      const refresh = loadChatHistory(state, { deferBranches: true });
      const send = vi.fn();
      const publish = createTranscriptUpdateBroadcastHandler({
        getSessionRowProjection: () => getSessionRowProjection(context),
        broadcastToConnIds: send,
        sessionEventSubscribers: { getAll: () => new Set<string>() },
        sessionMessageSubscribers: { get: () => new Set(["subscriber"]) },
      });
      await append("first", "cached");
      await append("delivered", "first");
      await publish({
        target: scope,
        messageId: "delivered",
        message: { role: "user", content: "delivered" },
      });
      expect(send.mock.calls[0]?.[0]).toBe("session.message");
      applySessionMessagePayload(state, send.mock.calls[0]?.[1], false, {
        kind: "live",
        activeRunId: null,
      });
      expect(messageIds(state.chatMessages)).toContain("delivered");
      if (sibling) {
        await append("selected", "cached");
      }
      expect(setAvatar(profile.id, new Uint8Array([1]), "image/png").ok).toBe(true);
      gate.resolve();
      await refresh;
      expect(kinds.slice(0, 3)).toEqual(["page", "reset", "page"]);
      expect(messageIds(state.chatMessages)).toEqual(
        sibling ? ["cached", "selected"] : ["cached", "first", "delivered"],
      );
    },
  );

  test("distinguishes a sibling leaf from the selected path on a bounded read", async () => {
    const { context, storePath } = await createCursorSession();
    const append = async (id: string, parent: string) => {
      const result = await appendMessage(storePath, id, parent, { role: "user", content: id });
      expect(result.effectiveParentId).toBe(parent);
      await waitForSessionTranscriptProjection(currentScope(storePath));
    };
    await append("a1", "cached");
    const ancestor = await callChat<History>(context, "chat.history", { limit: 1 });
    await append("b1", "cached");
    const before = await callChat<History>(context, "chat.history", { limit: 1 });
    await append("a2", "a1");
    const after = await callChat<History>(context, "chat.history", { limit: 1 });
    const anchor = (messageId: string) =>
      callChat<History>(context, "chat.history", { messageId, limit: 1 });
    const hidden = await anchor("b1");
    const active = await anchor("a1");
    const metadata = asOptionalRecord(
      asOptionalRecord(before.payload?.messages[0])?.["__openclaw"],
    );
    const source = asOptionalRecord(metadata?.transcriptPosition)?.source;
    expect(source).toEqual(expect.any(String));
    // These rows look consecutive in both sequence spaces but are on different branches.
    expect(before.payload?.messages).toMatchObject([
      { __openclaw: { id: "b1", seq: 2, transcriptPosition: { source, rawSeq: 2 } } },
    ]);
    expect(after.payload?.messages).toMatchObject([
      { __openclaw: { id: "a2", seq: 3, transcriptPosition: { source, rawSeq: 3 } } },
    ]);
    expect(hidden.payload?.messages).toEqual([]);
    expect(ancestor.payload?.messages).toMatchObject([
      { __openclaw: { id: "a1", seq: 2, transcriptPosition: { source, rawSeq: 1 } } },
    ]);
    expect(active.payload?.messages).toEqual(ancestor.payload?.messages);
    expect(active.payload).toMatchObject({ sessionInfo: { activeLeafEntryId: "a2" } });
    expect(hidden.payload).toMatchObject({ sessionInfo: { activeLeafEntryId: "a2" } });
  });

  test("resets cached history after an appended leaf rewinds the active branch", async () => {
    const { context, storePath } = await createCursorSession([
      transcriptEvent("root", null, "user", "retained"),
      transcriptEvent("abandoned", "root", "assistant", "rejected draft"),
    ]);
    const cached = await callChat<{ deltaCursor: string }>(context, "chat.history");
    expect(cached).toMatchObject({
      ok: true,
      payload: {
        deltaCursor: expect.any(String),
        messages: [{ __openclaw: { id: "root" } }, { __openclaw: { id: "abandoned" } }],
      },
    });
    const scope = currentScope(storePath);
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "rewind",
      parentId: "abandoned",
      targetId: "root",
      appendParentId: "root",
    });
    await waitForSessionTranscriptProjection(scope);

    const fresh = await callChat(context, "chat.history");
    expect(fresh).toMatchObject({
      ok: true,
      payload: { messages: [{ __openclaw: { id: "root" } }] },
    });
    const delta = await callChat(context, "chat.history", { cursor: cached.payload!.deltaCursor });
    expect(delta).toMatchObject({ ok: true, payload: { kind: "reset" } });
    const abandoned = await callChat(context, "chat.history", { messageId: "abandoned", limit: 1 });
    expect(abandoned).toMatchObject({ ok: true, payload: { messages: [] } });
  });

  test.each(["offset", "messageId"] as const)("rejects cursor with %s", async (field) => {
    const { context } = await createCursorSession();
    const result = await callChat(context, "chat.history", {
      cursor: "cursor",
      [field]: field === "offset" ? 0 : "cached",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: "INVALID_REQUEST" });
  });

  test("chat.startup returns startup projections with a delta", async () => {
    const { context, storePath } = await createCursorSession();
    context.readChatStartupProjection = async () => ({
      metadata: { swarmEnabled: false },
      sessionModelCatalog: [],
      defaultModelCatalog: [],
    });
    const page = await callChat<{ deltaCursor?: string }>(context, "chat.startup");
    await appendMessage(storePath, "startup-append", "cached", {
      role: "assistant",
      content: "startup delta",
      timestamp: 2,
    });
    const delta = await callChat(context, "chat.startup", { cursor: page.payload?.deltaCursor });
    expect(delta).toMatchObject({
      ok: true,
      payload: {
        kind: "delta",
        messages: [expect.any(Object)],
        sessionInfo: expect.any(Object),
        metadata: expect.any(Object),
      },
    });
    expect(delta.payload).not.toHaveProperty("agentsList");
  });
});
