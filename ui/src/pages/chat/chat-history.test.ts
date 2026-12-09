// @vitest-environment node
import {
  GatewayProtocolRequestTimeoutError,
  reduceSessionProjection,
} from "@openclaw/gateway-client/browser";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { missingScopeErrorShape } from "../../../../packages/gateway-protocol/src/schema/error-codes.js";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsRewindResult } from "../../api/types.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { rewindChatHistory, switchChatHistoryBranch } from "./chat-history-actions.ts";
import { loadOlderChatHistoryPage } from "./chat-history-request.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { holdReconnectPublication } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import {
  activeHistory as emptyActiveHistory,
  createState,
  type TestState,
} from "./chat-history.inflight.test-support.ts";
import { loadChatHistory, type ChatEventPayload } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import { getChatSessionProjection, publishChatSessionProjection } from "./history-merge.ts";
import { handleChatDraftChange } from "./input-history.ts";
import {
  dismissChatRunError,
  reconcileChatRunFromSessionRow,
  reconcileChatRunLifecycle,
} from "./run-lifecycle.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
  type ChatMessageCache,
} from "./session-message-cache.ts";

function activeHistory(runId: string) {
  const history = emptyActiveHistory(runId);
  history.inFlightRun!.text = "intentionally ignored on web";
  return history;
}
const message = (role: "assistant" | "user", text: string, metadata?: Record<string, unknown>) => ({
  role,
  content: [{ type: "text", text }],
  ...(metadata ? { __openclaw: metadata } : {}),
});
function withSessions<T extends object>(history: ChatHistoryResult, methods: T) {
  const state = createState(history);
  return Object.assign(state, {
    sessions: Object.assign(state.sessions, {
      refreshReplacement: vi.fn(async () => null),
      ...methods,
    }),
  });
}
function cached(state: TestState, messages = state.chatMessages) {
  const cache: ChatMessageCache = new Map();
  state.chatMessagesBySession = cache;
  cacheChatSessionSnapshot(
    cache,
    state,
    { sessionKey: state.sessionKey },
    {
      messages,
      pagination: { hasMore: false, completeSnapshot: true },
      sessionId: "old-session",
    },
  );
  return () => readChatMessagesFromCache(cache, state, { sessionKey: state.sessionKey });
}
function publishLive(
  state: TestState,
  live: unknown,
  scope: ReturnType<typeof getChatSessionProjection>["scope"] = { sessionKey: state.sessionKey },
) {
  const projection = reduceSessionProjection(getChatSessionProjection(state, scope), {
    type: "messagePersisted",
    message: live,
    scope,
  });
  publishChatSessionProjection(state, projection);
  state.chatMessages = [...projection.messages];
}
function rewindState(history: ChatHistoryResult, response: Promise<SessionsRewindResult>) {
  const state = withSessions(history, { rewind: vi.fn(() => response) });
  return Object.assign(state, {
    handleChatDraftChange: vi.fn((next: string, mentions?: ChatState["chatMentions"]) =>
      handleChatDraftChange(state, next, mentions),
    ),
  });
}
const rewind = (state: ReturnType<typeof rewindState>) =>
  rewindChatHistory(state, "user-entry", new ChatAttachmentReadLifecycle(() => {}));

it("preserves prepared quiet activity through older pages", async () => {
  const result = {
    role: "toolResult",
    toolCallId: "wait",
    toolName: "sessions_yield",
    content: [{ type: "text", text: "Waiting finished" }],
    __openclaw: { id: "wait-result", seq: 3 },
  };
  const state = createState({
    messages: [result],
    activity: [{ messageId: "wait-result", items: [] }],
  });
  const expected = [{ ...result, activity: [] }];
  expect((await loadOlderChatHistoryPage(state, { cursor: "older-1" }))?.messages).toEqual(
    expected,
  );
  expect(result).not.toHaveProperty("activity");
});

