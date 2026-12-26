/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import {
  handleChatDraftChange,
  handleChatInputHistoryKey,
  type ChatInputHistoryKeyInput,
} from "./input-history.ts";

function keyInput(key: ChatInputHistoryKeyInput["key"], caret = 0): ChatInputHistoryKeyInput {
  return {
    key,
    selectionStart: caret,
    selectionEnd: caret,
  };
}

it.each(["recall", "edit", "cancel", "retry", "unavailable", "replace transcript"])(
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
      untimedMessage("user", [{ type: "text", text: full.slice(0, 8_000) }], {
        id: "long-prompt",
        truncated: true,
      }),
    ];
    if (action === "unavailable") {
      state.chatMessages.unshift({ role: "user", content: "Earlier note" });
    }
    const pending = state.handleChatInputHistoryKey(keyInput("ArrowUp"));
    expect(state.chatMessage).toBe("Unsent draft");
    if (action === "replace transcript") {
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      state.currentSessionId = "replacement";
    } else if (action === "edit") {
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
    if (action === "retry" || action === "unavailable") {
      expect(request).toHaveBeenCalledTimes(2);
    }
    expect(state.chatMessage).toBe(
      recovered ? full : action === "edit" ? "New draft" : "Unsent draft",
    );
    if (recovered) {
      await state.handleChatInputHistoryKey(keyInput("ArrowDown", full.length));
      expect(state.chatMessage).toBe("Unsent draft");
    }
    if (action === "unavailable") {
      expect(state.chatError).toBeFalsy();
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

it("bounds recall by users and does not skip prompts prepended during a round", async () => {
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
    state.handleChatInputHistoryKey({
      key,
      selectionStart: caret,
      selectionEnd: caret,
    });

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
  const rendered = state.chatMessages;
  expect(await press("ArrowUp")).toBe(true);
  expect(state.chatMessage).toBe("message 201");
  expect(state.chatMessages).toBe(rendered);
  expect(press("ArrowDown")).toBe(true);
  expect(state.chatMessage).toBe("message 203");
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

it("recalls distinct loaded prompts before reading past their window", () => {
  const request = vi.fn();
  const { state } = createNativeShowEarlierPane(request, 203);
  state.chatMessages = ["Earlier loaded prompt", ...Array<string>(100).fill("Repeated prompt")].map(
    (text, timestamp) => ({ role: "user", content: text, timestamp }),
  );
  expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
  expect(state.chatMessage).toBe("Repeated prompt");
  expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
  expect(state.chatMessage).toBe("Earlier loaded prompt");
  expect(request).not.toHaveBeenCalled();
});

it("consumes a boundary probe without recalling probe rows or mutating rendered history", async () => {
  const anchor = {
    ...nativeHistoryMessage(203),
    __openclaw: { seq: 203, id: "recall-203" },
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      messages: [
        {
          ...anchor,
          content: [{ type: "text", text: "Probe context must not enter recall" }],
        },
      ],
      hasMore: true,
      olderCursor: "reopened",
      sessionId: "session-id",
    })
    .mockResolvedValueOnce({
      messages: [nativeHistoryMessage(201)],
      hasMore: false,
      sessionId: "session-id",
    });
  const { state } = createNativeShowEarlierPane(request, 203);
  state.currentSessionId = "session-id";
  state.chatMessage = "Current draft";
  state.chatMessages = [anchor, nativeHistoryMessage(204)];
  state.chatHistoryPagination = { hasMore: true, needsBoundary: true };
  const rendered = state.chatMessages;
  const originalMessages = [...rendered];
  const pagination = state.chatHistoryPagination;

  expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
  expect(state.chatMessage).toBe("message 203");
  const pending = state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  expect(pending).toBeInstanceOf(Promise);
  expect(await pending).toBe(true);

  expect(state.chatMessage).toBe("message 201");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.[0]).toBe("chat.history");
  expect(request.mock.calls[0]?.[1]).toMatchObject({ messageId: "recall-203" });
  expect(request.mock.calls[1]?.[0]).toBe("chat.history");
  expect(request.mock.calls[1]?.[1]).toMatchObject({ cursor: "reopened" });
  expect(state.chatMessages).toBe(rendered);
  expect(state.chatMessages).toEqual(originalMessages);
  expect(state.chatHistoryPagination).toBe(pagination);
});

it.each(["missing", "repeated", "reset"] as const)(
  "reopens the held boundary after a %s continuation without publishing a page",
  async (cursor) => {
    const request = vi.fn().mockResolvedValueOnce({
      messages: [nativeHistoryMessage(201)],
      hasMore: true,
      sessionId: "session-id",
      ...(cursor === "reset" ? { windowReset: true, olderCursor: "invalidated-edge" } : {}),
      ...(cursor === "repeated" ? { olderCursor: "older-2" } : {}),
    });
    const { state } = createNativeShowEarlierPane(request, 203);
    state.currentSessionId = "session-id";
    state.chatMessage = "Current draft";
    state.chatHistoryPagination = { hasMore: true, olderCursor: "older-2" };
    const anchor = { ...nativeHistoryMessage(203), __openclaw: { seq: 203, id: "anchor" } };
    state.chatMessages = [anchor, nativeHistoryMessage(204)];
    const rendered = state.chatMessages;
    const originalMessages = [...rendered];

    expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
    expect(state.chatMessage).toBe("message 203");
    const pending = state.handleChatInputHistoryKey(recallKey("ArrowUp"));
    expect(await pending).toBe(false);

    expect(state.chatError).toBeTruthy();
    expect(state.chatMessage).toBe("message 203");
    expect(request).toHaveBeenCalledTimes(1);
    request
      .mockResolvedValueOnce({
        messages: [anchor],
        sessionId: "session-id",
        olderCursor: "reopened",
      })
      .mockResolvedValueOnce({ messages: [nativeHistoryMessage(199)], sessionId: "session-id" });
    await state.handleChatInputHistoryKey(recallKey("ArrowUp"));
    expect(
      request.mock.calls.slice(1).map(([, params]) => params.cursor ?? params.messageId),
    ).toEqual(["anchor", "reopened"]);
    expect(state.chatMessage).toBe("message 199");
    expect(state.chatError).toBeFalsy();
    expect(state.chatMessages).toBe(rendered);
    expect(state.chatMessages).toEqual(originalMessages);
  },
);

it("guides recall retry only while its boundary selector survives", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      messages: [],
      hasMore: true,
      olderCursor: "older-2",
      sessionId: "session-id",
    })
    .mockResolvedValueOnce({ windowReset: true, messages: [], sessionId: "session-id" });
  const { state } = createNativeShowEarlierPane(request, 203);
  state.currentSessionId = "session-id";
  state.chatMessages = [
    { ...nativeHistoryMessage(203), __openclaw: { id: "anchor", seq: 203 } },
    nativeHistoryMessage(204),
  ];
  state.handleChatDraftChange("Unsent draft");
  const up = () => state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  expect(await up()).toBe(true);
  expect(await up()).toBe(false);
  expect(state.chatError).toMatch(/ArrowUp.*retry/u);
  expect(await up()).toBe(false);
  expect(state.chatError).toMatch(/draft.*ArrowDown.*reload/u);
  expect(state.chatError).not.toContain("ArrowUp");
  expect(up()).toBe(false);
  expect(request.mock.calls.map(([, params]) => params.cursor ?? params.messageId)).toEqual([
    "older-2",
    "anchor",
  ]);
  expect(state.chatMessage).toBe("message 203");
  await state.handleChatInputHistoryKey(recallKey("ArrowDown"));
  expect(state.chatMessage).toBe("Unsent draft");
});

