/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { findRequestPayload, makeChatHost } from "./chat-host.test-support.ts";
import { row } from "./chat-outbox-recovery.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["steer", "followup", "collect", "Goal"] as const)(
  "keeps a reply known only from its session row after a %s message",
  async (kind) => {
    let readWaiting = (): unknown => undefined;
    let waiting: unknown;
    const host = makeChatHost({
      requestHandlers: {
        "chat.send": () => {
          waiting = readWaiting();
          return { status: "started", runId: "steer-input" };
        },
      },
      chatMessage: "also report the time",
    });
    readWaiting = () => host.chatQueue.map((item) => item.waitingForInjection);
    host.sessionsResult = {
      ...sessionsResult(
        [
          row(host.sessionKey, {
            hasActiveRun: true,
            activeRunIds: ["observed-reply"],
            status: "running",
            updatedAt: 10,
          }),
        ],
        0,
      ),
      path: "",
    };

    const intent = { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } as const;
    await handleSendChat(
      host,
      undefined,
      kind === "Goal" ? { intent, followUpMode: "queue" } : { followUpMode: kind },
    );

    expect(findRequestPayload(host.request, "chat.send", "steer payload")).toMatchObject(
      kind === "Goal" ? { intent } : { queueMode: kind },
    );
    expect(waiting).toEqual([true]);
    expect(host.chatRunId).toBeNull();
    handleChatGatewayEvent(host, {
      sessionKey: host.sessionKey,
      runId: "observed-reply",
      state: "delta",
      message: { role: "assistant", content: "Original reply is still streaming." },
    });
    expect(host.chatStream).toBe("Original reply is still streaming.");
  },
);