it.each([100, 101, 107])(
  "reuses the startup receipt during browser history restore (opening starts at %i)",
  async (openingStart) => {
    const entries = (start: number, end: number) =>
      Array.from({ length: end - start + 1 }, (_, index) => {
        const seq = start + index;
        return message("assistant", `History entry ${seq}`, {
          id: `history-${seq}`,
          seq,
          transcriptPosition: { source: "history", rawSeq: seq },
        });
      });
    const end = openingStart + 23;
    const row = {
      key: "agent:main:warm",
      kind: "direct" as const,
      sessionId: "warm-session",
      activeLeafEntryId: `history-${end}`,
      updatedAt: 1,
    };
    const initialHistory = {
      messages: entries(openingStart, end),
      sessionInfo: row,
      sessionId: row.sessionId,
      hasMore: true,
      olderCursor: "older-than-opening",
      nextOffset: 24,
      totalMessages: end,
    };
    const state = Object.assign(createState(initialHistory), { sessionKey: "agent:main:warm" });
    const response = createDeferred<Awaited<ReturnType<typeof state.sessions.subscribeMessages>>>();
    const subscription = vi
      .spyOn(state.sessions, "subscribeMessages")
      .mockReturnValue(response.promise);
    const request = vi.spyOn(state.client!, "request").mockResolvedValue({
      kind: "delta",
      deltaCursor: "advanced-history-cursor",
      messages: entries(101, end).map((entry, index) => ({
        message: entry,
        messageId: `history-${101 + index}`,
        messageSeq: 101 + index,
      })),
      sessionInfo: row,
    });
    const ready = syncSelectedSessionMessageSubscription(state, { initialHistory: true });

    applyChatCacheSnapshot(state, {
      sessionId: initialHistory.sessionId,
      messages: entries(99, 100),
      displayedLeafEntryId: "history-100",
      pagination: {
        hasMore: true,
        olderCursor: "older-than-held",
        totalMessages: 100,
        nextOffset: 2,
      },
      deltaCursor: "restored-history-cursor",
    });
    const opening = loadChatHistory(state, { startup: true, deferBranches: true });
    response.resolve({
      key: state.sessionKey,
      agentId: null,
      initialHistory: { ok: true, payload: initialHistory },
    });

    await ready;
    await opening;
    expect(subscription.mock.calls[0]?.[1]?.initialHistory?.limit).toBe(24);
    expect(request.mock.calls.map(([method, params]) => ({ method, params }))).toMatchObject(
      openingStart === 100
        ? []
        : [{ method: "chat.startup", params: { cursor: "restored-history-cursor", limit: 80 } }],
    );
    expect(state.chatMessages).toEqual(entries(99, end));
  },
);

it("requests the configured default agent for the global workspace alias", async () => {
  const state = createState({ messages: [] });
  Object.assign(state, {
    sessionKey: "workspace",
    assistantAgentId: "work",
    agentsList: { defaultId: "main", mainKey: "workspace", scope: "global" },
  });
  const request = vi.spyOn(state.client!, "request");
  await loadChatHistory(state);
  expect(request).toHaveBeenCalledWith(
    "chat.history",
    expect.objectContaining({ sessionKey: "workspace", agentId: "main" }),
    expect.anything(),
  );
});

it("rewinds cached history and restores only valid composer attachments", async () => {
  const kept = message("assistant", "kept prefix");
  const result = {
    editorText: "@Alex edit this",
    editorAttachments: [
      { mimeType: "image/png", data: "aW1hZ2U=" },
      { mimeType: "application/pdf", data: "JVBERi0xLjQK", fileName: "report.pdf" },
      { mimeType: "not a mime", data: "aW1hZ2U=" },
      { mimeType: "image/png", data: "not base64!!" },
      { mimeType: "image/png", data: "A" },
    ],
  };
  const state = rewindState({ messages: [kept] }, Promise.resolve(result));
  state.sessionKey = "agent:main:rewind";
  state.chatMessages = [message("assistant", "stale tail")];
  state.chatMessage = "@Alex current draft";
  state.chatMentions = [{ profileId: "alex-profile", start: 0, end: 5 }];
  state.chatAttachments = [{ id: "old", mimeType: "image/jpeg", dataUrl: "data:old" }];
  const readCache = cached(state);
  expect(await rewind(state)).toEqual(result);
  expect(state.chatMessage).toBe(result.editorText);
  expect(state.chatMentions).toEqual([]);
  expect(state.chatAttachments).toEqual([
    {
      id: expect.stringMatching(/^att-/),
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,aW1hZ2U=",
    },
    {
      id: expect.stringMatching(/^att-/),
      mimeType: "application/pdf",
      fileName: "report.pdf",
      dataUrl: "data:application/pdf;base64,JVBERi0xLjQK",
    },
  ]);
  expect(state.chatMessages).toEqual([kept]);
  expect(readCache()).toEqual([kept]);
});

it("invalidates a rewind's source cache without changing the newly selected draft", async () => {
  const state = rewindState({ messages: [] }, Promise.resolve({}));
  state.sessionKey = "agent:main:source";
  const source = state.sessionKey;
  cached(state, [message("assistant", "stale source tail")]);
  state.sessions.rewind.mockImplementation(async () => {
    state.sessionKey = "agent:main:next";
    return { editorText: "source draft" };
  });
  expect(await rewind(state)).toBeNull();
  expect(
    readChatMessagesFromCache(state.chatMessagesBySession!, state, { sessionKey: source }),
  ).toEqual([]);
  expect(state.handleChatDraftChange).not.toHaveBeenCalled();
});