it("does not consume another Up when the rejected boundary has no replacement", async () => {
  const request = vi.fn().mockResolvedValue({ windowReset: true, sessionId: "session-id" });
  const { state } = createNativeShowEarlierPane(request, 203);
  state.currentSessionId = "session-id";
  state.chatHistoryPagination = { hasMore: true, needsBoundary: true };
  state.chatMessages = [{ ...nativeHistoryMessage(203), __openclaw: { seq: 203, id: "anchor" } }];
  const up = () => state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  expect(up()).toBe(true);
  expect(await up()).toBe(false);
  expect(state.chatError).toBeTruthy();
  expect(up()).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});

it("clears a recall error when a new traversal successfully retries", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("History unavailable"))
    .mockResolvedValueOnce({ messages: [nativeHistoryMessage(201)] });
  const { state } = createNativeShowEarlierPane(request, 203);
  const press = (key: "ArrowUp" | "ArrowDown") => state.handleChatInputHistoryKey(recallKey(key));
  expect(press("ArrowUp")).toBe(true);
  await press("ArrowUp");
  expect(state.chatError).toBe("History unavailable");
  expect(press("ArrowDown")).toBe(true);
  expect(press("ArrowUp")).toBe(true);
  await press("ArrowUp");
  expect(state.chatMessage).toBe("message 201");
  expect(state.chatError).toBeFalsy();
});

