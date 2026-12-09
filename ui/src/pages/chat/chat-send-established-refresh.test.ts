// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { chatHistoryRequests, setChatHistoryLoad } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();
it("dispatches exactly once without settling an established background history read", async () => {
  const send = vi.fn(() => ({ status: "started", runId: "sent" }));
  const host = makeChatHost({
    currentSessionId: "physical",
    requestHandlers: { "chat.send": send },
  });
  const identity = {
    sessionKey: host.sessionKey,
    requestAgentId: undefined,
    client: host.client!,
    sessions: host.sessions,
    connectionEpoch: host.connectionEpoch,
  };
  setChatHistoryLoad(host, {
    ...identity,
    phase: "committed",
    sessionId: "physical",
    sessionInfo: { key: host.sessionKey, sessionId: "physical", kind: "direct" },
  });
  const held = Promise.withResolvers<undefined>();
  setChatHistoryLoad(host, {
    ...identity,
    phase: "in-flight",
    startup: false,
    key: "tail",
    promise: held.promise,
    request: held.promise,
  });
  host.chatLoading = true;
  host.chatMessage = "Do not wait for transcript refresh";
  try {
    const sending = handleSendChat(host);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(chatHistoryRequests(host).historyLoad.phase).toBe("in-flight");
    await sending;
  } finally {
    held.resolve(undefined);
  }
});