it("reconciles committed rewind history without overwriting a replacement draft", async () => {
  const pending = createDeferred<SessionsRewindResult>();
  const canonical = message("assistant", "canonical history after rewind");
  const state = rewindState({ messages: [canonical] }, pending.promise);
  state.chatMessages = [message("assistant", "stale history")];
  const loading = rewind(state);
  state.connectionEpoch += 2;
  state.chatMessage = "new connection draft";
  const attachments = [
    { id: "new", mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,bmV3" },
  ];
  state.chatAttachments = attachments;
  pending.resolve({ editorText: "stale rewind draft" });
  expect(await loading).toBeNull();
  expect(state.chatMessage).toBe("new connection draft");
  expect(state.chatAttachments).toEqual(attachments);
  expect(state.chatMessages).toEqual([canonical]);
  expect(state.handleChatDraftChange).not.toHaveBeenCalled();
});

it("retries branch metadata after a reconnect read fails", async () => {
  const state = withSessions(
    { messages: [] },
    {
      listBranches: vi
        .fn()
        .mockRejectedValueOnce(new Error("gateway hiccup"))
        .mockResolvedValue([
          { leafEntryId: "tip", headline: "tip", messageCount: 1, active: true },
        ]),
    },
  );
  state.chatBranchesSessionKey = state.sessionKey;
  state.chatBranchesConnectionEpoch = state.connectionEpoch - 1;
  await loadChatHistory(state);
  expect(state.chatBranchesConnectionEpoch).toBe(state.connectionEpoch - 1);
  await loadChatHistory(state);
  expect(state.chatBranchesSessionKey).toBe(state.sessionKey);
  expect(state.chatBranchesConnectionEpoch).toBe(state.connectionEpoch);
  expect(state.chatBranches).toHaveLength(1);
});

it("rejects in-flight history after switching branches on the same session", async () => {
  const pending = createDeferred<ChatHistoryResult>();
  const old = message("assistant", "private old branch");
  const next = message("assistant", "selected branch");
  const state = withSessions({ messages: [next] }, { switchBranch: vi.fn().mockResolvedValue({}) });
  state.sessionKey = "agent:main:branches";
  state.chatMessages = [old];
  vi.spyOn(state.client!, "request")
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ messages: [next] });
  const loading = loadChatHistory(state);
  await expect(switchChatHistoryBranch(state, "selected-leaf")).resolves.toBe(true);
  expect(state.chatMessages).toEqual([next]);
  pending.resolve({ messages: [old] });
  await loading;
  expect(state.chatMessages).toEqual([next]);
});

it("reconciles a committed branch switch after a same-client reconnect", async () => {
  const pending = createDeferred<object>();
  const next = message("assistant", "selected branch after reconnect");
  const state = withSessions({ messages: [next] }, { switchBranch: vi.fn(() => pending.promise) });
  state.chatMessages = [message("assistant", "stale branch")];
  const loading = switchChatHistoryBranch(state, "stale-leaf");
  state.connectionEpoch += 2;
  pending.resolve({});
  await expect(loading).resolves.toBe(false);
  expect(state.chatMessages).toEqual([next]);
});

it("coalesces stale history while distinct peer messages update the transcript", async () => {
  const pending = createDeferred<ChatHistoryResult>();
  const first = message("user", "shared prompt", { id: "web", idempotencyKey: "web:user", seq: 1 });
  const second = message("user", "shared prompt", {
    id: "tui",
    idempotencyKey: "tui:user",
    seq: 2,
  });
  const reply = message("assistant", "finished reply", { id: "reply", seq: 3 });
  const state = createState({ messages: [reply], sessionId: "session" });
  state.currentSessionId = "session";
  state.chatDisplayedLeafEntryId = undefined;
  state.chatMessages = [reply];
  const scope = { sessionKey: state.sessionKey, sessionId: "session", activeLeafEntryId: null };
  const request = vi.spyOn(state.client!, "request").mockReturnValue(pending.promise);
  publishLive(state, first, scope);
  const firstLoad = loadChatHistory(state);
  publishLive(state, second, scope);
  const secondLoad = loadChatHistory(state);
  expect(request).toHaveBeenCalledOnce();
  expect(state.chatMessages).toEqual([first, second, reply]);
  pending.resolve({ messages: [reply], sessionId: "session" });
  await Promise.all([firstLoad, secondLoad]);
  expect(request).toHaveBeenCalledOnce();
  expect(state.chatMessages).toEqual([first, second, reply]);
});

it.each([
  { previousLeaf: null, nextLeaf: "next-leaf" },
  { previousLeaf: "previous-leaf", nextLeaf: null },
])(
  "never leaks transcript rows across $previousLeaf -> $nextLeaf",
  async ({ previousLeaf, nextLeaf }) => {
    const next = message("user", "selected branch", { id: "next", seq: 5 });
    const state = createState({
      messages: [next],
      hasMore: true,
      nextOffset: 2,
      totalMessages: 6,
      sessionInfo: {
        key: "main",
        kind: "direct",
        updatedAt: 1,
        sessionId: "session",
        activeLeafEntryId: nextLeaf,
      },
    });
    state.currentSessionId = "session";
    state.chatDisplayedLeafEntryId = previousLeaf;
    state.chatHistoryPagination = { hasMore: true, nextOffset: 2, totalMessages: 5 };
    state.chatMessages = [
      message("user", "private previous branch", { id: "previous", seq: 4 }),
      message("user", "private pending", { idempotencyKey: "old:user" }),
    ];
    publishLive(state, message("assistant", "private live reply", { id: "live", seq: 5 }), {
      sessionKey: state.sessionKey,
      sessionId: "session",
      activeLeafEntryId: previousLeaf,
    });
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([next]);
    expect(state.chatDisplayedLeafEntryId).toBe(nextLeaf);
  },
);