it.each(["connection", "session", "transcript"] as const)(
  "ignores a pending history page after the %s scope changes",
  async (scope) => {
    const page = createDeferred<{
      messages: unknown[];
      hasMore: boolean;
      sessionId: string;
    }>();
    const request = vi.fn().mockReturnValueOnce(page.promise);
    const { state } = createNativeShowEarlierPane(request, 203);
    state.currentSessionId = "session-id";
    state.chatMessage = "Current draft";
    const rendered = state.chatMessages;
    const originalMessages = [...rendered];

    expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
    expect(state.chatMessage).toBe("message 203");
    const pending = state.handleChatInputHistoryKey(recallKey("ArrowUp"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    if (scope === "connection") {
      state.connectionEpoch = (state.connectionEpoch ?? 0) + 1;
    } else if (scope === "transcript") {
      state.currentSessionId = "replacement";
    } else {
      state.sessionKey = "agent:main:other";
      state.chatMessage = "Other draft";
    }
    page.resolve({
      messages: [nativeHistoryMessage(201)],
      hasMore: false,
      sessionId: "session-id",
    });
    expect(await pending).toBe(false);

    expect(state.chatMessage).toBe(scope === "session" ? "Other draft" : "message 203");
    expect(request).toHaveBeenCalledTimes(1);
    expect(state.chatMessages).toBe(rendered);
    expect(state.chatMessages).toEqual(originalMessages);
  },
);

it.each(["reconnect", "navigate"] as const)(
  "preserves the saved draft and later recall after %s interrupts pending Up",
  async (action) => {
    const page = createDeferred<{
      messages: unknown[];
      hasMore: boolean;
      sessionId: string;
    }>();
    const older = {
      messages: [nativeHistoryMessage(201)],
      hasMore: false,
      sessionId: "session-id",
    };
    const request = vi.fn().mockReturnValueOnce(page.promise).mockResolvedValue(older);
    const { state } = createNativeShowEarlierPane(request, 203);
    state.currentSessionId = "session-id";
    state.chatMessage = "Saved draft";
    const press = (key: "ArrowUp" | "ArrowDown") =>
      state.handleChatInputHistoryKey(
        recallKey(key, key === "ArrowDown" ? state.chatMessage.length : 0),
      );

    expect(press("ArrowUp")).toBe(true);
    const pending = press("ArrowUp");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    if (action === "reconnect") {
      state.connectionEpoch = (state.connectionEpoch ?? 0) + 1;
    } else {
      expect(press("ArrowDown")).toBe(true);
      expect(state.chatMessage).toBe("Saved draft");
      expect(press("ArrowUp")).toBe(true);
    }
    page.resolve(older);
    expect(await pending).toBe(false);
    expect(state.chatMessage).toBe("message 203");

    const next = press("ArrowUp");
    expect(await next).toBe(true);
    expect(state.chatMessage).toBe("message 201");
    expect(request).toHaveBeenCalledTimes(2);
    expect(press("ArrowDown")).toBe(true);
    expect(press("ArrowDown")).toBe(true);
    expect(state.chatMessage).toBe("Saved draft");
  },
);

const recallKey = (key: "ArrowUp" | "ArrowDown", caret = 0) => ({
  key,
  selectionStart: caret,
  selectionEnd: caret,
});

it("joins overlapping Up presses and restores the unsent draft and mentions", async () => {
  const page = createDeferred<{ messages: unknown[]; hasMore: boolean }>();
  const request = vi.fn(() => page.promise);
  const { state } = createNativeShowEarlierPane(request, 203);
  state.chatMessage = "@alex Draft to retain";
  state.chatMentions = [{ profileId: "alex", start: 0, end: 5 }];
  const transcript = state.chatMessages;
  const press = (key: "ArrowUp" | "ArrowDown") => state.handleChatInputHistoryKey(recallKey(key));
  expect(press("ArrowUp")).toBe(true);
  expect(state.chatMessage).toBe("message 203");
  const pending = press("ArrowUp");
  expect(pending).toBeInstanceOf(Promise);
  expect(press("ArrowUp")).toBe(pending);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  page.resolve({
    messages: [199, 200, 201, 202].map((seq) => nativeHistoryMessage(seq)),
    hasMore: false,
  });
  await expect(pending).resolves.toBe(true);
  expect(state.chatMessage).toBe("message 201");
  expect(press("ArrowDown")).toBe(true);
  expect(state.chatMessage).toBe("message 203");
  expect(press("ArrowDown")).toBe(true);
  expect(state.chatMessage).toBe("@alex Draft to retain");
  expect(state.chatMentions).toEqual([{ profileId: "alex", start: 0, end: 5 }]);
  expect(state.chatMessages).toBe(transcript);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([203, 204]);
  expect(request).toHaveBeenCalledTimes(1);
});

it("yields after three sparse pages and resumes from the next cursor on another Up", async () => {
  const cursors: string[] = [];
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) => {
    cursors.push(cursor);
    const index = ["older-2", "page-2", "page-3", "page-4"].indexOf(cursor);
    if (index < 0) {
      throw new Error("Unexpected cursor");
    }
    return index === 3
      ? { messages: [nativeHistoryMessage(201)], hasMore: false }
      : { messages: [nativeHistoryMessage(202)], olderCursor: "page-" + (index + 2) };
  });
  const { state } = createNativeShowEarlierPane(request, 203);
  // No user prompt in the loaded window. Hitting the budget still retains progress.
  state.chatMessages = [nativeHistoryMessage(204)];
  const transcript = state.chatMessages;
  state.chatMessage = "Draft to retain";
  const up = () => state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  await up();
  expect(cursors).toEqual(["older-2", "page-2", "page-3"]);
  expect(state.chatMessage).toBe("Draft to retain");
  await up();
  expect(cursors).toEqual(["older-2", "page-2", "page-3", "page-4"]);
  expect(state.chatMessage).toBe("message 201");
  expect(state.handleChatInputHistoryKey(recallKey("ArrowDown"))).toBe(true);
  expect(state.chatMessage).toBe("Draft to retain");
  expect(state.chatMessages).toBe(transcript);
});

