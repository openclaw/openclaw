/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { renderComposerFixture } from "./chat-composer.test-support.ts";
import { switchChatHistoryBranch } from "./chat-history-actions.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
} from "./chat-pane-history.test-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.ts";
import { recordNonTranscriptInputHistory } from "./input-history.ts";

const up = { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 } as const;
const down = { key: "ArrowDown", selectionStart: 0, selectionEnd: 0 } as const;
const clipped = (id: string, timestamp: number) => ({
  role: "user",
  content: "Excerpt",
  timestamp,
  __openclaw: { id, truncated: true },
});
const full = "A complete repeated instruction.";
const restored = { ok: true, message: { role: "user", content: full } };

async function loadedComposer(source: "cached" | "accepted" = "accepted") {
  const page = { sessionId: "current", messages: [nativeHistoryMessage(1)] };
  const request = vi.fn().mockResolvedValue(page);
  const { state } = createNativeShowEarlierPane(request);
  const load = () => loadChatHistory(state, { deferBranches: true });
  if (source === "cached") {
    state.currentSessionId = page.sessionId;
    state.chatMessages = page.messages;
  } else {
    await load();
  }
  state.handleChatDraftChange("Ask @Sam", [{ profileId: "sam", start: 4, end: 8 }]);
  return { state, request, load };
}

it("recalls visible prompts during a refresh but not while opening another chat", async () => {
  const { state, load } = await loadedComposer();
  const refresh = load();
  expect(state.handleChatInputHistoryKey(up)).toBe(true);
  expect(state.chatMessage).toBe("message 1");
  expect(state.handleChatInputHistoryKey(down)).toBe(true);
  expect(state.chatMessage).toBe("Ask @Sam");
  await refresh;
  state.sessionKey = "agent:main:other";
  const opening = load();
  expect(state.handleChatInputHistoryKey(up)).toBe(false);
  expect(state.chatMessage).toBe("Ask @Sam");
  await opening;
});

it.each(["accepted", "cached"] as const)(
  "keeps %s prompts out until a notified branch switch succeeds",
  async (source) => {
    const { state, request, load } = await loadedComposer(source);
    recordNonTranscriptInputHistory(state, "Old version prompt");
    request
      .mockRejectedValueOnce(new Error("History unavailable"))
      .mockResolvedValueOnce({ sessionId: "current", messages: [nativeHistoryMessage(3)] });
    expect(state.handleChatInputHistoryKey(up)).toBe(true);
    expect(state.chatMessage).toBe("Old version prompt");
    handlePageGatewayEvent(state, {
      type: "event",
      event: "sessions.changed",
      payload: { sessionKey: state.sessionKey, reason: "branch-switch" },
    });
    expect(state.chatLoading).toBe(true);
    expect(state.handleChatInputHistoryKey(up)).toBe(false);
    expect(state.chatMessage).toBe("Ask @Sam");
    expect(await load()).toBeUndefined();
    expect(state.chatLoading).toBe(false);
    expect(state.handleChatInputHistoryKey(up)).toBe(false);
    await load();
    expect(state.handleChatInputHistoryKey(up)).toBe(true);
    expect(state.chatMessage).toBe("message 3");
  },
);

it.each(["accepted", "cached"] as const)(
  "retires %s local prompts when the chat is gone",
  async (source) => {
    const { state, request, load } = await loadedComposer(source);
    recordNonTranscriptInputHistory(state, "Old version prompt");
    request.mockResolvedValueOnce({ messages: [] });
    await load();
    expect(state.currentSessionId).toBeNull();
    expect(await state.handleChatInputHistoryKey(up)).toBe(false);
    expect(state.chatMessage).toBe("Ask @Sam");
  },
);

it("preserves the parked draft before the chat has a transcript", async () => {
  const { state, request, load } = await loadedComposer("cached");
  state.currentSessionId = null;
  state.chatMessages = [];
  recordNonTranscriptInputHistory(state, "/status");
  expect(state.handleChatInputHistoryKey(up)).toBe(true);
  expect(state.chatMessage).toBe("/status");
  request.mockResolvedValueOnce({ messages: [] });
  await load();
  expect(state.chatMessage).toBe("Ask @Sam");
  expect(state.chatMentions).toEqual([{ profileId: "sam", start: 4, end: 8 }]);
});