it("keeps an overlapping loaded history window when compaction advances its leaf", async () => {
  const prompt = message("user", "Keep the verified discussion visible.", {
    id: "prompt",
    seq: 100,
    transcriptPosition: { source: "history", rawSeq: 100 },
  });
  const answer = message("assistant", "The earlier verification is complete.", {
    id: "answer",
    seq: 101,
    transcriptPosition: { source: "history", rawSeq: 101 },
  });
  const tool = message("assistant", "Inspecting the next check.", {
    id: "tool",
    seq: 102,
    transcriptPosition: { source: "history", rawSeq: 102 },
  });
  const compact = {
    role: "system",
    __openclaw: {
      id: "compact",
      seq: 103,
      kind: "compaction",
      transcriptPosition: { source: "history", rawSeq: 103 },
    },
  };
  const row = {
    key: "main",
    kind: "direct" as const,
    updatedAt: 1,
    sessionId: "session",
    hasActiveRun: true,
    activeRunIds: ["goal-run"],
    status: "running" as const,
  };
  const state = createState({ messages: [] });
  const request = vi
    .spyOn(state.client!, "request")
    .mockResolvedValueOnce({
      messages: [prompt, answer, tool],
      sessionInfo: { ...row, activeLeafEntryId: "tool" },
      deltaCursor: "before-compact",
      hasMore: true,
      olderCursor: "older:held",
      nextOffset: 3,
      totalMessages: 102,
    })
    .mockResolvedValueOnce({ kind: "reset" })
    .mockResolvedValueOnce({
      messages: [tool, compact],
      sessionInfo: { ...row, activeLeafEntryId: "compact" },
      deltaCursor: "after-compact",
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 2,
      totalMessages: 103,
    });
  await loadChatHistory(state);
  await loadChatHistory(state);
  expect(state.chatMessages).toEqual([prompt, answer, tool, compact]);
  expect(state.chatMessages[0]).toBe(prompt);
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    olderCursor: "older:held",
    nextOffset: 4,
    totalMessages: 103,
  });
  expect(request).toHaveBeenCalledTimes(3);
});

it("recovers a paged held window when the compaction tail starts at an unheld tool result", async () => {
  const prompt = message("user", "Keep the deployment context", {
    id: "prompt",
    seq: 2000,
    transcriptPosition: { source: "history", rawSeq: 2000 },
  });
  const call = message("assistant", "Running the check", {
    id: "call",
    seq: 2001,
    transcriptPosition: { source: "history", rawSeq: 2001 },
  });
  const result = {
    role: "toolResult",
    content: "Check passed",
    __openclaw: {
      id: "result",
      seq: 2002,
      transcriptPosition: { source: "history", rawSeq: 2002 },
    },
  };
  const compact = {
    role: "system",
    __openclaw: {
      id: "compact",
      seq: 2003,
      kind: "compaction",
      transcriptPosition: { source: "history", rawSeq: 2003 },
    },
  };
  const row = { key: "main", kind: "direct" as const, updatedAt: 1, sessionId: "session" };
  const state = createState({ messages: [] });
  const request = vi
    .spyOn(state.client!, "request")
    .mockResolvedValueOnce({
      messages: [prompt, call],
      sessionInfo: { ...row, activeLeafEntryId: "call" },
      deltaCursor: "before-compact",
      hasMore: true,
      olderCursor: "older:held",
      nextOffset: 2,
      totalMessages: 2001,
    })
    .mockResolvedValueOnce({ kind: "reset" })
    .mockResolvedValueOnce({
      messages: [result, compact],
      sessionInfo: { ...row, activeLeafEntryId: "compact" },
      deltaCursor: "after-compact",
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 2,
      totalMessages: 2003,
    })
    .mockResolvedValueOnce({
      messages: [prompt, call],
      sessionId: row.sessionId,
      hasMore: true,
      olderCursor: "older:recovered",
      nextOffset: 4,
      totalMessages: 2003,
    });
  await loadChatHistory(state);
  await loadChatHistory(state);
  expect(state.chatMessages).toEqual([prompt, call, result, compact]);
  expect(request).toHaveBeenLastCalledWith(
    "chat.history",
    expect.objectContaining({ cursor: "older:tail" }),
    expect.anything(),
  );
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    olderCursor: "older:held",
    nextOffset: 4,
    totalMessages: 2003,
  });
});

