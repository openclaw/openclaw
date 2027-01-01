/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { classifyControlUiErrorOutcome } from "../../app/interaction-timing.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  getChatHistoryLoadState,
  setChatHistoryLoad,
  setChatHistoryRetrying,
} from "./chat-history-state.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import { expectRequestCounts, makeChatHost } from "./chat-host.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView, renderChatInto, getComposerTextarea } from "./chat-view.test-helpers.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";
useTranscriptDom(resetChatViewState);

function recoveryProps(state: ReturnType<typeof makeChatHost>) {
  return {
    historyState: state,
    sessionKey: state.sessionKey,
    messages: state.chatMessages,
    draft: state.chatMessage,
    connected: state.connected,
    loading: state.chatLoading,
    selectedSession: {
      key: state.sessionKey,
      kind: "direct" as const,
      updatedAt: 0,
      hasMessages: true,
    },
  };
}

describe("chat history recovery status", () => {
  it.each([false, true])(
    "does not resume a denied history read after a disconnect (cached: %s)",
    async (cached) => {
      const state = makeChatHost({
        currentSessionId: "established",
        chatMessages: cached ? [{ role: "assistant", content: "Saved message" }] : [],
        chatMessage: "Keep this edit",
        requestHandlers: {
          "chat.history": () => {
            throw gatewayRequestError("PERMISSION_DENIED", "Permission denied", {
              retryable: false,
            });
          },
        },
      });
      await loadChatHistory(state, { deferBranches: true });
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: false });
      const props = () => recoveryProps(state);
      state.connected = false;
      const container = renderChatView(props());
      expect(container.querySelector(".chat-history-error")).toBeNull();
      expect(container.querySelector(".agent-chat__empty")).toBeNull();
      if (cached) {
        await waitForSolid(() =>
          expect(container.querySelector(".chat-text")?.textContent).toContain("Saved message"),
        );
      }
      expect(getComposerTextarea(container).value).toBe("Keep this edit");
      state.connected = true;
      state.connectionEpoch += 1;
      await resumePendingChatHistoryLoad(state, true);
      expectRequestCounts(state.request, { "chat.history": 1, "chat.startup": 0 });
      renderChatInto(container, props());
      expect(container.querySelector(".chat-history-error button")?.textContent?.trim()).toBe(
        "Retry",
      );
    },
  );

  it.each([false, true])(
    "does not cover a reconnect with an earlier history failure (cached: %s)",
    async (cached) => {
      const messages = cached ? [{ role: "assistant", content: "Saved message" }] : [];
      const client = createTestGatewayClient(async () => ({}));
      const state = makeChatHost({
        client,
        connected: true,
        chatMessages: messages,
        chatMessage: "Keep this edit",
      });
      const failHistory = (message: string) =>
        setChatHistoryLoad(state, {
          phase: "failed",
          sessionKey: state.sessionKey,
          requestAgentId: undefined,
          startup: true,
          message,
          retryable: true,
          outcome: classifyControlUiErrorOutcome(new Error(message)),
        });
      failHistory("History timed out");
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
      const props = () => recoveryProps(state);
      const container = renderChatView(props());
      if (cached) {
        await waitForSolid(() =>
          expect(container.querySelector(".chat-text")?.textContent).toContain("Saved message"),
        );
      }
      const retry = () => container.querySelector(".chat-history-error button");
      expect(retry()?.textContent?.trim()).toBe("Retry");
      setChatHistoryRetrying(state, "history", true);
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
      renderChatInto(container, props());
      expect(container.querySelector(".chat-history-error")).toBeNull();
      expect(container.querySelector(".agent-chat__empty")).toBeNull();
      expect(getComposerTextarea(container).value).toBe("Keep this edit");
      if (cached) {
        expect(container.textContent).toContain("Saved message");
      }
      setChatHistoryRetrying(state, "history", false);
      renderChatInto(container, props());
      expect(retry()?.textContent?.trim()).toBe("Retry");
      state.connected = false;
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "pending-connection",
        sessionKey: state.sessionKey,
        startup: true,
      });
      expect(state.chatLoading).toBe(true);
      renderChatInto(container, props());
      expect(container.querySelector(".chat-history-error")).toBeNull();
      expect(container.querySelector(".agent-chat__empty")).toBeNull();
      if (cached) {
        expect(container.textContent).toContain("Saved message");
      }
      expect(getComposerTextarea(container).value).toBe("Keep this edit");
      state.connected = true;
      setChatHistoryRetrying(state, "subscription", true);
      renderChatInto(container, props());
      expect(container.querySelector(".chat-history-error")).toBeNull();
      expect(getComposerTextarea(container).value).toBe("Keep this edit");
      setChatHistoryRetrying(state, "subscription", false);
      renderChatInto(container, props());
      expect(retry()).toBeNull();
      failHistory("History still unavailable");
      state.chatLoading = false;
      renderChatInto(container, props());
      expect(retry()?.textContent?.trim()).toBe("Retry");
      Object.defineProperty(client, "recoveryScopeReady", { configurable: true, value: false });
      renderChatInto(container, props());
      expect(retry()).toBeNull();
      expect(getComposerTextarea(container).value).toBe("Keep this edit");
      Object.defineProperty(client, "recoveryScopeReady", { configurable: true, value: true });
      renderChatInto(container, props());
      expect(retry()?.textContent?.trim()).toBe("Retry");
    },
  );

  it("keeps the cached transcript and draft visible during a quiet automatic retry", () => {
    const messages = [{ role: "assistant", content: "Cached conversation" }];
    const state = makeChatHost({ chatMessages: messages, chatMessage: "Unsent draft" });
    setChatHistoryRetrying(state, "subscription", true);
    const props = {
      historyState: state,
      sessionKey: state.sessionKey,
      messages,
      draft: state.chatMessage,
    };
    const container = renderChatView(props);
    expect(container.querySelector(".chat-history-error--inline")).toBeNull();
    expect(container.textContent).not.toContain("Restoring");
    expect(container.querySelector(".chat-thread")).not.toBeNull();
    expect(getComposerTextarea(container).value).toBe("Unsent draft");
    setChatHistoryRetrying(state, "subscription", false);
    renderChatInto(container, props);
    expect(container.querySelector(".chat-history-error--inline")).toBeNull();
  });
});
