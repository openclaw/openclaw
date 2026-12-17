// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  createBrowserAnnotationAttachment,
  findChatSendPayload,
  makeChatHost,
} from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import {
  chatDraftForPersistence,
  handleChatDraftChange,
  handleChatInputHistoryKey,
} from "./input-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
useChatSendBrowserFixture();
const recipient = (profileId: string, start = 0) => ({ profileId, start, end: start + 5 });

it.each([undefined, "suggest"] as const)(
  "offsets selected recipients past reply and annotation with access %s",
  async (access) => {
    const host = makeChatHost({
      chatMessage: "  🔎 @Alex please review  ",
      chatMentions: [{ ...recipient("profile-alex", 5), ...(access ? { access } : {}) }],
      chatAttachments: [createBrowserAnnotationAttachment("mention", "@Other context")],
      chatReplyTarget: { messageId: "reply", text: "@Other quote", senderLabel: "Reader" },
      getWorkContext: () => ({ page: "chat", title: "@Other work context" }),
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host);
    const expected = "> **Reader:** @Other quote\n\n@Other context\n\n🔎 @Alex please review";
    const payload = findChatSendPayload(host);
    expect(payload).toMatchObject({
      message: expected,
      mentions: [
        { ...recipient("profile-alex", expected.indexOf("@Alex")), ...(access ? { access } : {}) },
      ],
    });
    if (!access) {
      expect(JSON.stringify(payload)).not.toContain('"access"');
    }
  },
);

it("retains replacement recipients during history loading", async () => {
  const history = createDeferred<ChatHistoryResult>();
  const host = makeChatHost({
    chatMessage: "@Alex please review",
    chatMentions: [recipient("profile-first")],
    chatLoading: true,
    currentSessionId: "existing-conversation",
    requestHandlers: {
      "chat.history": () => history.promise,
      "chat.send": { status: "started" },
    },
  });
  const sending = handleSendChat(host);
  await vi.waitFor(() =>
    expect(host.request).toHaveBeenCalledWith("chat.history", expect.anything(), {
      timeoutMs: 30_000,
      signal: expect.any(AbortSignal),
    }),
  );
  expect(host.chatMessage).toBe("");
  host.chatMessage = "@Alex please review";
  host.chatMentions = [recipient("profile-second")];
  const info: ChatHistoryResult["sessionInfo"] = {
    key: host.sessionKey,
    kind: "direct",
    updatedAt: 1,
  };
  history.resolve({
    messages: [],
    sessionInfo: { ...info, status: "done", hasActiveRun: false },
  });
  await sending;
  expect(findChatSendPayload(host).mentions).toEqual([recipient("profile-first")]);
  expect(host.chatMessage).toBe("@Alex please review");
  expect(host.chatMentions).toEqual([recipient("profile-second")]);
});

it.each(["success", "recalled", "cleared"])(
  "preserves newer composer changes when a send settles (%s)",
  async (change) => {
    const approval = change !== "success";
    const requested = createDeferred();
    const response = createDeferred<{ status: string }>();
    const previousDraft = "Original working draft";
    const prompt = approval ? "/approve approval-1 allow-once" : "Check the totals.";
    const caret = { selectionStart: 0, selectionEnd: 0 };
    const host = makeChatHost({
      chatMessage: approval ? previousDraft : prompt,
      ...(approval
        ? {
            chatRunId: "active-run",
            chatMessages: [
              { role: "user", content: previousDraft, timestamp: 1 },
              { role: "user", content: prompt, timestamp: 2 },
            ],
          }
        : {}),
      requestHandlers: {
        "chat.send": () => {
          requested.resolve();
          return response.promise;
        },
      },
    });
    if (approval) {
      expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowUp" })).toBe(true);
    }
    const sending = handleSendChat(host);
    const draft = "@Alex please keep the quarterly figures";
    const mentions = [recipient("profile-alex")];
    try {
      await requested.promise;
      expect(host.chatMessage).toBe(approval ? previousDraft : "");
      if (change === "cleared") {
        handleChatDraftChange(host, "");
      } else {
        handleChatDraftChange(host, draft, mentions);
        expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowUp" })).toBe(true);
        expect(host.chatMessage).toBe(prompt);
        if (approval) {
          expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowUp" })).toBe(true);
          expect(host.chatMessage).toBe(previousDraft);
        }
      }
    } finally {
      response.resolve({ status: approval ? "error" : "started" });
      await sending;
    }
    if (change === "cleared") {
      expect(host.chatMessage).toBe("");
      expect(host.chatMentions).toEqual([]);
      expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowDown" })).toBe(false);
      return;
    }
    expect(chatDraftForPersistence(host).chatMessage).toBe(draft);
    if (approval) {
      expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowDown" })).toBe(true);
      expect(host.chatMessage).toBe(prompt);
    }
    expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowDown" })).toBe(true);
    expect(host.chatMessage).toBe(draft);
    expect(host.chatMentions).toEqual(mentions);
  },
);

it.each(["direct", "queue", "companion", "approval"])(
  "keeps the working draft and recipient after submitting a recalled %s prompt",
  async (route) => {
    const draft = "@Alex please keep the quarterly figures";
    const mentions = [recipient("profile-alex")];
    const message =
      route === "companion"
        ? "/btw Check the totals."
        : route === "approval"
          ? "/approve approval-1 allow-once"
          : "Check the totals.";
    const companion = vi.fn();
    const host = makeChatHost({
      chatMessage: draft,
      chatMentions: mentions,
      chatMessages: [{ role: "user", content: message, timestamp: 1 }],
      chatRunId: route === "queue" || route === "approval" ? "active-run" : null,
      chatFollowUpMode: "queue",
      openSessionCompanion: companion,
      requestHandlers: { "chat.send": { status: "started" } },
    });
    const caret = { selectionStart: 0, selectionEnd: 0 };
    expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowUp" })).toBe(true);
    expect(host.chatMessage).toBe(message);
    expect(host.chatMentions).toEqual([]);

    await handleSendChat(host);

    if (route === "queue") {
      expect(host.chatQueue).toMatchObject([{ text: message }]);
      expect(host.chatQueue[0]?.mentions).toBeUndefined();
      expect(host.request).not.toHaveBeenCalled();
    } else if (route === "companion") {
      expect(companion).toHaveBeenCalledExactlyOnceWith("Check the totals.");
    } else {
      expect(findChatSendPayload(host).message).toBe(message);
      expect(findChatSendPayload(host).mentions).toBeUndefined();
    }
    expect(host.chatMessage).toBe(draft);
    expect(host.chatMentions).toEqual(mentions);
    expect(chatDraftForPersistence(host).chatMessage).toBe(draft);
    expect(handleChatInputHistoryKey(host, { ...caret, key: "ArrowDown" })).toBe(false);
    expect(host.chatMessage).toBe(draft);
    expect(host.chatMentions).toEqual(mentions);
  },
);

it("clears the submitted working draft when older prompt recall is still pending", async () => {
  const olderPrompt = createDeferred<boolean>();
  const host = makeChatHost({
    chatMessage: "@Alex please review",
    chatMentions: [recipient("profile-alex")],
    chatMessages: [
      { role: "user", content: "Earlier prompt preview", __openclaw: { truncated: true } },
    ],
    requestHandlers: { "chat.send": { status: "started" } },
  });
  const recalling = handleChatInputHistoryKey(
    host,
    { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 },
    () => olderPrompt.promise,
  );
  try {
    await handleSendChat(host);
    expect(findChatSendPayload(host)).toMatchObject({
      message: "@Alex please review",
      mentions: [recipient("profile-alex")],
    });
    expect(host.chatMessage).toBe("");
    expect(host.chatMentions).toEqual([]);
    expect(chatDraftForPersistence(host).chatMessage).toBe("");
  } finally {
    olderPrompt.resolve(false);
    await recalling;
  }
});

const commands = ["/new @Alex", "/status @Alex", "/btw @Alex review"];
it.each(commands)("rejects unsupported mentions in %s", async (message) => {
  const mentions = [recipient("profile-alex", message.indexOf("@Alex"))];
  const host = makeChatHost({
    chatMessage: message,
    chatMentions: mentions,
    requestHandlers: {},
  });
  await handleSendChat(host);
  expect(host.request).not.toHaveBeenCalled();
  expect(host.chatMessage).toBe(message);
  expect(host.chatMentions).toEqual(mentions);
  expect(host.chatError).toBeTruthy();
});
