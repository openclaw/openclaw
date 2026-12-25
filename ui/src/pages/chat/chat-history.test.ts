// @vitest-environment node
import { reduceSessionProjection } from "@openclaw/gateway-client/browser";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { missingScopeErrorShape } from "../../../../packages/gateway-protocol/src/schema/error-codes.js";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsRewindResult } from "../../api/types.ts";
import { buildChatApiAttachments } from "./attachment-api.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import {
  restoreChatEditorDraft,
  rewindChatHistory,
  switchChatHistoryBranch,
} from "./chat-history-actions.ts";
import { getChatBranchesQueryState, loadChatBranches } from "./chat-history-branches.ts";
import { fillHeldHistoryGap } from "./chat-history-held-gap.ts";
import { loadOlderChatHistoryPage } from "./chat-history-request.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import {
  activeHistory as emptyActiveHistory,
  createState,
  event as progressEvent,
  renderedText,
  type TestState,
  toolEvent,
} from "./chat-history.inflight.test-support.ts";
import { loadChatHistory, type ChatEventPayload } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import { getChatSessionProjection, publishChatSessionProjection } from "./history-merge.ts";
import { handleChatDraftChange } from "./input-history.ts";
import { reconcileChatRunFromSessionRow, reconcileChatRunLifecycle } from "./run-lifecycle.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import { handleAgentEvent } from "./tool-stream.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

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
const rewind = (state: ReturnType<typeof rewindState>, onIncompleteRestore?: () => void) =>
  rewindChatHistory(
    state,
    "user-entry",
    new ChatAttachmentReadLifecycle(() => {}),
    onIncompleteRestore,
  );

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
  expect((await loadOlderChatHistoryPage(state, { cursor: "older-1" }))?.result.messages).toEqual(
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
        return historyMessage("assistant", `history-${seq}`, seq, `History entry ${seq}`);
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
    expect(subscription.mock.calls[0]?.[1]?.initialHistory?.limit).toBe(8);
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

it("restores an inline video above the image ceiling", () => {
  const data = "AAAA".repeat(2 * 1024 * 1024);
  const result = restoreChatEditorDraft({ editorAttachments: [{ mimeType: "video/mp4", data }] });
  expect(result.attachments[0]?.dataUrl).toBe("data:video/mp4;base64," + data);
});

it.each(["audio/wav", "audio/mpeg"])(
  "restores and resends a 6 MiB native %s recording",
  (mimeType) => {
    const data = "AAAA".repeat(2 * 1024 * 1024);
    const restored = restoreChatEditorDraft({
      editorAttachments: [
        { type: "native-audio", mimeType, data },
        { mimeType, data },
      ],
    });
    expect(restored.editorAttachmentsIncomplete).toBe(true);
    expect(restored.attachments).toHaveLength(1);
    const sent = buildChatApiAttachments(restored.attachments)?.[0];
    expect(sent?.type).toBe("native-audio");
    expect(sent?.mimeType).toBe(mimeType);
    expect(sent?.content === data).toBe(true);
  },
);

it("keeps a large uploaded WAV as a file when restoring the editor", () => {
  const data = "AAAA".repeat(6 * 1024 * 1024);
  const restored = restoreChatEditorDraft({
    editorAttachments: [{ mimeType: "audio/wav", origin: "file", data, fileName: "song.wav" }],
  });
  expect(restored.editorAttachmentsIncomplete).not.toBe(true);
  const sent = buildChatApiAttachments(restored.attachments)?.[0];
  expect(sent?.type).not.toBe("native-audio");
  expect(sent?.content === data).toBe(true);
});

it("keeps the capture destination when resending from the editor", () => {
  const audio = { mimeType: "audio/wav", data: "UklGRg==", recordingRevision: "at-capture" };
  const restored = restoreChatEditorDraft({
    editorAttachments: [
      { ...audio, type: "native-audio" },
      { ...audio, origin: "file" },
    ],
  });
  const sent = buildChatApiAttachments(restored.attachments);
  expect(sent?.[0]?.recordingRevision).toBe(audio.recordingRevision);
  expect(sent?.[1]).not.toHaveProperty("recordingRevision");
});

it("resends only the recorded WAV as native audio after rewind", async () => {
  const wav = { mimeType: "audio/wav", fileName: "recording.wav", data: "UklGRg==" };
  const state = rewindState(
    { messages: [] },
    Promise.resolve({ editorAttachments: [{ ...wav, type: "native-audio" as const }, wav] }),
  );
  await rewind(state);
  expect(state.chatMessage).toBe("");
  const payload = { mimeType: wav.mimeType, fileName: wav.fileName, content: wav.data };
  expect(buildChatApiAttachments(state.chatAttachments)).toEqual([
    { ...payload, type: "native-audio" },
    { ...payload, type: "file" },
  ]);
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
      { mimeType: "image/png", data: "QQ=Q" },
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
  const notice = vi.fn();
  expect(await rewind(state, notice)).toEqual(result);
  expect(notice).toHaveBeenCalledOnce();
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

it("keeps a reconnect branch error visible until explicit Retry", async () => {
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
  await loadChatBranches(state);
  expect(getChatBranchesQueryState(state).status).toBe("error");
  await loadChatHistory(state);
  expect(state.sessions.listBranches).toHaveBeenCalledOnce();
  expect(getChatBranchesQueryState(state)).toEqual({
    status: "error",
    message: "gateway hiccup",
  });
  await loadChatBranches(state, { retry: true });
  expect(state.sessions.listBranches).toHaveBeenCalledTimes(2);
  expect(getChatBranchesQueryState(state).status).toBe("ready");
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

const historySession = { key: "main", kind: "direct" as const, updatedAt: 1, sessionId: "session" };

function historyPosition(id: string, seq: number, source = "history") {
  return { id, seq, transcriptPosition: { source, rawSeq: seq } };
}

function historyMessage(role: "user" | "assistant", id: string, seq: number, text: string) {
  return message(role, text, historyPosition(id, seq));
}

function compaction(seq: number) {
  return {
    role: "system",
    __openclaw: { ...historyPosition("compact", seq), kind: "compaction" },
  };
}

async function loadAfterCursorReset(
  held: ChatHistoryResult,
  tail: ChatHistoryResult,
  older?: ChatHistoryResult,
) {
  const state = createState({ messages: [] });
  const request = vi
    .spyOn(state.client!, "request")
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce({ kind: "reset" })
    .mockResolvedValueOnce(tail);
  if (older) {
    request.mockResolvedValueOnce(older);
  }
  await loadChatHistory(state);
  await loadChatHistory(state);
  return { state, request };
}

it("keeps an overlapping loaded history window when compaction advances its leaf", async () => {
  const prompt = historyMessage("user", "prompt", 100, "Keep the verified discussion visible.");
  const answer = historyMessage(
    "assistant",
    "answer",
    101,
    "The earlier verification is complete.",
  );
  const tool = historyMessage("assistant", "tool", 102, "Inspecting the next check.");
  const compact = compaction(103);
  const row = {
    ...historySession,
    hasActiveRun: true,
    activeRunIds: ["goal-run"],
    status: "running" as const,
  };
  const { state, request } = await loadAfterCursorReset(
    {
      messages: [prompt, answer, tool],
      sessionInfo: { ...row, activeLeafEntryId: "tool" },
      deltaCursor: "before-compact",
      hasMore: true,
      olderCursor: "older:held",
      nextOffset: 3,
      totalMessages: 102,
    },
    {
      messages: [tool, compact],
      sessionInfo: { ...row, activeLeafEntryId: "compact" },
      deltaCursor: "after-compact",
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 2,
      totalMessages: 103,
    },
  );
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
  const prompt = historyMessage("user", "prompt", 2000, "Keep the deployment context");
  const call = historyMessage("assistant", "call", 2001, "Running the check");
  const result = {
    role: "toolResult",
    content: "Check passed",
    __openclaw: historyPosition("result", 2002),
  };
  const compact = compaction(2003);
  const { state, request } = await loadAfterCursorReset(
    {
      messages: [prompt, call],
      sessionInfo: { ...historySession, activeLeafEntryId: "call" },
      deltaCursor: "before-compact",
      hasMore: true,
      olderCursor: "older:held",
      nextOffset: 2,
      totalMessages: 2001,
    },
    {
      messages: [result, compact],
      sessionInfo: { ...historySession, activeLeafEntryId: "compact" },
      deltaCursor: "after-compact",
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 2,
      totalMessages: 2003,
    },
    {
      messages: [prompt, call],
      sessionId: historySession.sessionId,
      hasMore: true,
      olderCursor: "older:recovered",
      nextOffset: 4,
      totalMessages: 2003,
    },
  );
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
      message("assistant", id, historyPosition(id, rawSeq, source));
    const anchor = positioned("B", 2);
    const activity = untimedMessage("toolResult", "old branch activity", {
      id: "old-activity",
      seq: 4,
      transcriptPosition: {
        source: "before",
        rawSeq: 4,
        activity: { afterRawSeq: 1, scopeId: "scope", startOrder: 0 },
      },
    });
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
    const { state } = await loadAfterCursorReset(
      {
        messages: old,
        sessionInfo: { ...historySession, activeLeafEntryId: "old" },
        deltaCursor: "old",
        hasMore: true,
        olderCursor: "older:old",
        nextOffset: 3,
        totalMessages: 4,
      },
      {
        messages: next,
        sessionInfo: { ...historySession, activeLeafEntryId: "F" },
        deltaCursor: "next",
        hasMore: true,
        olderCursor: "older:next",
        nextOffset: 4,
        totalMessages: 7,
      },
    );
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
    const { state } = await loadAfterCursorReset(
      {
        messages: [prompt, shared],
        sessionInfo: { ...historySession, activeLeafEntryId: "previous" },
        deltaCursor: "previous",
        hasMore: true,
        olderCursor: "older:previous",
        nextOffset: 3,
        totalMessages: 102,
      },
      {
        messages: [replacement],
        sessionInfo: { ...historySession, activeLeafEntryId: "next" },
        windowReset: change === "window reset",
        hasMore: true,
        olderCursor: "older:next",
        nextOffset: change === "unrelated tip" ? 1 : 2,
        totalMessages: 103,
      },
    );
    expect(state.chatMessages).toEqual([replacement]);
    expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older:next" });
  },
);

describe("full tail after a long live turn", () => {
  const prompt = message("user", "opening prompt", { id: "prompt", seq: 1 });
  const call = (seq: number) => message("assistant", `call ${seq}`, { id: `call-${seq}`, seq });
  const result = (seq: number) =>
    untimedMessage("toolResult", [{ type: "text", text: `result ${seq}` }], {
      id: `result-${seq}`,
      seq,
    });
  const transcript = [prompt, call(2), result(3), call(4), result(5), call(6), call(7)];
  const sessionInfo = historySession;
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
      savedCursor = true,
      initialEnd = 1,
      previousLeaf,
      supersedeFallback = false,
      liveBeforeFallback = [],
      liveDuringFallback,
    }: {
      cursorReset?: boolean;
      savedCursor?: boolean;
      initialEnd?: number;
      previousLeaf?: string;
      supersedeFallback?: boolean;
      liveBeforeFallback?: ReturnType<typeof message>[];
      liveDuringFallback?: ReturnType<typeof message>;
    } = {},
  ) {
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatDisplayedLeafEntryId = undefined;
    const pages: ChatHistoryResult[] = [
      {
        messages: transcript.slice(0, initialEnd),
        totalMessages: initialEnd,
        ...(savedCursor ? { deltaCursor: "before-stop" } : {}),
        sessionInfo: { ...sessionInfo, hasActiveRun: true, activeLeafEntryId: previousLeaf },
      },
      tail,
      ...(supersedeFallback ? [tail] : []),
    ];
    const fallbackStarted = createDeferred();
    const fallbackResponse = createDeferred<ChatHistoryResult>();
    let deferFallback = supersedeFallback || liveDuringFallback !== undefined;
    const request = vi
      .spyOn(state.client!, "request")
      .mockImplementation(async (_method, params) => {
        const cursor = (params as { cursor?: string }).cursor;
        if (cursor === "older:tail") {
          return older();
        }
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
    const scope = {
      sessionKey: state.sessionKey,
      sessionId: "session",
      activeLeafEntryId: previousLeaf ?? null,
    };
    for (const row of [call(2), call(4), call(6)]) {
      publishLive(state, row, scope);
    }
    for (const row of liveBeforeFallback) {
      publishLive(state, row, scope);
    }
    const loading = loadChatHistory(state);
    if (supersedeFallback) {
      await fallbackStarted.promise;
      const refreshed = loadChatHistory(state, { supersedeInFlight: true });
      fallbackResponse.resolve(tail);
      await refreshed;
    }
    if (liveDuringFallback) {
      await fallbackStarted.promise;
      publishLive(state, liveDuringFallback, scope);
      fallbackResponse.resolve(tail);
    }
    await loading;
    return { state, request };
  }

  const stale = message("assistant", "stale live row", { id: "stale", seq: 8 });
  const complete = {
    messages: transcript,
    hasMore: false,
    sessionInfo: { ...sessionInfo, hasActiveRun: false, activeLeafEntryId: "call-7" },
  };

  it("removes a live reply after a rewind to the same leaf without losing earlier rows", async () => {
    const { state } = await loadAfterLiveTurn(complete, async () => complete, {
      initialEnd: transcript.length,
      previousLeaf: "call-7",
      liveBeforeFallback: [stale],
    });
    expect(state.chatMessages).toEqual(transcript);
  });

  it("keeps live replies when the fresh page cannot cover earlier history", async () => {
    const tail = tailFrom(2, 2000);
    const live = message("assistant", "not covered by this page", { id: "uncovered", seq: 8 });
    const { state } = await loadAfterLiveTurn(tail, async () => tail, {
      liveBeforeFallback: [live],
    });
    expect(state.chatMessages).toContainEqual(live);
    expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older:tail" });
  });

  const activeTail = () => ({
    ...complete,
    inFlightRun: activeHistory("active").inFlightRun,
    sessionInfo: { ...sessionInfo, hasActiveRun: true },
  });
  const activeRow = (id: string, seq: number, text: string) =>
    message("assistant", text, { id, seq, runId: "active" });

  it("keeps active replies across replacement, including a same-row update", async () => {
    const tail = activeTail();
    const stable = activeRow("stable", 9, "already visible");
    const updated = activeRow("updated", 10, "updated during recovery");
    const { state } = await loadAfterLiveTurn(tail, async () => tail, {
      liveBeforeFallback: [stable, activeRow("updated", 10, "initial version")],
      liveDuringFallback: updated,
    });
    expect(state.chatMessages).toEqual([...transcript, stable, updated]);
  });

  it("drops a stale live row republished during the replacement read", async () => {
    const tail = activeTail();
    const { state } = await loadAfterLiveTurn(tail, async () => tail, {
      liveBeforeFallback: [stale],
      liveDuringFallback: message("assistant", "republished stale live row", {
        id: "stale",
        seq: 8,
      }),
    });
    expect(state.chatMessages).toEqual(transcript);
  });

  it("adopts late persistence without duplicating the retained active reply", async () => {
    const tail = activeTail();
    const live = activeRow("late", 9, "live version");
    const { state } = await loadAfterLiveTurn(tail, async () => tail, {
      liveBeforeFallback: [live],
    });
    expect(state.chatMessages).toEqual([...transcript, live]);
    const persisted = activeRow("late", 9, "persisted version");
    const projection = reduceSessionProjection(getChatSessionProjection(state), {
      type: "snapshotLoaded",
      messages: [...transcript, persisted],
      scope: getChatSessionProjection(state).scope,
    });
    expect(projection.messages).toEqual([...transcript, persisted]);
  });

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
      expect.objectContaining({ cursor: "older:tail" }),
      expect.anything(),
    );
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "before-stop" }),
      expect.anything(),
    );
    expect(state.chatMessages).toEqual(transcript);
    expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 7 });
  });

  it("sizes a cursorless read to the gap plus the shared boundary row", async () => {
    const older = vi.fn(async () => ({ messages: transcript, sessionInfo }));
    const { state, request } = await loadAfterLiveTurn(tailFrom(2), older, {
      savedCursor: false,
    });
    expect(older).toHaveBeenCalledOnce();
    // The gap is one row (row 2) plus the row the tail starts after (row 3).
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ cursor: "older:tail", limit: 2 }),
      expect.anything(),
    );
    expect(state.chatMessages).toEqual(transcript);
  });

  it("skips the cursorless bridge when the tail is a replacement session", async () => {
    const older = vi.fn(async () => ({ messages: transcript, sessionInfo }));
    const replacement = {
      ...tailFrom(2),
      sessionInfo: { ...historySession, sessionId: "replacement", hasActiveRun: false },
    };
    const { state } = await loadAfterLiveTurn(replacement, older, { savedCursor: false });
    expect(older).not.toHaveBeenCalled();
    expect(state.chatMessages).not.toContainEqual(prompt);
  });

  it.each([
    ["joins byte-limited through the newest held row", true],
    ["reaches the transcript start behind an unpositioned import", false],
  ])("keeps the held prefix when a Claude import bridge %s", async (_case, byteLimited) => {
    // Claude-only imports carry a stable source id but no transcript position, so a
    // changed leaf cannot be joined by comparing rawSeq.
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    const positioned = (seq: number) =>
      historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const row = byteLimited ? imported : positioned;
    const held = Array.from({ length: 8 }, (_, index) => row(33 + index));
    const tail = {
      messages: [row(81), row(82)],
      hasMore: true,
      olderCursor: "older:row-81",
      nextOffset: 40,
      totalMessages: 120,
      sessionInfo: {
        ...historySession,
        hasActiveRun: false,
        activeLeafEntryId: byteLimited ? "claude-82" : "row-82",
      },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = held as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:row-33",
      nextOffset: 8,
      totalMessages: 40,
    };
    vi.spyOn(state.client!, "request").mockResolvedValue(
      byteLimited
        ? {
            // A byte-limited bridge joins through the newest held row and stops
            // there: its own cursor points into the middle of the joined window.
            messages: Array.from({ length: 41 }, (_, index) => imported(40 + index)),
            hasMore: true,
            olderCursor: "older:row-40",
            nextOffset: 81,
            totalMessages: 120,
            sessionInfo: historySession,
          }
        : {
            // The bridge reaches the transcript start: its oldest visible row is an
            // unpositioned Claude import and the Gateway reports no further history.
            messages: [
              imported(1),
              ...Array.from({ length: 39 }, (_, index) => positioned(2 + index)),
            ],
            hasMore: false,
            totalMessages: 120,
            sessionInfo: historySession,
          },
    );

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    // Rows the bridge never re-read must survive a changed leaf; a bridge that
    // re-read the whole cache window shows every row exactly once.
    expect(ids).toEqual(
      byteLimited
        ? Array.from({ length: 50 }, (_, index) => `claude-${33 + index}`)
        : [
            "claude-1",
            ...Array.from({ length: 39 }, (_, index) => `row-${2 + index}`),
            "row-81",
            "row-82",
          ],
    );
    // The joined window is contiguous from the oldest displayed row, so the
    // bridge's interior cursor is withheld: backscroll re-anchors at the oldest
    // shown message id, or stops when the merged window is complete.
    expect(bridged.hasMore).toBe(byteLimited);
    expect(bridged.olderCursor).toBeUndefined();
    expect(bridged.totalMessages).toBe(120);
  });

  it("reads through a byte-limited bridge until the merged window joins the cache", async () => {
    const row = (seq: number) => historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const held = Array.from({ length: 8 }, (_, index) => row(33 + index));
    const tail = {
      messages: [row(81), row(82)],
      hasMore: true,
      olderCursor: "older:row-81",
      nextOffset: 40,
      totalMessages: 120,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "row-82" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = held as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:row-33",
      nextOffset: 8,
      totalMessages: 40,
    };
    const request = vi
      .spyOn(state.client!, "request")
      .mockResolvedValueOnce({
        // Byte-limited: the reply stops at row 65, above the newest held row 40.
        messages: Array.from({ length: 16 }, (_, index) => row(65 + index)),
        hasMore: true,
        olderCursor: "older:row-65",
        nextOffset: 56,
        totalMessages: 120,
        sessionInfo: historySession,
      })
      .mockResolvedValueOnce({
        messages: Array.from({ length: 16 }, (_, index) => row(49 + index)),
        hasMore: true,
        olderCursor: "older:row-49",
        nextOffset: 72,
        totalMessages: 120,
        sessionInfo: historySession,
      })
      .mockResolvedValueOnce({
        messages: Array.from({ length: 16 }, (_, index) => row(33 + index)),
        hasMore: true,
        olderCursor: "older:row-33",
        nextOffset: 88,
        totalMessages: 120,
        sessionInfo: historySession,
      });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // The reply stopped above the cache; its own continuation is followed until
    // the merged window joins through the newest held row.
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      expect.objectContaining({ sessionKey: "main", cursor: "older:row-81", limit: 41 }),
      expect.objectContaining({ sessionKey: "main", cursor: "older:row-65" }),
      expect.objectContaining({ sessionKey: "main", cursor: "older:row-49" }),
    ]);
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 50 }, (_, index) => `row-${33 + index}`));
    // The joined window covers the whole cache, so the last bridge page's own
    // continuation describes the oldest displayed row.
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBe("older:row-33");
    expect(bridged.nextOffset).toBe(88);
    expect(bridged.totalMessages).toBe(120);
  });

  it("publishes only the fresh window when a bridge continuation makes no progress", async () => {
    const row = (seq: number) => historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const tail = {
      messages: [row(81), row(82)],
      hasMore: true,
      olderCursor: "older:row-81",
      nextOffset: 40,
      totalMessages: 120,
      sessionInfo: historySession,
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = Array.from({ length: 8 }, (_, index) =>
      row(33 + index),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:row-33",
      nextOffset: 8,
      totalMessages: 40,
    };
    const request = vi.spyOn(state.client!, "request").mockResolvedValue({
      messages: Array.from({ length: 16 }, (_, index) => row(65 + index)),
      hasMore: true,
      olderCursor: "older:row-65",
      nextOffset: 56,
      totalMessages: 120,
      sessionInfo: historySession,
    });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // A continuation that re-serves its own rows proves nothing about the gap;
    // the unverified cache is never republished.
    expect(request).toHaveBeenCalledTimes(2);
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 18 }, (_, index) => `row-${65 + index}`));
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBe("older:row-65");
    expect(bridged.nextOffset).toBe(56);
  });

  it("drops the stale cache when read-through reaches the transcript start without a join", async () => {
    const row = (seq: number) => historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    const tail = {
      messages: [row(81), row(82)],
      hasMore: true,
      olderCursor: "older:row-81",
      nextOffset: 40,
      totalMessages: 120,
      sessionInfo: historySession,
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = Array.from({ length: 8 }, (_, index) =>
      imported(index + 1),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:claude-1",
      nextOffset: 8,
      totalMessages: 8,
    };
    const request = vi
      .spyOn(state.client!, "request")
      .mockResolvedValueOnce({
        messages: Array.from({ length: 16 }, (_, index) => row(65 + index)),
        hasMore: true,
        olderCursor: "older:row-65",
        nextOffset: 56,
        totalMessages: 120,
        sessionInfo: historySession,
      })
      .mockResolvedValueOnce({
        messages: Array.from({ length: 64 }, (_, index) => row(index + 1)),
        hasMore: false,
        totalMessages: 120,
        sessionInfo: historySession,
      });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // The transcript start never carried the cached rows: the cache was
    // replaced, so only the fresh window is published.
    expect(request).toHaveBeenCalledTimes(2);
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 82 }, (_, index) => `row-${index + 1}`));
    expect(bridged.hasMore).toBe(false);
    expect(bridged.totalMessages).toBe(120);
  });

  it("publishes only the fresh window when read-through exhausts its page budget", async () => {
    const row = (seq: number) => historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const tail = {
      messages: [row(81), row(82)],
      hasMore: true,
      olderCursor: "older:row-81",
      nextOffset: 40,
      totalMessages: 120,
      sessionInfo: historySession,
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = Array.from({ length: 8 }, (_, index) =>
      row(33 + index),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:row-33",
      nextOffset: 8,
      totalMessages: 40,
    };
    const request = vi
      .spyOn(state.client!, "request")
      .mockResolvedValueOnce({
        messages: Array.from({ length: 8 }, (_, index) => row(73 + index)),
        hasMore: true,
        olderCursor: "older:row-73",
        nextOffset: 48,
        totalMessages: 120,
        sessionInfo: historySession,
      })
      .mockResolvedValueOnce({
        messages: Array.from({ length: 8 }, (_, index) => row(65 + index)),
        hasMore: true,
        olderCursor: "older:row-65",
        nextOffset: 56,
        totalMessages: 120,
        sessionInfo: historySession,
      })
      .mockResolvedValueOnce({
        messages: Array.from({ length: 8 }, (_, index) => row(57 + index)),
        hasMore: true,
        olderCursor: "older:row-57",
        nextOffset: 64,
        totalMessages: 120,
        sessionInfo: historySession,
      });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // Three reads never reached the cache; the fresh merged window stands alone
    // with its own continuation instead of an unverified join.
    expect(request).toHaveBeenCalledTimes(3);
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 26 }, (_, index) => `row-${57 + index}`));
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBe("older:row-57");
    expect(bridged.nextOffset).toBe(64);
    expect(bridged.totalMessages).toBe(120);
  });

  it.each([
    ["with a pending steer row", true],
    ["without pending rows", false],
  ])("joins persisted Claude imports %s", async (_case, withSteer) => {
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    // A pending steer row carries no persisted transcript identity; it must not
    // veto the join of the persisted cache window.
    const steer = buildLocalUserMessage({
      text: "keep going",
      createdAt: 1,
      runId: "steer-run-1",
      queueMode: "steer",
    })!;
    const tail = {
      messages: Array.from({ length: 80 }, (_, index) => imported(59 + index)),
      hasMore: true,
      olderCursor: "older:claude-59",
      nextOffset: 80,
      totalMessages: 138,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "claude-138" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    const held = Array.from({ length: 24 }, (_, index) => imported(index + 1));
    state.chatMessages = (withSteer ? [...held, steer] : held) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:claude-1",
      nextOffset: 24,
      totalMessages: 24,
    };
    const request = vi.spyOn(state.client!, "request").mockResolvedValue({
      messages: Array.from({ length: 35 }, (_, index) => imported(24 + index)),
      hasMore: true,
      olderCursor: "older:claude-24",
      nextOffset: 115,
      totalMessages: 138,
      sessionInfo: historySession,
    });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ sessionKey: "main", cursor: "older:claude-59", limit: 35 }),
      expect.anything(),
    );
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 138 }, (_, index) => `claude-${index + 1}`));
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBeUndefined();
    expect(bridged.totalMessages).toBe(138);
  });

  it("publishes a complete window when a joined bridge extends a complete cached import", async () => {
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    const tail = {
      messages: Array.from({ length: 80 }, (_, index) => imported(59 + index)),
      hasMore: true,
      olderCursor: "older:claude-59",
      nextOffset: 80,
      totalMessages: 138,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "claude-138" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = Array.from({ length: 24 }, (_, index) =>
      imported(index + 1),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = { hasMore: false, totalMessages: 24 };
    vi.spyOn(state.client!, "request").mockResolvedValue({
      messages: Array.from({ length: 35 }, (_, index) => imported(24 + index)),
      hasMore: true,
      olderCursor: "older:claude-24",
      nextOffset: 115,
      totalMessages: 138,
      sessionInfo: historySession,
    });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // The cached window claimed the transcript start and the bridge joined it,
    // so the merged window is complete: backscroll must not re-read displayed rows.
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 138 }, (_, index) => `claude-${index + 1}`));
    expect(bridged.hasMore).toBe(false);
    expect(bridged.olderCursor).toBeUndefined();
    expect(bridged.totalMessages).toBe(138);
  });

  it("withholds the interior bridge cursor when a joined window still has older history", async () => {
    const row = (seq: number) => historyMessage("assistant", `row-${seq}`, seq, `row ${seq}`);
    const tail = {
      messages: Array.from({ length: 80 }, (_, index) => row(1985 + index)),
      hasMore: true,
      olderCursor: "older:row-1985",
      nextOffset: 80,
      totalMessages: 2064,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "row-2064" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatMessages = Array.from({ length: 24 }, (_, index) =>
      row(1927 + index),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:row-1927",
      nextOffset: 24,
      totalMessages: 1950,
    };
    const request = vi.spyOn(state.client!, "request").mockResolvedValue({
      messages: Array.from({ length: 35 }, (_, index) => row(1950 + index)),
      hasMore: true,
      olderCursor: "older:row-1950",
      nextOffset: 115,
      totalMessages: 2064,
      sessionInfo: historySession,
    });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ sessionKey: "main", cursor: "older:row-1985", limit: 35 }),
      expect.anything(),
    );
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 138 }, (_, index) => `row-${1927 + index}`));
    // The bridge cursor points into the middle of the joined window; the pane
    // re-anchors from the oldest displayed row instead of re-reading the window.
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBeUndefined();
    expect(bridged.nextOffset).toBe(138);
    expect(bridged.totalMessages).toBe(2064);
  });

  it("reads one boundary row when a changed leaf adjoins the cached window at gap zero", async () => {
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    const tail = {
      messages: Array.from({ length: 80 }, (_, index) => imported(25 + index)),
      hasMore: true,
      olderCursor: "older:claude-25",
      nextOffset: 80,
      totalMessages: 104,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "claude-104" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatDisplayedLeafEntryId = "claude-24";
    state.chatMessages = Array.from({ length: 24 }, (_, index) =>
      imported(index + 1),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:claude-1",
      nextOffset: 24,
      totalMessages: 24,
    };
    const request = vi.spyOn(state.client!, "request").mockResolvedValue({
      messages: [imported(24)],
      hasMore: true,
      olderCursor: "older:claude-24",
      nextOffset: 81,
      totalMessages: 104,
      sessionInfo: historySession,
    });

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // Numeric adjacency cannot tell an append from a replacement on a changed
    // leaf; one boundary-row overlap read proves the join.
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ sessionKey: "main", cursor: "older:claude-25", limit: 1 }),
      expect.anything(),
    );
    const ids = (bridged.messages ?? []).map(
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      (entry) => (entry as { __openclaw?: { id?: string } }).__openclaw?.id,
    );
    expect(ids).toEqual(Array.from({ length: 104 }, (_, index) => `claude-${index + 1}`));
    expect(bridged.hasMore).toBe(true);
    expect(bridged.olderCursor).toBeUndefined();
    expect(bridged.totalMessages).toBe(104);
  });

  it("skips the gap-zero bridge when the same leaf adjoins the cached window", async () => {
    const imported = (seq: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `row ${seq}` }],
      // eslint-disable-next-line no-underscore-dangle -- OpenClaw native message metadata.
      __openclaw: { id: `claude-${seq}`, seq, importedFrom: "claude-cli" },
    });
    const tail = {
      messages: Array.from({ length: 80 }, (_, index) => imported(25 + index)),
      hasMore: true,
      olderCursor: "older:claude-25",
      nextOffset: 80,
      totalMessages: 104,
      sessionInfo: { ...historySession, hasActiveRun: false, activeLeafEntryId: "claude-104" },
    };
    const state = createState(tail);
    state.currentSessionId = "session";
    state.chatDisplayedLeafEntryId = "claude-104";
    state.chatMessages = Array.from({ length: 24 }, (_, index) =>
      imported(index + 1),
    ) as ChatState["chatMessages"];
    state.chatHistoryPagination = {
      hasMore: true,
      olderCursor: "older:claude-1",
      nextOffset: 24,
      totalMessages: 24,
    };
    const request = vi.spyOn(state.client!, "request");

    const bridged = await fillHeldHistoryGap(
      state,
      state.client!,
      "main",
      undefined,
      tail,
      () => true,
      new AbortController().signal,
      true,
    );

    // Adjoining rows on the same leaf are provably continuous; the tail
    // reconciler joins them without a bridge read.
    expect(bridged).toBe(tail);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["Stop advances the leaf within the prior read", false],
    ["a refresh supersedes the Stop fallback", true],
  ])("restores the held prefix when %s", async (_case, supersedeFallback) => {
    const tail = tailFrom(2);
    const older = vi.fn(async () => ({ messages: transcript.slice(0, 2), sessionInfo }));
    const { state } = await loadAfterLiveTurn(
      { ...tail, sessionInfo: { ...tail.sessionInfo, activeLeafEntryId: "stopped-leaf" } },
      older,
      { initialEnd: 4, previousLeaf: "running-leaf", supersedeFallback },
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

it.each([
  ["run-live", "read", "pending", 2],
  ["run-live", "read", "done", 2],
  ["run-live", "other-call", "done", 3],
  ["other-run", "read", "done", 3],
] as const)(
  "reconciles one native preamble for %s / %s (%s) without a run snapshot",
  async (runId, call, phase, count) => {
    const text = "Checking the workspace.";
    const imported = (id: string, content: unknown[]) => ({
      role: "assistant",
      provider: "claude-cli",
      __openclaw: { id, runId, importedFrom: "claude-cli", externalId: id },
      content,
    });
    const state = createState({
      sessionInfo: emptyActiveHistory("run-live").sessionInfo,
      messages: [
        message("user", "Inspect the project.", { idempotencyKey: "run-live:user" }),
        imported("intro", [{ type: "text", text }]),
        imported("tool", [{ type: "toolcall", id: call, name: "read" }]),
        ...(phase === "done"
          ? [{ role: "toolResult", toolCallId: "read", content: "done", timestamp: 1100 }]
          : []),
      ],
    });
    state.chatRunId = "run-live";
    vi.stubGlobal("window", globalThis);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    for (const [index, itemId] of ["first", "repeat"].entries()) {
      handleAgentEvent(
        state,
        progressEvent(index + 1, "item", {
          kind: "preamble",
          itemId,
          phase: "end",
          progressText: text,
        }),
      );
    }
    handleAgentEvent(state, { ...toolEvent("read"), seq: 3 });
    await loadChatHistory(state);
    expect(renderedText(state).filter((value) => value === text)).toHaveLength(count);
    await loadChatHistory(state);
    expect(renderedText(state).filter((value) => value === text)).toHaveLength(count);
  },
);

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
    await loadChatHistory(state);
    expect(state.chatRunError).toMatchObject({ runId: "run", summary: sessionInfo.lastRunError });
    expect(getChatSessionProjection(state).runs.run).toMatchObject({
      status: "timeout",
      errorMessage: sessionInfo.lastRunError,
    });
  });

  it("does not restore a previous error as a completed run's missing receipt", async () => {
    const state = host({
      messages: [notice("Previous failure")],
      sessionInfo: row({ status: "done", lastRunId: "new-run", lastRunError: "Previous failure" }),
    });
    await loadChatHistory(state);
    const completed = getChatSessionProjection(state).runs["new-run"];
    expect(completed?.status).toBe("completed");
    expect(completed?.errorMessage).toBeUndefined();
    expect(state.chatRunError).toBeUndefined();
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
