/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const anchor = { currentSessionId: "original", chatDisplayedLeafEntryId: "anchor" };

async function writeOffline(...messages: string[]) {
  const host = makeChatHost({ ...anchor, connected: false, requestHandlers: {} });
  for (const message of messages) {
    host.chatMessage = message;
    await handleSendChat(host);
  }
  expect(host.chatQueue).toHaveLength(messages.length);
  return host;
}

async function reloadPage() {
  vi.resetModules();
  const page = await import("./chat-host.test-support.ts");
  const { chatOutboxOwner } = await import("./chat-outbox-owner.ts");
  const actions = await import("./chat-send-actions.ts");
  const { shouldRenderQueuedSendInThread } = await import("./chat-progress.ts");
  const host = page.makeChatHost({
    ...anchor,
    requestHandlers: {
      "chat.history": ({ sessionKey }: { sessionKey: string }) => {
        const reply = idleChatHistory(sessionKey);
        const sessionInfo = { sessionId: "original", activeLeafEntryId: "anchor" };
        return { ...reply, sessionInfo: { ...reply.sessionInfo, ...sessionInfo } };
      },
      "chat.send": (params: unknown) => ({
        runId: requireRecord(params, "send").idempotencyKey,
        status: "ok",
      }),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const sends = () =>
    requestCalls(host.request, "chat.send").map(([, params]) => requireRecord(params, "send"));
  await actions.resumeStoredChatOutboxes(host);
  return { host, sends, ...actions, shouldRenderQueuedSendInThread };
}

it.each([
  { stopped: false, sent: ["Written offline"], waiting: [] },
  { stopped: true, sent: [], waiting: ["Written offline"] },
])(
  "keeps an offline Stop after a page reload (stopped: $stopped)",
  async ({ stopped, sent, waiting }) => {
    const before = await writeOffline("Written offline");
    if (stopped) {
      setChatQueuePaused(before, true);
    }
    const { host, sends, resumeChatQueue } = await reloadPage();
    expect(sends().map(({ message }) => message)).toEqual(sent);
    expect(host.chatQueue.map((item) => item.text)).toEqual(waiting);

    await resumeChatQueue(host);
    await vi.waitFor(() =>
      expect(sends().map(({ message }) => message)).toEqual(["Written offline"]),
    );
    await vi.waitFor(() => expect(host.chatQueue).toEqual([]));
  },
);

it("clears messages stopped offline after a page reload", async () => {
  setChatQueuePaused(await writeOffline("First", "Second"), true);
  const { host, sends, clearChatQueue, resumeChatQueue } = await reloadPage();
  expect(host.chatQueue).toHaveLength(2);
  clearChatQueue(host);
  expect(host.chatQueue).toEqual([]);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  await resumeChatQueue(host);
  expect(sends()).toEqual([]);
});

it("offers Resume for an unconfirmed message stopped offline, under its original ID", async () => {
  const unconfirmed: ChatQueueItem = {
    id: "unconfirmed",
    text: "Wait for Resume",
    createdAt: 1,
    queueMode: "followup",
    sendState: "waiting-reconnect",
    sendRunId: "run-unconfirmed",
    sessionId: "original",
    sendAttempts: 1,
    sendRequestStartedAtMs: 1,
  };
  const before = makeChatHost({
    ...anchor,
    connected: false,
    chatQueue: [unconfirmed],
    requestHandlers: {},
  });
  admitAndSubscribe(before);
  setChatQueuePaused(before, true);
  const { host, sends, resumeChatQueue, shouldRenderQueuedSendInThread } = await reloadPage();
  expect(sends()).toEqual([]);
  expect(host.chatQueue).toMatchObject([{ text: "Wait for Resume", paused: true }]);
  expect(shouldRenderQueuedSendInThread(host.chatQueue[0]!)).toBe(false);

  await resumeChatQueue(host);
  await vi.waitFor(() =>
    expect(sends()).toMatchObject([
      { message: "Wait for Resume", idempotencyKey: "run-unconfirmed" },
    ]),
  );
});

it("says when a Stop could not be saved and keeps holding the message", async () => {
  const host = await writeOffline("Written offline");
  onTestFinished(() => void setChatQueuePaused(host, false));
  host.chatRunId = "running";
  const write = vi.spyOn(Object.getPrototypeOf(sessionStorage), "setItem");
  const own = vi.spyOn(sessionStorage, "setItem");
  for (const spy of [write, own]) {
    spy.mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
  }
  try {
    await handleAbortChat(host, { preserveDraft: true });
  } finally {
    own.mockRestore();
    write.mockRestore();
  }
  expect(host.chatError).toBe(chatOfflineQueueStorageError());
  expect(host.chatQueue).toHaveLength(1);
});
