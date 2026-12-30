import { setImmediate as afterMicrotasks } from "node:timers/promises";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
// @vitest-environment node
import { createDeferred } from "../../../../test/helpers/promise.js";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import * as chat from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import "./chat-outbox-readiness.ts";
import { readQueuedMessageById } from "./chat-queue.ts";
import { sendQueuedChatMessage } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import { admitInitialTurnHandoff } from "./initial-turn-handoff-admission.ts";
import { prepareInitialTurnHandoff } from "./initial-turn-handoff.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
} from "./session-message-cache.ts";

useChatSendBrowserFixture();
afterEach(() => vi.useRealTimers());

function startWithCachedHistory(
  chatMessage: string,
  followUpMode: "steer" | "interrupt" | "followup" | "collect",
  reply: { status: string; messageSeq: number; runId?: string },
  yieldWaitReasons?: ["background-command"],
  listed: "waiting" | "idle" | "resumed since" | "absent" = yieldWaitReasons ? "waiting" : "absent",
) {
  const sessionKey = "agent:main:main";
  const history = createDeferred<ChatHistoryResult>();
  const host = chat.makeChatHost({
    sessionKey,
    chatMessage,
    chatFollowUpMode: followUpMode,
    ...(listed !== "absent"
      ? {
          sessionsResult: sessionsResult(
            [
              {
                key: sessionKey,
                kind: "direct",
                updatedAt: listed === "resumed since" ? 3 : 1,
                hasActiveRun: false,
                status: "done",
                yieldWaitReasons: listed === "waiting" ? yieldWaitReasons : undefined,
              },
            ],
            1,
          ),
        }
      : {}),
    requestHandlers: {
      "chat.startup": () => history.promise,
      "chat.send": reply,
    },
  });
  applyChatCacheSnapshot(host, {
    messages: [],
    sessionId: "current-session",
    displayedLeafEntryId: "cached-leaf",
    pagination: { hasMore: false, completeSnapshot: true },
  });
  const loading = loadChatHistory(host, { startup: true, deferBranches: true });
  const sending = handleSendChat(
    host,
    undefined,
    followUpMode === "steer" || followUpMode === "interrupt" ? { followUpMode } : undefined,
  );
  const resolveHistory = () =>
    history.resolve({
      messages: [],
      sessionInfo: {
        key: sessionKey,
        sessionId: "current-session",
        activeLeafEntryId: "current-leaf",
        hasActiveRun: false,
        status: "done",
        kind: "direct",
        updatedAt: 2,
        yieldWaitReasons,
      },
    });
  return { host, loading, sending, resolveHistory };
}

it.each(["steer", "interrupt"] as const)(
  "starts normally when initial history reveals an idle session with %s selected",
  async (followUpMode) => {
    const { host, loading, sending, resolveHistory } = startWithCachedHistory(
      "Start the next task",
      followUpMode,
      { status: "started", messageSeq: 1 },
    );
    try {
      await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    } finally {
      resolveHistory();
      await loading;
      await sending;
    }
    expect(chat.findChatSendPayload(host)).not.toHaveProperty("queueMode");
    expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    expect(host.chatQueue).toEqual([]);
  },
);

it.each([
  { followUpMode: "followup", listed: "waiting", sends: 0 },
  { followUpMode: "followup", listed: "idle", sends: 0 },
  { followUpMode: "followup", listed: "absent", sends: 0 },
  { followUpMode: "followup", listed: "resumed since", sends: 1 },
  { followUpMode: "collect", listed: "waiting", sends: 0 },
  { followUpMode: "steer", listed: "waiting", sends: 1 },
  { followUpMode: "steer", listed: "idle", sends: 1 },
] as const)(
  "$followUpMode while history reveals an agent waiting for a command (listed: $listed): $sends sent",
  async ({ followUpMode, listed, sends }) => {
    const { host, loading, sending, resolveHistory } = startWithCachedHistory(
      "Start the next task",
      followUpMode,
      { status: "started", messageSeq: 1 },
      ["background-command"],
      listed,
    );
    await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
    resolveHistory();
    await loading;
    await sending;
    expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(sends);
    expect(host.chatQueue).toHaveLength(1 - sends);
    if (followUpMode === "steer") {
      expect(chat.findChatSendPayload(host)).toMatchObject({ queueMode: "steer" });
    }
  },
);