it.each(["relocated branch activity", "rewrite generation"])(
  "replaces stale physical history after %s",
  async (change) => {
    const positioned = (id: string, rawSeq: number, source = "before") =>
      message("assistant", id, { id, seq: rawSeq, transcriptPosition: { source, rawSeq } });
    const anchor = positioned("B", 2);
    const activity = {
      role: "toolResult",
      content: "old branch activity",
      __openclaw: {
        id: "old-activity",
        seq: 4,
        transcriptPosition: {
          source: "before",
          rawSeq: 4,
          activity: { afterRawSeq: 1, scopeId: "scope", startOrder: 0 },
        },
      },
    };
    const old =
      change === "relocated branch activity"
        ? composeTranscriptDisplay([anchor, positioned("old-C", 3), activity])
        : [positioned("old-A", 1), anchor];
    const source = change === "rewrite generation" ? "after-rewrite" : "before";
    const next = [
      positioned("B", 2, source),
      positioned("D", 5, source),
      positioned("E", 6, source),
      positioned("F", 7, source),
    ];
    const row = { key: "main", kind: "direct" as const, updatedAt: 1, sessionId: "session" };
    const state = createState({ messages: [] });
    vi.spyOn(state.client!, "request")
      .mockResolvedValueOnce({
        messages: old,
        sessionInfo: { ...row, activeLeafEntryId: "old" },
        deltaCursor: "old",
        hasMore: true,
        olderCursor: "older:old",
        nextOffset: 3,
        totalMessages: 4,
      })
      .mockResolvedValueOnce({ kind: "reset" })
      .mockResolvedValueOnce({
        messages: next,
        sessionInfo: { ...row, activeLeafEntryId: "F" },
        deltaCursor: "next",
        hasMore: true,
        olderCursor: "older:next",
        nextOffset: 4,
        totalMessages: 7,
      });
    await loadChatHistory(state);
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual(next);
    if (change === "rewrite generation") {
      expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older:next" });
    }
  },
);

it.each(["unrelated tip", "sequence-only overlap", "window reset"])(
  "does not retain a loaded prefix across %s",
  async (change) => {
    const prompt = message("user", "Previous discussion", { id: "prompt", seq: 100 });
    const shared = message("assistant", "Shared row", {
      ...(change === "sequence-only overlap" ? {} : { id: "shared" }),
      seq: 102,
    });
    const replacement =
      change === "unrelated tip"
        ? message("assistant", "Other branch", { id: "other", seq: 103 })
        : shared;
    const row = { key: "main", kind: "direct" as const, updatedAt: 1, sessionId: "session" };
    const state = createState({ messages: [] });
    vi.spyOn(state.client!, "request")
      .mockResolvedValueOnce({
        messages: [prompt, shared],
        sessionInfo: { ...row, activeLeafEntryId: "previous" },
        deltaCursor: "previous",
        hasMore: true,
        olderCursor: "older:previous",
        nextOffset: 3,
        totalMessages: 102,
      })
      .mockResolvedValueOnce({ kind: "reset" })
      .mockResolvedValueOnce({
        messages: [replacement],
        sessionInfo: { ...row, activeLeafEntryId: "next" },
        windowReset: change === "window reset",
        hasMore: true,
        olderCursor: "older:next",
        nextOffset: change === "unrelated tip" ? 1 : 2,
        totalMessages: 103,
      });
    await loadChatHistory(state);
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([replacement]);
    expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older:next" });
  },
);

