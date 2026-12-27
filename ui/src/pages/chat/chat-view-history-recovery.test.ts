/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { chatHistoryRequests, setChatHistoryRetrying } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatView, renderChatInto, getComposerTextarea } from "./chat-view.test-helpers.ts";
import { useTranscriptDom } from "./components/chat-transcript.test-support.ts";
useTranscriptDom(resetChatViewState);

describe("chat history recovery status", () => {
  it("explains how to recover an empty chat while retaining the error detail", () => {
    const state = makeChatHost({ chatMessages: [] });
    chatHistoryRequests(state).historyLoad = {
      phase: "failed",
      message: "Temporary history failure",
      retryable: true,
      outcome: "timeout",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: true,
    };
    const container = renderChatView({ historyState: state, sessionKey: state.sessionKey });
    const stage = container.querySelector(".chat-history-error__stage");
    expect(stage?.textContent).toContain("Temporary history failure");
    expect(stage?.textContent).toContain("Try again to load its messages.");
    expect(stage?.querySelectorAll("button")).toHaveLength(1);
    expect(stage?.querySelector("button")?.textContent?.trim()).toBe("Retry");
  });

  it("identifies a failed catch-up without replacing cached content or the active reply", async () => {
    const messages = [{ role: "assistant", content: "Cached conversation" }];
    const state = makeChatHost({ chatMessages: messages, chatMessage: "Unsent draft" });
    chatHistoryRequests(state).historyLoad = {
      phase: "failed",
      message: "Temporary history failure",
      retryable: true,
      outcome: "timeout",
      sessionKey: state.sessionKey,
      requestAgentId: undefined,
      startup: false,
    };
    const container = renderChatView({
      historyState: state,
      sessionKey: state.sessionKey,
      messages,
      draft: state.chatMessage,
      stream: "Active reply in progress",
    });
    const error = container.querySelector(".chat-history-error--inline");
    expect(error?.textContent).toContain("Temporary history failure");
    expect(error?.textContent).toContain("Couldn’t load newer messages.");
    expect(error?.querySelectorAll("button")).toHaveLength(1);
    await waitForSolid(() => expect(container.textContent).toContain("Cached conversation"));
    expect(container.textContent).toContain("Active reply in progress");
    expect(getComposerTextarea(container).value).toBe("Unsent draft");
  });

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