it.each(["storage failure", "newer run"] as const)(
  "handles %s after durable admission while idle history settles",
  async (scenario) => {
    const { host, loading, sending, resolveHistory } = startWithCachedHistory(
      "Keep this queued message",
      "steer",
      { status: "in_flight", runId: "newer-run", messageSeq: 1 },
    );
    try {
      await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
      const id = host.chatQueue[0]!.id;
      expect(chatOutboxOwner(host).durable(host, id)?.queue).toEqual([
        expect.objectContaining({ id, queueMode: "steer", sendAttempts: 0 }),
      ]);
      expect(chat.requestCalls(host.request, "chat.send")).toEqual([]);
      if (scenario === "storage failure") {
        vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
          throw new DOMException("quota exceeded", "QuotaExceededError");
        });
      } else {
        host.chatRunId = "newer-run";
        host.chatStream = "Newer live reply";
      }
    } finally {
      resolveHistory();
      await loading;
      await sending;
    }
    expect(getChatHistoryLoadState(host)).toMatchObject({
      phase: "committed",
      sessionInfo: { hasActiveRun: false },
    });
    if (scenario === "storage failure") {
      expect(chat.requestCalls(host.request, "chat.send")).toEqual([]);
      expect(host.chatQueue).toEqual([
        expect.objectContaining({ text: "Keep this queued message", queueMode: "steer" }),
      ]);
      expect(host.chatError).toBe(chatOfflineQueueStorageError());
      expect(host.lastError).toBe(chatOfflineQueueStorageError());
    } else {
      expect(chat.findChatSendPayload(host)).toMatchObject({ queueMode: "steer" });
      expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(host.chatRunId).toBe("newer-run");
      expect(host.chatStream).toBe("Newer live reply");
    }
  },
);

it.each([false, true])("rejects cross-account handoffs (owned: %s)", async (owned) => {
  vi.useFakeTimers();
  const host = chat.makeChatHost({ requestHandlers: {}, sessionKey: "agent:main:initial-owner" });
  const client = host.client!;
  const original = client.recoveryScope;
  const scope = outboxStorageScope(host);
  prepareInitialTurnHandoff(host.sessionKey, {
    id: "private-initial",
    text: "Only account A",
    createdAt: 1,
    ...(owned ? { storageScope: scope } : {}),
  });
  const recovery = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-b");
  expect(admitInitialTurnHandoff(host, host.sessionKey)).toBe(false);
  expect(host.chatQueue).toEqual([]);
  expect(host.chatError ?? null).toBeNull();
  recovery.mockReturnValue(original);
  expect(admitInitialTurnHandoff(host, host.sessionKey)).toBe(owned);
  expect(host.chatQueue).toEqual(
    owned ? [expect.objectContaining({ text: "Only account A", storageScope: scope })] : [],
  );
  expect(host.chatError ?? null).toBe(
    owned
      ? "Couldn’t save the previous draft. Keep this tab open or copy it before reloading."
      : null,
  );
  expect(host.lastError ?? null).toBe(host.chatError ?? null);
  expect(host.request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
});

it.each([
  ["followup", "in_flight"],
  [undefined, "started"],
] as const)("keeps the active reply on a %s %s custody ACK", async (queueMode, status) => {
  const acknowledgement = createDeferred<{ runId: string; status: string }>();
  const activeReply = {
    chatRunId: "active-reply",
    chatStream: "Already visible response text",
    chatStreamStartedAt: 100,
    chatStreamSegments: [{ text: "Earlier live commentary", ts: 90, itemId: "commentary" }],
    chatRunStartup: { state: "activity" as const, runId: "active-reply" },
  };
  const host = chat.makeChatHost({
    ...structuredClone(activeReply),
    chatMessage: "A follow-up",
    requestHandlers: { "chat.send": () => acknowledgement.promise },
  });
  const sending = handleSendChat(host, undefined, { followUpMode: queueMode });
  await vi.waitFor(() => chat.expectRpc(host.request, "chat.send", expect.anything(), false));
  expect(host.chatStream).toBe("Already visible response text");
  acknowledgement.resolve({ runId: "accepted-input", status });
  await sending;
  expect(host).toMatchObject(activeReply);
});

it.each([false, true])("retries only confirmed versions (edited: %s)", async (edited) => {
  const key = "agent:main:confirmed";
  const newer = "A newer unconfirmed edit";
  const history = createDeferred<ChatHistoryResult>();
  const consent = createDeferred<boolean>();
  const ownerChecked = createDeferred();
  const host = chat.makeChatHost({
    sessionKey: key,
    assistantAgentId: "main",
    currentSessionId: "s1",
    requestHandlers: {
      "chat.history": () => history.promise,
      "chat.send": { status: "started", runId: "confirmed" },
    },
  });
  onTestFinished(() => host.sessions.dispose());
  host.captureComposerRecoveryOwner = () => ({
    resolveOwner: () => {
      ownerChecked.resolve();
      return host;
    },
    retainedAttachmentIds: () => new Set(),
  });
  const item = queued("confirmed", "The message I confirmed", 1, "failed", {
    sessionKey: key,
    agentId: "main",
    storageScope: outboxStorageScope(host),
  });
  const loading = loadChatHistory(host, { deferBranches: true });
  const historyState = getChatHistoryLoadState(host);
  assert(historyState.phase === "in-flight", "Expected the pending history owner");
  prepareInitialTurnHandoff(key, item, consent.promise);
  admitInitialTurnHandoff(host, key);
  consent.resolve(true);
  await ownerChecked.promise;
  const edit = historyState.promise.then(() => {
    if (edited) {
      chatOutboxOwner(host).change(host, item.id, (row) => ({ ...row, text: newer }), true);
    }
  });
  history.resolve({
    messages: [],
    sessionInfo: { key, sessionId: "s1", kind: "direct", activeLeafEntryId: "leaf", updatedAt: 1 },
  });
  await Promise.all([loading, edit]);
  await afterMicrotasks();
  if (edited) {
    expect(chat.requestCalls(host.request, "chat.send")).toEqual([]);
    expect(readQueuedMessageById(host, item.id)?.text).toBe(newer);
  } else {
    await vi.waitFor(() =>
      expect(chat.findChatSendPayload(host)).toMatchObject({ message: item.text }),
    );
    expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1);
  }
});

