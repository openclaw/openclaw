/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each([
  { stopped: false, sent: ["Written offline"], waiting: [] },
  { stopped: true, sent: [], waiting: ["Written offline"] },
])(
  "keeps an offline Stop after a page reload (stopped: $stopped)",
  async ({ stopped, sent, waiting }) => {
    const anchor = { currentSessionId: "original", chatDisplayedLeafEntryId: "anchor" };
    const before = makeChatHost({ ...anchor, connected: false, requestHandlers: {} });
    before.chatMessage = "Written offline";
    await handleSendChat(before);
    expect(before.chatQueue).toHaveLength(1);
    if (stopped) {
      setChatQueuePaused(before, true);
    }

    vi.resetModules();
    const page = await import("./chat-host.test-support.ts");
    const { chatOutboxOwner } = await import("./chat-outbox-owner.ts");
    const { resumeChatQueue, resumeStoredChatOutboxes } = await import("./chat-send-actions.ts");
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
    const sentTexts = () =>
      requestCalls(host.request, "chat.send").map(
        ([, params]) => requireRecord(params, "send").message,
      );
    await resumeStoredChatOutboxes(host);
    expect(sentTexts()).toEqual(sent);
    expect(host.chatQueue.map((item) => item.text)).toEqual(waiting);

    await resumeChatQueue(host);
    await vi.waitFor(() => expect(sentTexts()).toEqual(["Written offline"]));
    await vi.waitFor(() => expect(host.chatQueue).toEqual([]));
  },
);