it("finishes an admitted cached lookup while its chat refreshes", async () => {
  const { state, request, load } = await loadedComposer("cached");
  state.chatMessages = [clipped("cached", 1)];
  const lookup = Promise.withResolvers<typeof restored>();
  const history = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(lookup.promise).mockReturnValueOnce(history.promise);
  const pending = state.handleChatInputHistoryKey(up);
  await vi.waitFor(() => expect(request.mock.lastCall?.[0]).toBe("chat.message.get"));
  const refresh = load();
  try {
    lookup.resolve(restored);
    expect(await pending).toBe(true);
    expect(state.chatMessage).toBe(full);
  } finally {
    history.resolve({ sessionId: "current", messages: state.chatMessages });
    await refresh;
  }
  expect(state.handleChatInputHistoryKey(down)).toBe(true);
  expect(state.chatMessage).toBe("Ask @Sam");
});

it.each(["branch switch", "window reset"])("rejects delayed recall during a %s", async (reason) => {
  const { state, request, load } = await loadedComposer();
  request.mockResolvedValueOnce({ sessionId: "current", messages: [clipped("old", 1)] });
  await load();
  const lookup = Promise.withResolvers<typeof restored>();
  const change = Promise.withResolvers<object>();
  vi.spyOn(state.sessions, "switchBranch").mockReturnValue(change.promise);
  request.mockReturnValueOnce(lookup.promise);
  const pending = state.handleChatInputHistoryKey(up);
  await vi.waitFor(() => expect(request.mock.lastCall?.[0]).toBe("chat.message.get"));
  const switching =
    reason === "branch switch" ? switchChatHistoryBranch(state, "selected") : undefined;
  if (!switching) {
    chatHistoryRequests(state).windowReset = { isCurrent: () => true };
  }
  try {
    lookup.resolve(restored);
    expect(await pending).toBe(false);
    expect(state.chatMessage).toBe("Ask @Sam");
    expect(state.handleChatInputHistoryKey(up)).toBe(false);
    recordNonTranscriptInputHistory(state, "Previous version");
  } finally {
    change.resolve({});
    await (switching ?? load());
  }
  if (reason === "window reset") {
    expect(state.handleChatInputHistoryKey(up)).toBe(true);
    expect(state.chatMessage).toBe("Previous version");
  }
  expect(state.handleChatInputHistoryKey(up)).toBe(true);
  expect(state.chatMessage).toBe("message 1");
});

it.each([
  { sessionId: "current", windowReset: true, edited: false },
  { sessionId: "current", windowReset: true, edited: true },
  { sessionId: "replacement", windowReset: false, edited: false },
])(
  "preserves the draft across transcript replacement ($sessionId, edited: $edited)",
  async ({ sessionId, windowReset, edited }) => {
    const { state, request, load } = await loadedComposer();
    recordNonTranscriptInputHistory(state, "Discarded prompt");
    request.mockResolvedValueOnce({
      sessionId,
      messages: [nativeHistoryMessage(3)],
      windowReset,
    });
    const refresh = load();
    expect(state.handleChatInputHistoryKey(up)).toBe(true);
    expect(state.chatMessage).toBe("Discarded prompt");
    if (edited) {
      state.handleChatDraftChange("My newer edit");
    }
    await refresh;
    expect(state.chatMessage).toBe(edited ? "My newer edit" : "Ask @Sam");
    expect(state.chatMentions).toEqual(edited ? [] : [{ profileId: "sam", start: 4, end: 8 }]);
    expect(state.handleChatInputHistoryKey(down)).toBe(false);
    if (sessionId === "current") {
      expect(state.handleChatInputHistoryKey(up)).toBe(true);
      expect(state.chatMessage).toBe("Discarded prompt");
    }
    expect(state.handleChatInputHistoryKey(up)).toBe(true);
    expect(state.chatMessage).toBe("message 3");
  },
);