it.each([
  ["agent:main:main:thread:$Ab", false],
  ["agent:main:main:thread:$Ab", true],
  ["agent:main:matrix:direct:@alice:example.org:thread:$Ab", false],
  ["agent:main:matrix:direct:@alice:example.org:thread:$Ab", true],
] as const)("sends a fresh opaque route %s with sibling hold %s", async (first, held) => {
  const second = first.slice(0, -2) + "ab";
  const host = chat.makeChatHost({
    sessionKey: first,
    currentSessionId: "matrix-first",
    chatMessage: "Fresh first-thread input",
    sessionsResult: sessionsResult([
      { key: first, sessionId: "matrix-first", kind: "direct", updatedAt: 2 },
      {
        key: second,
        sessionId: "matrix-second",
        kind: "direct",
        updatedAt: 1,
        providerReview: held
          ? {
              id: "sibling-review",
              runId: "sibling-run",
              explanation: "Review the sibling only.",
              continuationMessage: "Continue the sibling.",
              canContinue: true,
            }
          : undefined,
      },
    ]),
    requestHandlers: { "chat.send": { status: "started", runId: "first-run" } },
  });
  await handleSendChat(host);
  expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(chat.findChatSendPayload(host)).toMatchObject({
    sessionKey: first,
    sessionId: "matrix-first",
    message: "Fresh first-thread input",
  });
  expect(host.chatError).toBeNull();
});

