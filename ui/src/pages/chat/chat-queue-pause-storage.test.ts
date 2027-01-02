/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { t } from "../../i18n/index.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { makeChatHost, requireRecord } from "./chat-host.test-support.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeChatQueue } from "./chat-queue-controls.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

async function writeOffline(...messages: string[]) {
  const host = makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    connected: false,
    requestHandlers: {},
  });
  for (const message of messages) {
    host.chatMessage = message;
    await handleSendChat(host);
  }
  expect(host.chatQueue).toHaveLength(messages.length);
  onTestFinished(() => void setChatQueuePaused(host, false));
  return host;
}

function blockStorage(method: "getItem" | "setItem") {
  const spy = vi.spyOn(sessionStorage, method).mockImplementation(() => {
    throw new DOMException("blocked", "QuotaExceededError");
  });
  onTestFinished(() => spy.mockRestore());
  return spy;
}

it.each([
  { blocked: "setItem", running: true },
  { blocked: "setItem", running: false },
  { blocked: "getItem", running: false },
] as const)(
  "holds the message and says so when a Stop could not be saved ($blocked, running: $running)",
  async ({ blocked, running }) => {
    const host = await writeOffline("Written offline");
    host.chatRunId = running ? "running" : null;
    const storage = blockStorage(blocked);
    await handleAbortChat(host, { preserveDraft: true });
    storage.mockRestore();
    expect(host.chatError).toBe(t("chat.queue.pauseNotSaved"));

    const request = vi.fn(async (method: string, params: { sessionKey: string }) => {
      if (method === "chat.history") {
        const reply = idleChatHistory(params.sessionKey);
        const sessionInfo = { sessionId: "original", activeLeafEntryId: "anchor" };
        return { ...reply, sessionInfo: { ...reply.sessionInfo, ...sessionInfo } };
      }
      return method === "chat.send"
        ? { runId: requireRecord(params, "send").idempotencyKey, status: "ok" }
        : {};
    });
    Object.assign(host.client!, { request });
    const sends = () => request.mock.calls.filter(([method]) => method === "chat.send");
    host.connected = true;
    host.chatRunId = null;
    await resumeStoredChatOutboxes(host);
    expect(sends()).toEqual([]);
    expect(host.chatQueue).toHaveLength(1);
    await resumeChatQueue(host);
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
  },
);

it("keeps a rejected Stop visible when the pause could not be saved either", async () => {
  const host = await writeOffline("Written offline");
  Object.assign(host.client!, {
    request: vi.fn(async () => {
      throw new Error("The reply could not be stopped");
    }),
  });
  host.connected = true;
  host.chatRunId = "running";
  blockStorage("setItem");
  await handleAbortChat(host, { preserveDraft: true });
  expect(host.chatError).toContain("The reply could not be stopped");
});

it("saves all paused messages in one write", async () => {
  const host = await writeOffline("First", "Second", "Third");
  const write = vi.spyOn(sessionStorage, "setItem");
  expect(setChatQueuePaused(host, true)).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  write.mockRestore();
  expect(listStoredChatOutboxes(host).flatMap(({ queue }) => queue)).toMatchObject([
    { paused: true },
    { paused: true },
    { paused: true },
  ]);
});