describe("full tail after a long live turn", () => {
  const prompt = message("user", "opening prompt", { id: "prompt", seq: 1 });
  const call = (seq: number) => message("assistant", `call ${seq}`, { id: `call-${seq}`, seq });
  const result = (seq: number) => ({
    role: "toolResult",
    content: [{ type: "text", text: `result ${seq}` }],
    __openclaw: { id: `result-${seq}`, seq },
  });
  const transcript = [prompt, call(2), result(3), call(4), result(5), call(6), call(7)];
  const sessionInfo = { key: "main", kind: "direct" as const, updatedAt: 1, sessionId: "session" };
  const tailFrom = (start: number, totalMessages = transcript.length) => ({
    messages: transcript.slice(start),
    hasMore: true,
    olderCursor: "older:tail",
    nextOffset: transcript.length - start,
    totalMessages,
    sessionInfo: { ...sessionInfo, hasActiveRun: false, status: "killed" as const },
  });

  async function loadAfterLiveTurn(
    tail: ChatHistoryResult,
    older: () => Promise<ChatHistoryResult>,
    {
      cursorReset = true,
      initialEnd = 1,
      previousLeaf,
      supersedeFallback = false,
    }: {
      cursorReset?: boolean;
      initialEnd?: number;
      previousLeaf?: string;
      supersedeFallback?: boolean;
    } = {},
  ) {
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatDisplayedLeafEntryId = undefined;
    const pages: ChatHistoryResult[] = [
      {
        messages: transcript.slice(0, initialEnd),
        totalMessages: initialEnd,
        deltaCursor: "before-stop",
        sessionInfo: { ...sessionInfo, hasActiveRun: true, activeLeafEntryId: previousLeaf },
      },
      tail,
      ...(supersedeFallback ? [tail] : []),
    ];
    const fallbackStarted = createDeferred();
    const fallbackResponse = createDeferred<ChatHistoryResult>();
    let deferFallback = supersedeFallback;
    const request = vi
      .spyOn(state.client!, "request")
      .mockImplementation(async (_method, params) => {
        const cursor = (params as { cursor?: string }).cursor;
        if (cursor === "older:tail") {
          return older();
        }
        // Stop persists an aborted reply, so the delta cursor resets to a bounded tail.
        if (cursor === "before-stop" && cursorReset) {
          return { kind: "reset" };
        }
        const page = pages.shift();
        if (deferFallback && page === tail) {
          deferFallback = false;
          fallbackStarted.resolve();
          return fallbackResponse.promise;
        }
        return page;
      });
    await loadChatHistory(state);
    // Live rows carry assistant turns only; tool results arrive as activity.
    const scope = {
      sessionKey: state.sessionKey,
      sessionId: "session",
      activeLeafEntryId: previousLeaf ?? null,
    };
    for (const row of [call(2), call(4), call(6)]) {
      publishLive(state, row, scope);
    }
    const loading = loadChatHistory(state);
    if (supersedeFallback) {
      await fallbackStarted.promise;
      const refreshed = loadChatHistory(state, { supersedeInFlight: true });
      fallbackResponse.resolve(tail);
      await refreshed;
    }
    await loading;
    return { state, request };
  }

  it.each([
    ["after a row the pane never held", 2],
    ["at a row the pane held live", 3],
  ])("reads the gap when the tail starts %s", async (_case, start) => {
    const { state, request } = await loadAfterLiveTurn(tailFrom(start), async () => ({
      messages: transcript.slice(0, start),
      totalMessages: transcript.length,
      sessionInfo,
    }));
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "before-stop" }),
      expect.anything(),
    );
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "older:tail" }),
      expect.anything(),
    );
    expect(state.chatMessages).toEqual(transcript);
    expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 7 });
  });

  it("restores the held prefix when Stop advances the leaf within the prior read", async () => {
    const tail = tailFrom(2);
    const older = vi.fn(async () => ({ messages: transcript.slice(0, 2), sessionInfo }));
    const { state } = await loadAfterLiveTurn(
      { ...tail, sessionInfo: { ...tail.sessionInfo, activeLeafEntryId: "stopped-leaf" } },
      older,
      { initialEnd: 4, previousLeaf: "running-leaf" },
    );
    expect(state.chatMessages).toEqual(transcript);
    expect(older).toHaveBeenCalledOnce();
    expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 7 });
  });

  it("restores the held prefix when a refresh supersedes the Stop fallback", async () => {
    const tail = tailFrom(2);
    const older = vi.fn(async () => ({ messages: transcript.slice(0, 2), sessionInfo }));
    const { state } = await loadAfterLiveTurn(
      { ...tail, sessionInfo: { ...tail.sessionInfo, activeLeafEntryId: "stopped-leaf" } },
      older,
      { initialEnd: 4, previousLeaf: "running-leaf", supersedeFallback: true },
    );
    expect(state.chatMessages).toEqual(transcript);
    expect(older).toHaveBeenCalledOnce();
    expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 7 });
  });

  it("keeps the retryable boundary when the gap read fails", async () => {
    const { state } = await loadAfterLiveTurn(tailFrom(2), async () => {
      throw new Error("offline");
    });
    expect(state.chatMessages).not.toContainEqual(prompt);
    expect(state.chatHistoryPagination).toEqual({
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 5,
      totalMessages: 7,
    });
    expect(state.lastError).toBeNull();
  });

  it.each([
    ["the full read did not follow a cursor reset", tailFrom(2), { cursorReset: false }],
    ["the gap exceeds one older page", tailFrom(2, 2000), {}],
  ])("keeps the lazy boundary when %s", async (_case, tail, options) => {
    const older = vi.fn(async () => ({ messages: transcript.slice(0, 2), sessionInfo }));
    const { state } = await loadAfterLiveTurn(tail, older, options);
    expect(older).not.toHaveBeenCalled();
    expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older:tail" });
  });
});

it("clears live projection ownership after history access is denied", async () => {
  const state = createState({ messages: [] });
  const scopeError = missingScopeErrorShape({
    missingScope: "operator.read",
    requiredScopes: ["operator.read"],
  });
  vi.spyOn(state.client!, "request")
    .mockRejectedValueOnce(new GatewayRequestError(scopeError))
    .mockResolvedValueOnce({ messages: [] });
  publishLive(state, message("user", "private prompt", { id: "private", seq: 1 }));
  await loadChatHistory(state);
  expect(state.chatMessages).toEqual([]);
  await loadChatHistory(state);
  expect(state.chatMessages).toEqual([]);
});

it("materializes live commentary when history replaces active tool activity", async () => {
  const result = { role: "toolResult", toolCallId: "call-1", content: "tool output", timestamp: 3 };
  const state = createState({
    ...activeHistory("run-live"),
    messages: [{ role: "user", content: "do it", timestamp: 1 }, result],
  });
  state.chatRunId = "run-live";
  state.settings = { ...state.settings, chatPersistCommentary: false };
  state.chatStreamSegments = [{ text: "Checking the workspace", ts: 2, itemId: "preamble-live" }];
  state.toolStreamOrder = ["call-1"];
  state.toolStreamById.set("call-1", {
    toolCallId: "call-1",
    runId: "run-live",
    name: "read",
    startedAt: 2,
    receivedAt: 2,
    message: result,
  });
  state.chatToolMessages = [result];
  await loadChatHistory(state);
  expect(state.chatMessages).toContainEqual(
    expect.objectContaining({
      openclawStreamFallback: expect.objectContaining({ itemId: "preamble-live" }),
    }),
  );
  expect(state.chatStreamSegments).toEqual([]);
});

