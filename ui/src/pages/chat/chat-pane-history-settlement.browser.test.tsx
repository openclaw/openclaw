import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { createDeferred } from "../../../../test/helpers/promise.js";
import "../../styles.css";
import "../../styles/chat.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
} from "./chat-application-context.test-support.ts";
import {
  CHAT_HISTORY_REQUEST_LIMIT,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
} from "./chat-history-request-params.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  connectPaneTestView,
  createTestChatPane,
  createRenderTestChatPane,
  type TestChatPane,
  nativeHistoryMessage,
} from "./chat-pane.test-support.ts";
import type { ChatSessionVirtualizerHost } from "./components/chat-transcript-virtualizer-host.ts";
import { render, renderChatThread } from "./test-helpers/chat-transcript-native.tsx";

it("fills an initially short transcript when its first geometry settles without an unrelated pane update", async () => {
  const messages = [1, 2, 3, 4].map((seq) => nativeHistoryMessage(seq));
  const olderPage = createDeferred<ChatHistoryResult>();
  const historyRequest = vi.fn(() => olderPage.promise);
  const { pane, state } = createTestChatPane({
    client: createGatewayBrowserClientFixture({
      request: (method) =>
        method === "chat.history"
          ? historyRequest()
          : Promise.resolve(method === "models.list" ? { models: [] } : {}),
    }),
  });
  pane.paneId = "history-initial-geometry";
  pane.presentationId = pane.paneId;
  pane.sessionKey = state.sessionKey;
  state.chatMessages = messages.slice(2);
  state.chatHistoryPagination = {
    hasMore: true,
    olderCursor: "older-settlement",
    nextOffset: 2,
    totalMessages: 4,
  };
  state.chatLoading = false;
  pane.style.cssText = "display: none; width: 800px; height: 600px";
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    openclaw-chat-runtime-test .chat-thread-viewport {
      height: 600px; width: 800px; flex: none;
    }
  `;
  onTestFinished(() => {
    pane.element.remove();
    style.remove();
  });
  connectPaneTestView(pane);
  document.body.append(pane.element);
  await pane.updateComplete;
  await vi.dynamicImportSettled();
  const root = expectDefined(pane.transcript.scrollElement, "mounted transcript scrollport");
  expect(pane.transcript.isPositionSettled).toBe(false);
  expect(historyRequest).not.toHaveBeenCalled();

  pane.style.display = "block";
  await expect.poll(() => pane.transcript.isPositionSettled).toBe(true);
  expect(root.scrollHeight).toBeLessThanOrEqual(root.clientHeight);
  await expect.poll(() => historyRequest.mock.calls.length).toBe(1);
  expect(state.chatMessages).toEqual(messages.slice(2));
  olderPage.resolve({ messages: messages.slice(0, 2), hasMore: false, totalMessages: 4 });
  await expect.poll(() => state.chatMessages).toEqual(messages);
  expect(historyRequest).toHaveBeenCalledTimes(1);
  expect(state.chatFollowLocked).toBe(false);
  expect(state.chatReadingHistory).toBe(false);
});

it("loads older history when upward input interrupts a pending restoration", async () => {
  const older = Array.from({ length: CHAT_HISTORY_REQUEST_LIMIT }, (_, index) =>
    nativeHistoryMessage(index + 1),
  );
  const historyRequest = vi.fn(async (_params: unknown, _options: unknown) => ({
    messages: older,
    hasMore: false,
    totalMessages: CHAT_HISTORY_REQUEST_LIMIT + 30,
  }));
  const context = createInitializationContext();
  context.config.subscribe = () => () => {};
  const pane = createRenderTestChatPane();
  pane.paneId = "history-restoration-input";
  pane.presentationId = pane.paneId;
  pane.sessionKey = "agent:main:history-restoration-input";
  pane.initialize(context);
  document.body.append(pane.element);
  await pane.updateComplete;
  // SAFETY: The test host forwards protected state; startup replaces initialize()'s state.
  const state = (pane as unknown as TestChatPane).state;
  state.sessionKey = pane.sessionKey;
  state.client = createGatewayBrowserClientFixture({
    request: (method, params, options) =>
      method === "chat.history" ? historyRequest(params, options) : Promise.resolve({}),
  });
  state.connected = true;
  state.chatMessages = Array.from({ length: 30 }, (_, index) =>
    nativeHistoryMessage(index + CHAT_HISTORY_REQUEST_LIMIT + 1),
  );
  state.chatHistoryPagination = {
    hasMore: true,
    olderCursor: "older-restoration",
    nextOffset: 30,
    totalMessages: CHAT_HISTORY_REQUEST_LIMIT + 30,
  };
  state.chatLoading = false;
  pane.render();
  const props = expectDefined(pane.chatProps, "rendered pane callbacks");
  const host = document.body.appendChild(document.createElement("div"));
  host.className = "history-restoration-fixture";
  host.style.cssText = "width: 800px; height: 600px";
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .history-restoration-fixture .chat-thread-viewport {
      height: 600px; width: 800px; flex: none;
    }
  `;
  onTestFinished(() => {
    render(null, host);
    host.remove();
    pane.element.remove();
    style.remove();
  });
  render(renderChatThread(props, props.transcript), host);
  await vi.dynamicImportSettled();
  await expect.poll(() => pane.transcript.isPositionSettled).toBe(true);
  const root = expectDefined(pane.transcript.scrollElement, "mounted transcript scrollport");
  expect(root.scrollHeight).toBeGreaterThan(root.clientHeight);
  expect(historyRequest).not.toHaveBeenCalled();

  pane.transcript.scrollToOffset(0);
  expect(pane.transcript.isPositionSettled).toBe(false);
  root.scrollTop = 0;
  root.dispatchEvent(new Event("scroll"));
  root.dispatchEvent(new WheelEvent("wheel", { deltaY: -2000, bubbles: true }));
  expect(pane.transcript.isPositionSettled).toBe(true);
  expect(pane.transcript.isProgrammaticScroll).toBe(false);
  await expect.poll(() => historyRequest.mock.calls.length).toBe(1);
  expect(historyRequest).toHaveBeenCalledExactlyOnceWith(
    {
      sessionKey: state.sessionKey,
      limit: CHAT_HISTORY_REQUEST_LIMIT,
      maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
      toolResultMaxChars: 2_000,
      cursor: "older-restoration",
    },
    { signal: expect.any(AbortSignal) },
  );
  await expect.poll(() => state.chatMessages.length).toBe(CHAT_HISTORY_REQUEST_LIMIT + 30);
  expect(state.chatFollowLocked).toBe(true);
  expect(state.chatReadingHistory).toBe(true);
  pane.render();
  const nextProps = expectDefined(pane.chatProps, "updated pane callbacks");
  render(renderChatThread(nextProps, nextProps.transcript), host);
  pane.transcript.scrollToOffset(0);
  await expect.element(page.getByText("message 1", { exact: true })).toBeVisible();

  const geometry = () =>
    pane.transcript.renderSession(state.sessionKey, (session) => {
      const owner = session as unknown as ChatSessionVirtualizerHost;
      const rows = Array.from(root.querySelectorAll<HTMLElement>(".chat-virtual-row"))
        .filter((row) => row.dataset.preparedRow !== "true")
        .map((row) => ({
          index: Number(row.dataset.index),
          measured: Number(row.dataset.rowSize),
          actual: row.getBoundingClientRect().height,
        }));
      return {
        scrolling: owner.virtualizer.isScrolling,
        pending: owner.offsetState.pendingScrollOffset !== null,
        rowShift: owner.layout.rowShift,
        margin: owner.renderer.columnElement?.style.marginTop ?? "",
        nativeOffset: root.scrollTop,
        modelOffset: owner.virtualizer.scrollOffset,
        rows,
      };
    });
  await expect
    .poll(() => {
      const current = geometry();
      return (
        !current.scrolling &&
        !current.pending &&
        current.rowShift === 0 &&
        current.margin === "" &&
        current.rows.length > 0 &&
        current.rows.every((row) => row.actual > 0 && Math.abs(row.measured - row.actual) < 0.5)
      );
    })
    .toBe(true);
  const settled = vi.fn();
  pane.transcript.scrollToOffset(300, settled);
  await expect.poll(() => settled.mock.calls.length).toBe(1);
  expect(root.scrollTop).toBe(300);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  if (root.scrollTop !== 300) {
    console.info("M3_RESTORE_FAILURE", JSON.stringify(geometry()));
  }
  expect(root.scrollTop).toBe(300);
});
