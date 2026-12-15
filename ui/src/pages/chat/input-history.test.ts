/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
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

it.each(["recall", "edit", "cancel", "retry", "unavailable"])(
  "recovers capped prompts without replacing a newer draft: %s",
  async (action) => {
    const full = "Field notes.".repeat(1_000) + " Keep the final instruction.";
    const response = Promise.withResolvers<{ ok: boolean; message: unknown }>();
    const request = vi.fn(() => response.promise);
    if (action === "retry") {
      request.mockRejectedValueOnce(new Error("Connection interrupted"));
    }
    const { state } = createNativeShowEarlierPane(request);
    state.connected = true;
    state.currentSessionId = "saved-session";
    state.chatMessage = "Unsent draft";
    state.chatMessages = [
      {
        role: "user",
        content: [{ type: "text", text: full.slice(0, 8_000) }],
        __openclaw: { id: "long-prompt", truncated: true },
      },
    ];
    if (action === "unavailable") {
      state.chatMessages.unshift({ role: "user", content: "Earlier note" });
    }
    const pending = state.handleChatInputHistoryKey(keyInput("ArrowUp"));
    expect(state.chatMessage).toBe("Unsent draft");
    if (action === "edit") {
      state.handleChatDraftChange("New draft");
    } else if (action === "cancel") {
      await state.handleChatInputHistoryKey(keyInput("ArrowDown", state.chatMessage.length));
    }
    response.resolve({
      ok: action !== "unavailable",
      message: { role: "user", content: [{ type: "text", text: full }] },
    });
    const recovered = action === "recall" || action === "retry";
    expect(await pending).toBe(recovered);
    expect(request).toHaveBeenCalledTimes(action === "retry" || action === "unavailable" ? 2 : 1);
    expect(state.chatMessage).toBe(
      recovered ? full : action === "edit" ? "New draft" : "Unsent draft",
    );
    if (recovered) {
      await state.handleChatInputHistoryKey(keyInput("ArrowDown", full.length));
      expect(state.chatMessage).toBe("Unsent draft");
    }
    if (action === "unavailable") {
      expect(state.chatError).toBeNull();
      await state.handleChatInputHistoryKey(keyInput("ArrowUp"));
      expect(state.chatMessage).toBe("Earlier note");
    }
  },
);

it("passes uncached prompts offline without losing the draft or connected recall", async () => {
  const full = "Saved field notes.".repeat(800);
  const request = vi.fn(async () => ({
    ok: true,
    message: { role: "user", content: [{ type: "text", text: full }] },
  }));
  const { state } = createNativeShowEarlierPane(request);
  state.currentSessionId = "saved-session";
  state.connected = false;
  state.chatMessage = "Unsent draft";
  state.chatMessages = [
    { role: "user", timestamp: 1, content: [{ type: "text", text: "Older prompt" }] },
    {
      role: "user",
      timestamp: 2,
      content: [{ type: "text", text: full.slice(0, 8_000) }],
      __openclaw: { id: "long-prompt", truncated: true },
    },
    { role: "user", timestamp: 3, content: [{ type: "text", text: "Recent prompt" }] },
  ];
  const press = (key: ChatInputHistoryKeyInput["key"]) =>
    state.handleChatInputHistoryKey(
      keyInput(key, key === "ArrowUp" ? 0 : state.chatMessage.length),
    );
  for (const [key, text] of [
    ["ArrowUp", "Recent prompt"],
    ["ArrowUp", "Older prompt"],
    ["ArrowDown", "Recent prompt"],
    ["ArrowDown", "Unsent draft"],
  ] as const) {
    expect(await press(key)).toBe(true);
    expect(state.chatMessage).toBe(text);
  }
  expect(request).not.toHaveBeenCalled();
  state.connected = true;
  await press("ArrowUp");
  await press("ArrowUp");
  expect(state.chatMessage).toBe(full);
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

it.each(["original", "replacement", "unavailable"])(
  "checks a handed-off draft against the opening transcript: %s",
  async (sessionId) => {
    const { state } = createNativeShowEarlierPane(
      vi.fn().mockImplementation(async () => {
        if (sessionId === "unavailable") {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "History read failed" });
        }
        return {
          sessionInfo: { key: "agent:main:current", kind: "direct", sessionId, updatedAt: 1 },
          messages: [nativeHistoryMessage(1)],
        };
      }),
    );
    const { state: dock } = createNativeShowEarlierPane(vi.fn(), 1);
    dock.currentSessionId = "original";
    dock.chatMessage = "Unsent Home follow-up.";
    await handleChatInputHistoryKey(dock, keyInput("ArrowUp"));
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

it("keeps drafts across refreshes and reconnects, not transcript replacements", async () => {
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
    .mockRejectedValueOnce(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "History read failed" }),
    )
    .mockResolvedValueOnce(page("replacement", []));
  const { state } = createNativeShowEarlierPane(request);
  const refresh = () => loadChatHistory(state, { deferBranches: true });
  const press = (key: ChatInputHistoryKeyInput["key"]) =>
    handleChatInputHistoryKey(state, keyInput(key));
  await refresh();
  const draft = "Ask @Sam tomorrow";
  const mentions = [{ profileId: "sam", start: 4, end: 8 }];
  state.handleChatDraftChange(draft, mentions);
  await press("ArrowUp");
  expect(state.chatMessage).toBe("message 1");
  expect(state.chatMentions).toEqual([]);
  state.connectionEpoch += 1;
  await refresh();
  expect(state.chatMessage).toBe("message 1");
  await press("ArrowDown");
  expect(state.chatMessage).toBe(draft);
  expect(state.chatMentions).toEqual(mentions);
  await press("ArrowUp");
  expect(state.chatMessage).toBe("message 3");
  await refresh();
  await press("ArrowDown");
  expect(state.chatMessage).toBe(draft);
  await press("ArrowUp");
  await refresh();
  expect(press("ArrowDown")).toBe(false);
});