it("cancels before the older-prompt module starts its first read", async () => {
  const request = vi.fn();
  const { state } = createNativeShowEarlierPane(request, 203);
  state.chatMessage = "Unsent draft";
  expect(state.handleChatInputHistoryKey(recallKey("ArrowUp"))).toBe(true);
  const pending = state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  expect(pending).toBeInstanceOf(Promise);
  expect(state.handleChatInputHistoryKey(recallKey("ArrowDown"))).toBe(true);
  await expect(pending).resolves.toBe(false);
  expect(request).not.toHaveBeenCalled();
  expect(state.chatMessage).toBe("Unsent draft");
});

it.each(["down", "down in text", "modified down", "edit", "replace edge"] as const)(
  "ignores late pages and errors after %s cancels an older read",
  async (action) => {
    for (const reject of [false, true]) {
      const page = createDeferred<{ messages: unknown[]; olderCursor: string }>();
      const request = vi
        .fn()
        .mockReturnValueOnce(page.promise)
        .mockResolvedValue({
          messages: [nativeHistoryMessage(201)],
          hasMore: false,
        });
      const { state } = createNativeShowEarlierPane(request, 203);
      const transcript = state.chatMessages;
      const mentions = [{ profileId: "alex", start: 0, end: 5 }];
      state.chatMessage = "@alex Draft to retain";
      state.chatMentions = mentions;
      const press = (key: "ArrowUp" | "ArrowDown") =>
        state.handleChatInputHistoryKey(recallKey(key));
      expect(press("ArrowUp")).toBe(true);
      const pending = press("ArrowUp");
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      if (action === "edit") {
        handleChatDraftChange(state, "Edited draft");
      } else if (action === "down") {
        expect(press("ArrowDown")).toBe(true);
      } else if (action === "down in text" || action === "modified down") {
        expect(
          state.handleChatInputHistoryKey({
            ...recallKey("ArrowDown", action === "down in text" ? 3 : 0),
            modified: action === "modified down",
          }),
        ).toBe(false);
      } else {
        state.chatHistoryPagination = { hasMore: true, olderCursor: "replacement" };
      }
      if (reject) {
        page.reject(new Error("Obsolete read"));
      } else {
        page.resolve({ messages: [nativeHistoryMessage(202)], olderCursor: "obsolete" });
      }
      await pending;
      expect(request).toHaveBeenCalledTimes(1);
      expect(state.chatError).toBeFalsy();
      if (action === "down in text" || action === "modified down") {
        expect(state.chatMessage).toBe("message 203");
        expect(press("ArrowDown")).toBe(true);
      }
      if (action === "replace edge") {
        expect(state.chatMessage).toBe("message 203");
        await press("ArrowUp");
        expect(request.mock.calls[1]?.[1]).toMatchObject({ cursor: "replacement" });
        expect(state.chatMessage).toBe("message 201");
        expect(press("ArrowDown")).toBe(true);
        expect(press("ArrowDown")).toBe(true);
      }
      expect(state.chatMessage).toBe(action === "edit" ? "Edited draft" : "@alex Draft to retain");
      if (action !== "edit") {
        expect(state.chatMentions).toEqual(mentions);
      }
      expect(state.chatMessages).toBe(transcript);
    }
  },
);