describe("chat history run errors", () => {
  const row = (overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow => ({
    key: "main",
    kind: "direct",
    updatedAt: 2,
    status: "failed",
    hasActiveRun: false,
    lastRunId: "run",
    lastRunError: "Workspace preparation failed",
    ...overrides,
  });
  const notice = (content: string, details = {}, customType = "run-failed-before-reply") => ({
    role: "custom",
    customType,
    content,
    details,
    __openclaw: { id: "failure", seq: 1, runId: "run" },
  });
  function host(
    history: ChatHistoryResult | (() => ChatHistoryResult | Promise<ChatHistoryResult>),
  ) {
    const state = makeChatHost({
      sessionKey: "main",
      requestHandlers: { "chat.history": history },
    });
    onTestFinished(() => reconcileChatRunLifecycle(state, { clearRunStatus: true }));
    return state;
  }
  function emit(
    state: ReturnType<typeof host>,
    runId: string,
    event: Omit<ChatEventPayload, "sessionKey" | "runId">,
  ) {
    handleChatGatewayEvent(state, { sessionKey: "main", runId, ...event });
  }

  it.each([
    { snapshotStatus: "failed", newerState: "failed", requestOrder: "before" },
    { snapshotStatus: "done", newerState: "completed", requestOrder: "after" },
  ] as const)(
    "keeps newer $newerState over $snapshotStatus history requested $requestOrder it",
    async ({ snapshotStatus, newerState, requestOrder }) => {
      const response = createDeferred<ChatHistoryResult>();
      const state = host(() => response.promise);
      emit(
        state,
        "2",
        snapshotStatus === "done"
          ? { state: "final", message: { role: "assistant", content: "Old reply" } }
          : { state: "error", errorMessage: "Old failure" },
      );
      let loading = requestOrder === "before" ? loadChatHistory(state) : undefined;
      emit(state, "1", { state: "delta", deltaText: "New reply" });
      emit(
        state,
        "1",
        newerState === "completed"
          ? { state: "final", message: { role: "assistant", content: "New reply" } }
          : { state: "error", errorMessage: "Current full diagnostic" },
      );
      const currentError = state.chatRunError;
      loading ??= loadChatHistory(state);
      response.resolve({
        messages: [],
        sessionInfo: row({
          status: snapshotStatus,
          lastRunId: "2",
          lastRunError: snapshotStatus === "failed" ? "Old failure" : undefined,
        }),
      });
      await loading;
      expect(state.chatRunError).toEqual(currentError);
      expect(state.chatRunId).toBeNull();
    },
  );

  it("recovers a missed timeout after session publication settles the active run", async () => {
    const sessionInfo = row({ status: "timeout" });
    const state = host({ messages: [], sessionInfo });
    emit(state, "run", { state: "delta", deltaText: "Working" });
    reconcileChatRunFromSessionRow(state, sessionInfo, { publishRunStatus: false });
    expect(state.chatRunId).toBeNull();
    expect(state.chatRunError).toMatchObject({ runId: "run", summary: sessionInfo.lastRunError });
    await loadChatHistory(state);
    expect(state.chatRunError?.summary).toContain(sessionInfo.lastRunError);
    dismissChatRunError(state);
    await loadChatHistory(state);
    expect(state.chatRunError).toBeNull();
    expect(getChatSessionProjection(state).runs.run).toMatchObject({
      status: "timeout",
      errorMessage: sessionInfo.lastRunError,
    });
  });

  it("preserves a same-run late diagnostic received during successful history", async () => {
    const response = createDeferred<ChatHistoryResult>();
    const state = host(() => response.promise);
    emit(state, "run", { state: "delta" });
    emit(state, "run", {
      state: "final",
      message: { role: "assistant", content: "Delivered answer" },
    });
    const loading = loadChatHistory(state);
    emit(state, "run", { state: "error", errorMessage: "Full late diagnostic after delivery" });
    const diagnostic = state.chatRunError;
    expect(diagnostic?.summary).toContain("Full late diagnostic after delivery");
    response.resolve({
      messages: [],
      sessionInfo: row({ status: "done", lastRunError: undefined }),
    });
    await loading;
    expect(state.chatRunError).toEqual(diagnostic);
    expect(state.chatRunId).toBeNull();
  });

  it("retains a newer-run diagnostic when a completed run delivers another final", () => {
    const state = host({ messages: [] });
    emit(state, "run", { state: "delta" });
    emit(state, "run", { state: "final", message: { role: "assistant", content: "First answer" } });
    emit(state, "newer-run", {
      state: "error",
      errorMessage: "Diagnostic that must remain visible",
    });
    const diagnostic = state.chatRunError;
    expect(diagnostic?.summary).toContain("Diagnostic that must remain visible");
    emit(state, "run", { state: "final", message: { role: "assistant", content: "Late answer" } });
    expect(state.chatMessages).toContainEqual(expect.objectContaining({ content: "Late answer" }));
    expect(state.chatRunId).toBeNull();
    expect(state.chatRunError).toEqual(diagnostic);
  });

  it("restores contention diagnostics separately from transcript text", async () => {
    const summary = "The turn was interrupted while the server was busy.";
    const diagnostic = "State lifecycle acquisition remained busy.";
    const state = host({
      messages: [notice(summary, { errorKind: "state_contention", diagnostic })],
      sessionInfo: row({ lastRunError: summary }),
    });
    await loadChatHistory(state);
    expect(state.chatRunError).toMatchObject({
      kind: "state_contention",
      runId: "run",
      summary: `${summary}\n\n${diagnostic}`,
    });
    expect(state.chatMessages).toContainEqual(expect.objectContaining({ content: summary }));
  });
});

it.each([true, false])(
  "reconciles cursorless history with a compact tail (overlap: %s)",
  async (overlap) => {
    const row = (seq: number) =>
      message("assistant", `Answer ${seq}`, {
        id: `answer-${seq}`,
        seq,
        transcriptPosition: { source: "history", rawSeq: seq },
        ...(seq === 6 ? { runId: "missed", runTerminal: true } : {}),
      });
    const queued = {
      id: "queued-input",
      runId: "queued-run",
      acceptedAt: 1,
      state: "queued",
      queued: true,
      message: message("user", "Follow up"),
    };
    const page = (start: number, end: number) => ({
      sessionId: "session",
      sessionInfo: { key: "main", kind: "direct" as const, sessionId: "session", updatedAt: end },
      messages: Array.from({ length: end - start + 1 }, (_, i) => row(start + i)),
      hasMore: true,
      nextOffset: end - start + 1,
      olderCursor: `before-${start}`,
      totalMessages: end,
      pendingInputs:
        end === 4
          ? { items: [queued], queuedCount: 1, total: 1 }
          : { items: [], queuedCount: 0, total: 0 },
    });
    const state = createState({ messages: [] });
    const request = vi
      .spyOn(state.client!, "request")
      .mockResolvedValueOnce(page(2, 4))
      .mockResolvedValueOnce(page(overlap ? 4 : 5, 6))
      .mockResolvedValueOnce(page(2, 6));
    await loadChatHistory(state, { deferBranches: true });
    expect(state.chatPendingInputs?.queuedInputs).toEqual([queued]);
    await loadChatHistory(state, { reconciledRunId: "missed", deferBranches: true });
    expect(request.mock.calls.slice(1).map(([method, params]) => [method, params])).toEqual([
      [
        "chat.history",
        expect.objectContaining({ limit: 8, maxBytes: 4096, inputRunIds: ["queued-run"] }),
      ],
      ...(overlap
        ? []
        : [
            [
              "chat.history",
              expect.objectContaining({ limit: 8, maxBytes: 4096, cursor: "before-5" }),
            ],
          ]),
    ]);
    expect(state.chatPendingInputs?.queuedInputs).toEqual([]);
    expect(state.chatMessages).toEqual(page(2, 6).messages);
    expect(state.chatHistoryPagination).toMatchObject({
      hasMore: true,
      nextOffset: 5,
      olderCursor: "before-2",
    });
  },
);

it("repairs six missed rows before publishing a later live row after a reconnect timeout", async () => {
  const row = (seq: number) =>
    message("assistant", String(seq), {
      id: String(seq),
      seq,
      transcriptPosition: { source: "history", rawSeq: seq },
    });
  const page = (first: number, last: number, total: number) => ({
    sessionId: "session",
    sessionInfo: { key: "main", kind: "direct", sessionId: "session", updatedAt: total },
    messages: Array.from({ length: last - first + 1 }, (_, n) => row(first + n)),
    hasMore: first > 1,
    olderCursor: first > 1 ? "before-" + first : undefined,
    nextOffset: total - first + 1,
    totalMessages: total,
  });
  const state = createState({ messages: [] });
  const edge = createDeferred<ChatHistoryResult>();
  const request = vi
    .spyOn(state.client!, "request")
    .mockResolvedValueOnce(page(1, 2, 2))
    .mockRejectedValueOnce(
      new GatewayProtocolRequestTimeoutError({
        method: "chat.history",
        timeoutMs: 30000,
        requestSent: true,
      }),
    )
    .mockResolvedValueOnce(page(6, 8, 8))
    .mockReturnValueOnce(edge.promise);
  await loadChatHistory(state, { deferBranches: true });
  state.connectionEpoch++;
  const catchup = loadChatHistory(state, { deferBranches: true });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  const publish = vi.fn(() => publishLive(state, row(9)));
  holdReconnectPublication(state, publish);
  expect(publish).not.toHaveBeenCalled();
  expect(state.chatMessages).toEqual(page(1, 2, 2).messages);
  edge.resolve(page(1, 5, 8) as ChatHistoryResult);
  await catchup;
  expect(state.chatMessages.map((m) => (m as ReturnType<typeof row>).content)).toEqual(
    Array.from({ length: 9 }, (_, n) => row(n + 1).content),
  );
});