it("keeps in-flight older recall when real hydration refreshes the same recent window", async () => {
  const older = Promise.withResolvers<unknown>();
  const recent = {
    sessionId: "same-session",
    sessionInfo: {
      key: "agent:main:current",
      kind: "direct",
      sessionId: "same-session",
      updatedAt: 1,
    },
    messages: [nativeHistoryMessage(203)],
    hasMore: true,
    olderCursor: "older-stable",
  };
  const req = vi.fn(async (_method: string, params: { cursor?: string }) =>
    params.cursor === "older-stable" ? older.promise : recent,
  );
  const { state } = createNativeShowEarlierPane(req, 203);
  await loadChatHistory(state, { deferBranches: true });
  expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older-stable" });
  state.handleChatDraftChange("My draft");
  expect(await state.handleChatInputHistoryKey(up)).toBe(true);
  const before = chatHistoryRequests(state).historyVersion;
  const round = state.chatInputRecall;
  const pending = state.handleChatInputHistoryKey(up);
  await vi.waitFor(() =>
    expect(req.mock.calls.some(([, p]) => p.cursor === "older-stable")).toBe(true),
  );
  await loadChatHistory(state, { deferBranches: true });
  expect(state.currentSessionId).toBe("same-session");
  expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older-stable" });
  expect(state.chatInputRecall).toBe(round);
  expect(chatHistoryRequests(state).historyVersion).toBeGreaterThan(before);
  older.resolve({
    messages: [nativeHistoryMessage(201)],
    hasMore: false,
    sessionId: "same-session",
  });
  expect(await pending).toBe(true);
  expect(state.chatMessage).toBe("message 201");
});
it.each([2, 100])(
  "%i references to the same full text do not hide the next distinct prompt",
  async (n) => {
    const req = vi.fn(async (method: string) =>
      method === "chat.message.get"
        ? restored
        : {
            messages: [{ role: "user", content: "Older distinct instruction." }],
            hasMore: false,
            sessionId: "session-id",
          },
    );
    const { state } = createNativeShowEarlierPane(req, 203);
    state.connected = true;
    state.currentSessionId = "session-id";
    state.chatMessages = Array.from({ length: n }, (_, i) => clipped("duplicate-" + i, i + 1));
    state.handleChatDraftChange("My draft");
    const press = () => state.handleChatInputHistoryKey(up);
    expect(await press()).toBe(true);
    expect(state.chatMessage).toBe(full);
    expect(req.mock.calls.map(([method]) => method)).toEqual(["chat.message.get"]);
    expect(await press()).toBe(true);
    expect(state.chatMessage).toBe("Older distinct instruction.");
    expect(req.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
    await state.handleChatInputHistoryKey(down);
    expect(state.chatMessage).toBe(full);
    await state.handleChatInputHistoryKey(down);
    expect(state.chatMessage).toBe("My draft");
  },
);
it("Shift+Down cancels held full-text recall and immediately unlocks Enter", async () => {
  const held = Promise.withResolvers<typeof restored>();
  const req = vi.fn((_method: string) => held.promise);
  const { state } = createNativeShowEarlierPane(req);
  state.connected = true;
  state.currentSessionId = "session-id";
  state.chatMessages = [clipped("delayed", 1)];
  state.handleChatDraftChange("Unsent request");
  const send = vi.fn();
  const nav = vi.fn(state.handleChatInputHistoryKey);
  const { container } = renderComposerFixture({
    draft: state.chatMessage,
    getDraft: () => state.chatMessage,
    onDraftChange: state.handleChatDraftChange,
    onHistoryKeydown: nav,
    onSend: send,
  });
  const input = container.querySelector("textarea");
  if (!input) {
    throw new Error("Composer did not mount");
  }
  input.setSelectionRange(0, 0);
  const key = (k: string, shiftKey = false) => {
    const e = new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true });
    input.dispatchEvent(e);
    return e;
  };
  key("ArrowUp");
  await vi.waitFor(() => expect(req).toHaveBeenCalledTimes(1));
  expect(req.mock.calls[0]?.[0]).toBe("chat.message.get");
  key("Enter");
  expect(send).not.toHaveBeenCalled();
  expect(key("ArrowDown", true).defaultPrevented).toBe(false);
  expect(state.chatInputRecall?.pending).toBeUndefined();
  key("Enter");
  expect(send).toHaveBeenCalledTimes(1);
  held.resolve(restored);
  expect(await nav.mock.results[0]?.value).toBe(false);
  expect(state.chatMessage).not.toBe(full);
});
it("does not erase a new owner with the same displayed error", async () => {
  const msg = "History unavailable";
  const req = vi
    .fn()
    .mockRejectedValueOnce(new Error(msg))
    .mockResolvedValueOnce({ messages: [nativeHistoryMessage(201)] });
  const { state } = createNativeShowEarlierPane(req, 203);
  await state.handleChatInputHistoryKey(up);
  await state.handleChatInputHistoryKey(up);
  expect(state.chatError).toBe(msg);
  const newer = new Error("new operation detail");
  state.setRecoverableChatError(msg, newer);
  expect(state.lastErrorDetail).toBe(newer);
  await state.handleChatInputHistoryKey(down);
  await state.handleChatInputHistoryKey(up);
  await state.handleChatInputHistoryKey(up);
  expect(state.chatMessage).toBe("message 201");
  expect(state.chatError).toBe(msg);
  expect(state.lastError).toBe(msg);
  expect(state.lastErrorDetail).toBe(newer);
});

