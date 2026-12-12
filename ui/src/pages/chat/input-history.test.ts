/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { handleChatInputHistoryKey } from "./input-history.ts";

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
  const press = (key: "ArrowUp" | "ArrowDown", caret = 0) =>
    handleChatInputHistoryKey(state, {
      key,
      selectionStart: caret,
      selectionEnd: caret,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
    });

  expect(press("ArrowUp").handled).toBe(true);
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
  expect(press("ArrowUp").handled).toBe(false);
  expect(press("ArrowDown").handled).toBe(true);
  expect(state.chatMessage).toBe("Draft to retain");

  for (let seq = 203; seq >= 5; seq -= 2) {
    expect(press("ArrowUp").handled).toBe(true);
    expect(state.chatMessage).toBe(`message ${seq}`);
  }
  expect(press("ArrowUp").handled).toBe(false);
  expect(press("ArrowDown", state.chatMessage.length).handled).toBe(true);
  expect(press("ArrowUp", 1).handled).toBe(false);
  expect(press("ArrowDown", 1).handled).toBe(false);
  for (let index = 0; index < 99; index++) {
    expect(press("ArrowDown", state.chatMessage.length).handled).toBe(true);
  }
  expect(state.chatMessage).toBe("Draft to retain");
});

it("restores a recalled draft and its mentions after reconnect, but not after transcript replacement", async () => {
  const page = (sessionId: string, messages: ReturnType<typeof nativeHistoryMessage>[]) => ({
    sessionInfo: { key: "agent:main:current", kind: "direct", sessionId, updatedAt: 1 },
    messages,
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("original", [nativeHistoryMessage(1)]))
    .mockResolvedValueOnce(page("original", [nativeHistoryMessage(1), nativeHistoryMessage(3)]))
    .mockResolvedValueOnce(page("replacement", []));
  const { state } = createNativeShowEarlierPane(request);
  const refresh = () => loadChatHistory(state, { deferBranches: true });
  const press = (key: "ArrowUp" | "ArrowDown") =>
    handleChatInputHistoryKey(state, {
      key,
      selectionStart: 0,
      selectionEnd: 0,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
    }).handled;

  await refresh();
  const draft = "Ask @Sam tomorrow";
  const mentions = [{ profileId: "sam", start: 4, end: 8 }];
  state.handleChatDraftChange(draft, mentions);
  expect(press("ArrowUp")).toBe(true);
  expect(state.chatMessage).toBe("message 1");
  state.connectionEpoch += 1;
  await refresh();
  expect(press("ArrowDown")).toBe(true);
  expect(state.chatMessage).toBe(draft);
  expect(state.chatMentions).toEqual(mentions);
  expect(press("ArrowUp")).toBe(true);
  expect(state.chatMessage).toBe("message 3");
  await refresh();
  expect(press("ArrowDown")).toBe(false);
});