it("recovers the complete selected prompt from loaded and unloaded history", async () => {
  const response = Promise.withResolvers<{ ok: boolean; message: unknown }>();
  const excerpt = untimedMessage("user", "Excerpt", { id: "older-id", truncated: true });
  const prompt = { ...excerpt, __openclaw: { id: "loaded-id", truncated: true } };
  const full = "Complete prompt with final instruction.";
  const request = vi.fn(async (method: string, params: { messageId?: string }) => {
    if (method === "chat.history") {
      return { messages: [excerpt], hasMore: false, sessionId: "session-id" };
    }
    if (method === "chat.message.get" && params.messageId === "loaded-id") {
      return response.promise;
    }
    if (method === "chat.message.get" && params.messageId === "older-id") {
      return { ok: true, message: { role: "user", content: "Older complete prompt" } };
    }
    throw new Error(`Unexpected recall request: ${method}`);
  });
  const { state } = createNativeShowEarlierPane(request, 203);
  state.connected = true;
  state.currentSessionId = "session-id";
  state.chatMessage = "Unsent draft";
  state.chatMessages = [prompt];
  const initial = state.chatMessages;
  const press = (key: "ArrowUp" | "ArrowDown") => {
    const caret = key === "ArrowUp" ? 0 : state.chatMessage.length;
    return state.handleChatInputHistoryKey({ key, selectionStart: caret, selectionEnd: caret });
  };
  const pending = press("ArrowUp");
  expect(state.chatMessage).toBe("Unsent draft");
  response.resolve({ ok: true, message: { role: "user", content: full } });
  await pending;
  expect(state.chatMessage).toBe(full);
  await press("ArrowUp");
  expect(state.chatMessage).toBe("Older complete prompt");
  expect(state.chatMessages).toBe(initial);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "chat.message.get",
    "chat.history",
    "chat.message.get",
  ]);
  await press("ArrowDown");
  expect(state.chatMessage).toBe(full);
  await press("ArrowDown");
  expect(state.chatMessage).toBe("Unsent draft");
});

it("returns to the mentioned draft after reconnecting past a prompt skipped offline", async () => {
  const request = vi.fn();
  const { state } = createNativeShowEarlierPane(request);
  const mentions = [{ profileId: "sam", start: 4, end: 8 }];
  state.connected = false;
  state.currentSessionId = "saved-session";
  state.handleChatDraftChange("Ask @Sam tomorrow", mentions);
  state.chatMessages = [
    { role: "user", timestamp: 1, content: "Older complete prompt" },
    {
      role: "user",
      timestamp: 2,
      content: "Excerpt",
      __openclaw: { id: "newer", truncated: true },
    },
  ];
  await state.handleChatInputHistoryKey(recallKey("ArrowUp"));
  expect(state.chatMessage).toBe("Older complete prompt");
  state.connected = true;
  const caret = state.chatMessage.length;
  await state.handleChatInputHistoryKey({
    key: "ArrowDown",
    selectionStart: caret,
    selectionEnd: caret,
  });
  expect(state.chatMessage).toBe("Ask @Sam tomorrow");
  expect(state.chatMentions).toEqual(mentions);
  expect(request).not.toHaveBeenCalled();
});