it.each(["started", "ok", "error", "rejection"] as const)(
  "keeps delayed %s settlement in its original opaque thread",
  async (status) => {
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const acknowledgement = createDeferred<{ status: string; runId: string; error?: string }>();
    const siblingMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Sibling transcript" }],
    };
    const host = chat.makeChatHost({
      sessionKey: first,
      currentSessionId: "matrix-first",
      chatMessage: "First-thread input",
      requestHandlers: { "chat.send": () => acknowledgement.promise },
    });
    cacheChatSessionSnapshot(
      host.chatMessagesBySession!,
      host,
      { sessionKey: first },
      {
        messages: [],
        sessionId: "matrix-first",
        pagination: { hasMore: false, completeSnapshot: true },
      },
    );
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      acknowledgement.resolve({ status: "started", runId: "first-run" });
      await sending;
    });
    await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1));
    host.sessionKey = second;
    host.currentSessionId = status === "ok" ? null : "matrix-second";
    host.chatMessage = "Sibling draft";
    host.chatMessages = [siblingMessage];
    host.chatRunId = null;
    host.chatError = "Sibling error";
    host.lastError = "Sibling last error";
    const sibling = structuredClone({
      chatMessage: host.chatMessage,
      chatMessages: host.chatMessages,
      chatRunId: host.chatRunId,
      chatSending: false,
      chatSendingScopeKey: null,
      chatError: host.chatError,
      lastError: host.lastError,
    });
    if (status === "rejection") {
      acknowledgement.reject(new Error("First-thread transport failure"));
    } else {
      acknowledgement.resolve({
        status,
        runId: "first-run",
        error: "First-thread terminal failure",
      });
    }
    await sending;
    expect(host).toMatchObject(sibling);
    expect(chat.requestCalls(host.request, "chat.history")).toEqual([]);
    expect(chat.requestCalls(host.request, "chat.startup")).toEqual([]);
    if (status === "ok" || status === "started") {
      expect(
        JSON.stringify(
          readChatMessagesFromCache(host.chatMessagesBySession!, host, {
            sessionKey: first,
            agentId: "main",
          }),
        ),
      ).toContain("First-thread input");
      expect(host.chatQueue).toEqual([]);
    } else {
      expect(listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue)).toEqual([
        expect.objectContaining({
          text: "First-thread input",
          sendState: "failed",
          sendError: expect.any(String),
        }),
      ]);
    }
  },
);

it("keeps legacy Retry busy state on its requesting conversation", async () => {
  const requested = "agent:main:main:thread:$Ab";
  const stored = "agent:main:main:thread:$ab";
  const ack = createDeferred<{ status: string; runId: string; messageSeq?: number }>();
  const host = chat.makeChatHost({
    sessionKey: requested,
    currentSessionId: "legacy-session",
    requestHandlers: { "chat.send": () => ack.promise },
  });
  const item = queued("legacy-input", "Legacy input", 1, "waiting-reconnect", {
    sessionKey: stored,
    agentId: "main",
    sendAttempts: 1,
    sendRunId: "legacy-run",
    sessionId: "legacy-session",
  });
  const admission = captureChatOutboxAdmission(host, stored, "main");
  expect(admitStoredChatComposerQueueItemResult(host, admission, item)).toBe("admitted");
  const sending = sendQueuedChatMessage(host, item.id, {
    routingSessionKey: requested,
    allowActiveRunSend: true,
  });
  onTestFinished(async () => {
    ack.resolve({ status: "ok", runId: "legacy-run", messageSeq: 1 });
    await sending;
  });
  await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1));
  expect(chat.findChatSendPayload(host).sessionKey).toBe(stored);
  expect(readQueuedMessageById(host, item.id)?.routingSessionKey).toBeUndefined();
  expect(host.chatSending).toBe(true);
  const { syncChatSending } = await import("./chat-send-state.ts");
  host.sessionKey = stored;
  syncChatSending(host);
  expect(host.chatSending).toBe(false);
  host.sessionKey = requested;
  syncChatSending(host);
  expect(host.chatSending).toBe(true);
  ack.resolve({ status: "ok", runId: "legacy-run", messageSeq: 1 });
  await sending;
  expect(host.chatSending).toBe(false);
});

