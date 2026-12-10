/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { PRESENTATION_CHANGED_EVENT } from "../../lib/presentation.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { setChatHistoryLoad, setChatHistoryRetrying } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { admitChatHistoryPages } from "./chat-pane-history-packets.runtime.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import {
  renderChatView,
  renderChatInto,
  getComposerTextarea,
  requireElement,
  stubSettledAnimationFrames,
} from "./chat-view.test-helpers.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
beforeEach(installTranscriptDomMocks);
afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

describe("chat history recovery status", () => {
  it.each([
    [true, "none"],
    [false, "none"],
    [true, "composer"],
    [false, "composer"],
    [true, "session"],
    [true, "presentation"],
    [true, "superseded"],
  ])(
    "hands cold retry focus to the committed transcript (empty: %s, interruption: %s)",
    async (empty, interruption) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const frame = stubSettledAnimationFrames();
      const refresh = createDeferred();
      const successor = createDeferred();
      let refreshCount = 0;
      let visible = true;
      const presentationOwner = new EventTarget();
      const presented = { owner: presentationOwner, isPresented: () => visible };
      try {
        const state = makeChatHost({ sessionKey: "agent:main:retry-focus" });
        const target = { sessionKey: state.sessionKey, requestAgentId: undefined, startup: true };
        setChatHistoryLoad(state, {
          ...target,
          phase: "failed",
          message: "History unavailable",
          retryable: true,
        });
        const props = {
          historyState: state,
          sessionKey: state.sessionKey,
          messages: [],
          presented,
          onRefresh: () => (++refreshCount === 1 ? refresh.promise : successor.promise),
        };
        const container = renderChatView(props);
        const retry = expectDefined(
          container.querySelector<HTMLButtonElement>(".chat-history-error__retry"),
          "history retry",
        );
        retry.focus();
        retry.click();
        setChatHistoryLoad(state, { ...target, phase: "pending-presentation" });
        renderChatInto(container, { ...props, loading: true });
        frame();
        const interim = requireElement(
          container,
          ".chat-main__conversation-frame",
          "conversation frame",
        );
        expect(document.activeElement).toBe(interim);
        expect(container.querySelector('[role="log"]')).toBeNull();

        setChatHistoryLoad(state, { phase: "idle" });
        const resolvedProps = {
          ...props,
          messages: empty ? [] : [{ role: "assistant", content: "Recovered history" }],
        };
        renderChatInto(container, resolvedProps);
        refresh.resolve();
        await Promise.resolve();
        frame();
        expect(container.querySelector('[role="log"]')).toBeNull();
        expect(document.activeElement).toBe(interim);
        const composer = getComposerTextarea(container);
        if (interruption === "composer") {
          composer.focus();
        }
        if (interruption === "session") {
          renderChatInto(container, { ...resolvedProps, sessionKey: "agent:main:successor" });
        }
        if (interruption === "presentation") {
          visible = false;
          presentationOwner.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
          flush();
          visible = true;
          presentationOwner.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
          flush();
          frame();
        }
        if (interruption === "superseded") {
          setChatHistoryLoad(state, {
            ...target,
            phase: "failed",
            message: "Retry again",
            retryable: true,
          });
          renderChatInto(container, props);
          const retryAgain = expectDefined(
            container.querySelector<HTMLButtonElement>(".chat-history-error__retry"),
            "replacement history retry",
          );
          retryAgain.focus();
          retryAgain.click();
          setChatHistoryLoad(state, { ...target, phase: "pending-presentation" });
          renderChatInto(container, { ...props, loading: true });
          frame();
        }
        await vi.advanceTimersByTimeAsync(0);
        flush();
        const conversation = requireElement(container, '[role="log"]', "committed transcript");
        if (
          interruption === "session" ||
          interruption === "presentation" ||
          interruption === "superseded"
        ) {
          expect(document.activeElement).not.toBe(conversation);
        } else {
          expect(document.activeElement).toBe(
            interruption === "composer" ? composer : conversation,
          );
        }
        if (interruption === "superseded") {
          setChatHistoryLoad(state, { phase: "idle" });
          renderChatInto(container, resolvedProps);
          successor.resolve();
          await Promise.resolve();
          frame();
          expect(document.activeElement).toBe(conversation);
        }
      } finally {
        refresh.resolve();
        successor.resolve();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("replaces the committed transcript with an admitted single-source around packet", async () => {
    const row = (id: string, seq: number, role: string) => ({
      role,
      content: id === "target" ? "Short reader target" : `${id} answer`,
      __openclaw: { id, seq },
    });
    const messages = [
      row("previous", 1, "assistant"),
      row("target", 2, "user"),
      row("newer", 3, "assistant"),
    ];
    const state = makeChatHost({ chatMessages: messages });
    const transcript = createChatTranscript(() => "around-replacement");
    const props = { transcript, sessionKey: state.sessionKey, messages: state.chatMessages };
    const container = renderChatView(props);
    await vi.waitFor(() => expect(container.textContent).toContain("previous answer"));
    const target = row("target", 2, "user");
    admitChatHistoryPages(
      state,
      [{ messages: [target], olderCursor: "before-target", newerCursor: "after-target" }],
      "around",
    );
    expect(state.chatMessages).toEqual([target]);
    renderChatInto(container, { ...props, messages: state.chatMessages });
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll<HTMLElement>(".chat-bubble[data-message-id]")].map(
          (bubble) => bubble.dataset.messageId,
        ),
      ).toEqual(["msg:id:target:0"]),
    );
    expect(container.textContent).not.toContain("previous answer");
    expect(container.textContent).not.toContain("newer answer");
    transcript.dispose();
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

describe("chat history pagination", () => {
  it("loads older history from upward wheel and keyboard intent across transcript updates", () => {
    const onHistoryIntent = vi.fn();
    const transcript = createChatTranscript(() => "history-intent-transcript", { onHistoryIntent });
    const props = {
      transcript,
      messages: [{ role: "assistant", content: "Current history" }],
      historyPagination: {
        hasMore: true,
        loading: false,
        onShowEarlier: vi.fn(),
      },
      onHistoryIntent,
    };
    const container = renderChatView(props);
    const thread = requireElement(container, ".chat-thread", "chat thread");
    const boundary = requireElement(container, ".chat-history-boundary", "history boundary");

    expect(boundary.querySelector("button.chat-history-boundary__action")?.tagName).toBe("BUTTON");
    thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    thread.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    expect(onHistoryIntent).toHaveBeenCalledTimes(2);

    renderChatInto(container, {
      ...props,
      messages: [...props.messages, { role: "assistant", content: "Updated history" }],
    });
    expect(container.querySelector(".chat-history-boundary")).toBe(boundary);
    expect(thread.contains(boundary)).toBe(true);
    thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    expect(onHistoryIntent).toHaveBeenCalledTimes(3);

    renderChatInto(container, { messages: props.messages, onHistoryIntent });
    expect(container.querySelector(".chat-history-boundary")).toBeNull();
    expect(thread.contains(boundary)).toBe(false);
  });
});