it("resumes after a bounded run of duplicate full messages without selecting them twice", async () => {
  const request = vi.fn(async (method: string) =>
    method === "chat.message.get"
      ? restored
      : { messages: [{ role: "user", content: "Older distinct prompt" }] },
  );
  const { state } = createNativeShowEarlierPane(request, 203);
  state.currentSessionId = "session-id";
  state.chatMessages = [
    { role: "user", content: "Last loaded", timestamp: 0 },
    ...Array.from({ length: 103 }, (_, i) => clipped("dup-" + i, i + 1)),
  ];
  const press = () => state.handleChatInputHistoryKey(up);
  expect(await press()).toBe(true);
  expect(state.chatMessage).toBe(full);
  expect(await press()).toBe(false);
  expect(request.mock.calls).toHaveLength(101);
  expect(state.chatMessage).toBe(full);
  expect(await press()).toBe(true);
  expect(state.chatMessage).toBe("Last loaded");
  expect(request.mock.calls.every(([method]) => method === "chat.message.get")).toBe(true);
});

it("continues a sparse scan from its own cursor after the same recent window refreshes", async () => {
  const recent = {
    sessionInfo: { key: "agent:main:current", kind: "direct", sessionId: "same", updatedAt: 1 },
    sessionId: "same",
    messages: [nativeHistoryMessage(203)],
    hasMore: true,
    olderCursor: "page-0",
  };
  const cursors: string[] = [];
  const request = vi.fn(async (_method: string, params: { cursor?: string }) => {
    if (!params.cursor) {
      return recent;
    }
    cursors.push(params.cursor);
    return cursors.length === 4
      ? { messages: [nativeHistoryMessage(201)], sessionId: "same", hasMore: false }
      : {
          messages: [nativeHistoryMessage(202)],
          sessionId: "same",
          hasMore: true,
          olderCursor: "page-" + cursors.length,
        };
  });
  const { state } = createNativeShowEarlierPane(request, 203);
  await loadChatHistory(state, { deferBranches: true });
  expect(await state.handleChatInputHistoryKey(up)).toBe(true);
  expect(await state.handleChatInputHistoryKey(up)).toBe(false);
  await loadChatHistory(state, { deferBranches: true });
  expect(await state.handleChatInputHistoryKey(up)).toBe(true);
  expect(cursors).toEqual(["page-0", "page-1", "page-2", "page-3"]);
  expect(state.chatMessage).toBe("message 201");
});