it.each(["ok", "error", "rejection"] as const)(
  "keeps automatic legacy %s settlement off a case-distinct conversation",
  async (status) => {
    const selected = "agent:main:main:thread:$Ab";
    const stored = "agent:main:main:thread:$ab";
    const ack = createDeferred<{ status: string; runId: string; messageSeq?: number }>();
    const host = chat.makeChatHost({
      sessionKey: selected,
      currentSessionId: "selected-session",
      chatMessage: "Unrelated draft",
      chatError: "Unrelated error",
      requestHandlers: { "chat.send": () => ack.promise },
    });
    const item = queued("automatic-legacy", "Automatic legacy input", 1, "waiting-reconnect", {
      sessionKey: stored,
      agentId: "main",
      sendAttempts: 1,
      sendRunId: "legacy-run",
      sessionId: "legacy-session",
    });
    const admission = captureChatOutboxAdmission(host, stored, "main");
    expect(admitStoredChatComposerQueueItemResult(host, admission, item)).toBe("admitted");
    const sending = sendQueuedChatMessage(host, item.id);
    onTestFinished(async () => {
      ack.resolve({ status: "ok", runId: "legacy-run", messageSeq: 1 });
      await sending;
    });
    await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1));
    expect(chat.findChatSendPayload(host)).toMatchObject({
      sessionKey: stored,
      sessionId: "legacy-session",
    });
    expect(host.chatSending).toBe(false);
    const { syncChatSending } = await import("./chat-send-state.ts");
    host.sessionKey = stored;
    syncChatSending(host);
    expect(host.chatSending).toBe(true);
    host.sessionKey = selected;
    syncChatSending(host);
    expect(host.chatSending).toBe(false);
    if (status === "rejection") {
      ack.reject(new Error("Synthetic legacy transport failure"));
    } else {
      ack.resolve({ status, runId: "legacy-run", messageSeq: status === "ok" ? 1 : undefined });
    }
    await sending;
    expect(host).toMatchObject({
      chatSending: false,
      chatMessage: "Unrelated draft",
      chatRunId: null,
      chatError: "Unrelated error",
    });
  },
);

