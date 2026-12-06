/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { handleChatInputHistoryKey, type ChatInputHistoryKeyInput } from "./input-history.ts";

function keyInput(key: ChatInputHistoryKeyInput["key"], caret = 0): ChatInputHistoryKeyInput {
  return {
    key,
    selectionStart: caret,
    selectionEnd: caret,
  };
}

it("does not recall subagent stall notices as operator input", () => {
  const state = {
    sessionKey: "agent:main:main",
    chatLoading: false,
    chatMessage: "",
    chatLocalInputHistoryBySession: {},
    chatMessages: [
      { role: "user", content: "Check the build", timestamp: 1 },
      {
        role: "user",
        content: "The review is still waiting.",
        timestamp: 2,
        provenance: { kind: "inter_session", sourceTool: "subagent_stall" },
      },
    ],
  };
  expect(handleChatInputHistoryKey(state, keyInput("ArrowUp"))).toBe(true);
  expect(state.chatMessage).toBe("Check the build");
  expect(handleChatInputHistoryKey(state, keyInput("ArrowUp"))).toBe(false);
});

it("bounds recall by users and refreshes only after leaving a round", async () => {
  const seqs = Array.from({ length: 204 }, (_, i) => i + 1);
  const request = vi.fn(async () => ({
    messages: seqs.slice(0, -2).map((seq) => nativeHistoryMessage(seq)),
    hasMore: false,
    sessionId: "session-id",
    totalMessages: seqs.length,
  }));
  const { pane, state } = createNativeShowEarlierPane(request, 203);
  state.currentSessionId = "session-id";
  state.chatMessage = "Draft to retain";
  const press = (key: ChatInputHistoryKeyInput["key"], caret = 0) =>
    handleChatInputHistoryKey(state, keyInput(key, caret));

  expect(press("ArrowUp")).toBe(true);
  expect(state.chatMessage).toBe("message 203");
  await pane.loadOlderMessages();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual(seqs);
  const pageRequest = { sessionKey: state.sessionKey, limit: 1000, cursor: "older-2" };
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "chat.history",
    expect.objectContaining(pageRequest),
    { signal: expect.any(AbortSignal) },
  );
  // Loading an older page must not change an active traversal's order.
  expect(press("ArrowUp")).toBe(false);
  expect(press("ArrowDown")).toBe(true);
  expect(state.chatMessage).toBe("Draft to retain");

  for (let seq = 203; seq >= 5; seq -= 2) {
    expect(press("ArrowUp")).toBe(true);
    expect(state.chatMessage).toBe(`message ${seq}`);
  }
  expect(press("ArrowUp")).toBe(false);
  expect(press("ArrowDown", state.chatMessage.length)).toBe(true);
  expect(press("ArrowUp", 1)).toBe(false);
  expect(press("ArrowDown", 1)).toBe(false);
  for (let index = 0; index < 99; index++) {
    expect(press("ArrowDown", state.chatMessage.length)).toBe(true);
  }
  expect(state.chatMessage).toBe("Draft to retain");
});

it.each(["original", "replacement"])(
  "checks a handed-off draft against the opening transcript: %s",
  async (sessionId) => {
    const { state } = createNativeShowEarlierPane(
      vi.fn().mockResolvedValue({
        sessionInfo: { key: "agent:main:current", kind: "direct", sessionId, updatedAt: 1 },
        messages: [nativeHistoryMessage(1)],
      }),
    );
    const { state: dock } = createNativeShowEarlierPane(vi.fn(), 1);
    dock.currentSessionId = "original";
    dock.chatMessage = "Unsent Home follow-up.";
    handleChatInputHistoryKey(dock, keyInput("ArrowUp"));
    state.chatMessage = dock.chatMessage;
    state.chatInputRecall = dock.chatInputRecall;
    await loadChatHistory(state, { deferBranches: true });
    const down = handleChatInputHistoryKey(state, keyInput("ArrowDown"));
    expect(down).toBe(sessionId === "original");
    expect(state.chatMessage).toBe(
      sessionId === "original" ? "Unsent Home follow-up." : "message 1",
    );
  },
);

it("restores the draft after a same-session refresh but not a transcript replacement", async () => {
  const earlier = nativeHistoryMessage(1);
  const incoming = nativeHistoryMessage(3);
  const page = (sessionId: string, messages: (typeof earlier)[]) => ({
    sessionInfo: { key: "agent:main:current", kind: "direct", sessionId, updatedAt: 1 },
    messages,
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("original", [earlier]))
    .mockResolvedValueOnce(page("original", [earlier, incoming]))
    .mockResolvedValueOnce(page("replacement", []));
  const { state } = createNativeShowEarlierPane(request);
  const refresh = () => loadChatHistory(state, { deferBranches: true });
  const press = (key: ChatInputHistoryKeyInput["key"]) =>
    handleChatInputHistoryKey(state, keyInput(key));
  await refresh();
  state.chatMessage = "Keep my unsent draft";
  press("ArrowUp");
  expect(state.chatMessage).toBe("message 1");
  await refresh();
  press("ArrowDown");
  expect(state.chatMessage).toBe("Keep my unsent draft");
  press("ArrowUp");
  expect(state.chatMessage).toBe("message 3");
  await refresh();
  expect(press("ArrowDown")).toBe(false);
});