it.each([false, true])(
  "projects legacy delivery into retained panes (explicit Retry: %s)",
  async (retry) => {
    const selected = "agent:main:main:thread:$Ab";
    const stored = "agent:main:main:thread:$ab";
    const ack = createDeferred<{ status: string; runId: string; messageSeq: number }>();
    const host = chat.makeChatHost({
      sessionKey: selected,
      requestHandlers: { "chat.send": () => ack.promise },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const item = queued("retained-legacy", "Retained legacy input", 1, "waiting-reconnect", {
      sessionKey: stored,
      agentId: "main",
      sendAttempts: 1,
      sendRunId: "retained-legacy-run",
      sessionId: "legacy-session",
    });
    expect(
      admitStoredChatComposerQueueItemResult(
        host,
        captureChatOutboxAdmission(host, stored, "main"),
        item,
      ),
    ).toBe("admitted");
    const sending = sendQueuedChatMessage(
      host,
      item.id,
      retry ? { routingSessionKey: selected, allowActiveRunSend: true } : undefined,
    );
    onTestFinished(async () => {
      ack.resolve({ status: "ok", runId: "retained-legacy-run", messageSeq: 1 });
      await sending;
    });
    await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1));
    const destination = chat.makeChatHost({ sessionKey: stored, client: host.client });
    const sameRoute = chat.makeChatHost({ sessionKey: selected, client: host.client });
    onTestFinished(chatOutboxOwner(destination).subscribe(destination));
    onTestFinished(chatOutboxOwner(sameRoute).subscribe(sameRoute));
    expect(host.chatSending).toBe(retry);
    expect(sameRoute.chatSending).toBe(retry);
    expect(destination.chatSending).toBe(!retry);
    expect(chat.findChatSendPayload(host).sessionKey).toBe(stored);
    ack.resolve({ status: "ok", runId: "retained-legacy-run", messageSeq: 1 });
    await sending;
    expect([host.chatSending, sameRoute.chatSending, destination.chatSending]).toEqual([
      false,
      false,
      false,
    ]);
    expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

async function overlappingSends(second: string) {
  const first = "agent:main:main:thread:$Ab";
  const firstAck = createDeferred<{ status: string; runId: string }>();
  const secondAck = createDeferred<{ status: string; runId: string }>();
  const host = chat.makeChatHost({
    sessionKey: first,
    requestHandlers: {
      "chat.send": (params: unknown) =>
        chat.requireRecord(params, "chat.send params").message === "First input"
          ? firstAck.promise
          : secondAck.promise,
    },
  });
  const firstSessionId = host.currentSessionId;
  const admit = (id: string, text: string) => {
    const item = queued(id, text, 1, undefined, {
      sessionKey: host.sessionKey,
      routingSessionKey: host.sessionKey,
      agentId: "main",
    });
    const admission = captureChatOutboxAdmission(host, host.sessionKey, "main");
    expect(admitStoredChatComposerQueueItemResult(host, admission, item)).toBe("admitted");
    return sendQueuedChatMessage(host, item.id, { allowActiveRunSend: true });
  };
  const firstSend = admit("first-input", "First input");
  const sends = [firstSend];
  onTestFinished(async () => {
    firstAck.resolve({ status: "started", runId: "first-run" });
    secondAck.resolve({ status: "started", runId: "second-run" });
    await Promise.all(sends);
  });
  await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(1));
  const firstScope = host.chatSendingScopeKey;
  host.sessionKey = second;
  host.currentSessionId = "second-session";
  const secondSend = admit("second-input", "Second input");
  sends.push(secondSend);
  await vi.waitFor(() => expect(chat.requestCalls(host.request, "chat.send")).toHaveLength(2));
  const requests = chat.requestCalls(host.request, "chat.send");
  expect(
    requests.map(([, params]) => chat.requireRecord(params, "chat.send params").sessionKey),
  ).toEqual([first, second]);
  expect(
    new Set(
      requests.map(([, params]) => chat.requireRecord(params, "chat.send params").idempotencyKey),
    ).size,
  ).toBe(2);
  return {
    host,
    first,
    second,
    firstSessionId,
    firstScope,
    secondScope: host.chatSendingScopeKey,
    firstAck,
    secondAck,
    firstSend,
    secondSend,
  };
}

it.each(
  ["agent:main:main:thread:$ab", "agent:main:another"].flatMap((second) =>
    (["older-hidden", "newer-hidden", "selected-first"] as const).map((order) => ({
      second,
      order,
    })),
  ),
)("projects overlapping sends independently ($second, $order)", async ({ second, order }) => {
  const pending = await overlappingSends(second);
  const { host, first, firstSessionId, firstAck, secondAck, firstSend, secondSend } = pending;
  if (order === "older-hidden") {
    firstAck.resolve({ status: "started", runId: "first-run" });
    await firstSend;
    expect(host.chatSending).toBe(true);
    expect(host.chatSendingScopeKey).toBe(pending.secondScope);
    secondAck.resolve({ status: "started", runId: "second-run" });
    await secondSend;
  } else {
    host.sessionKey = first;
    host.currentSessionId = firstSessionId;
    if (order === "newer-hidden") {
      secondAck.resolve({ status: "started", runId: "second-run" });
      await secondSend;
      expect(host.chatSending).toBe(true);
      expect(host.chatSendingScopeKey).toBe(pending.firstScope);
      firstAck.resolve({ status: "started", runId: "first-run" });
      await firstSend;
    } else {
      firstAck.resolve({ status: "started", runId: "first-run" });
      await firstSend;
      expect(host.chatSending).toBe(false);
      host.sessionKey = second;
      host.currentSessionId = "second-session";
      const { syncChatSending } = await import("./chat-send-state.ts");
      syncChatSending(host);
      expect(host.chatSending).toBe(true);
      expect(host.chatSendingScopeKey).toBe(pending.secondScope);
      secondAck.resolve({ status: "started", runId: "second-run" });
      await secondSend;
    }
  }
  expect(host.chatSending).toBe(false);
  expect(host.chatSendingScopeKey).toBeNull();
});

it.each(["main", "global"] as const)(
  "records the canonical %s destination before defaults change",
  async (sessionKey) => {
    const host = chat.makeChatHost({
      sessionKey,
      connected: false,
      assistantAgentId: "main",
      chatMessage: "Retain canonical target",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      requestHandlers: {},
    });
    await handleSendChat(host);
    const before = listStoredChatOutboxes(host)[0]?.queue[0];
    expect(before).toMatchObject({
      routingSessionKey: sessionKey === "main" ? "agent:main:main" : "global",
      agentId: "main",
    });
    host.assistantAgentId = "other";
    host.agentsList = { defaultId: "other", mainKey: "workspace", scope: "per-sender", agents: [] };
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toEqual(before);
    expect(chat.requestCalls(host.request, "chat.send")).toEqual([]);
  },
);
