/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { findRequestPayload, makeChatHost } from "./chat-host.test-support.ts";
import { row } from "./chat-outbox-recovery.test-support.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { CHAT_SEND_NEAR_BOTTOM_PX } from "./components/chat-transcript-scroll-events.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a run known only from its session row after steering into it", async () => {
  const host = makeChatHost({
    requestHandlers: {
      "chat.send": { status: "started", runId: "steer-input" },
    },
    chatMessage: "also report the time",
  });
  host.sessionsResult = {
    ...sessionsResult(
      [row(host.sessionKey, { hasActiveRun: true, status: "running", updatedAt: 10 })],
      0,
    ),
    path: "",
  };

  await handleSendChat(host, undefined, { followUpMode: "steer" });

  expect(findRequestPayload(host.request, "chat.send", "steer payload")).toMatchObject({
    queueMode: "steer",
  });
  expect(host.chatRunId).toBeNull();
});

it.each([
  { label: "within 120 px during active reply", active: true, distance: 60, shouldResume: true },
  {
    label: "at exact 120 px boundary during active reply",
    active: true,
    distance: CHAT_SEND_NEAR_BOTTOM_PX,
    shouldResume: true,
  },
  {
    label: "beyond 120 px during active reply",
    active: true,
    distance: 200,
    shouldResume: false,
  },
  { label: "beyond 120 px while idle", active: false, distance: 200, shouldResume: true },
] as const)(
  "applies the shared 120 px near-end threshold on submit and delivery ($label)",
  async ({ active, distance, shouldResume }) => {
    const container = document.createElement("div");
    Object.defineProperties(container, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 400 },
    });
    const initialScrollTop = 2000 - 400 - distance;
    container.scrollTop = initialScrollTop;
    const scrollToEnd = vi.fn(() => {
      container.scrollTop = 1600;
      return true;
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const host = makeChatHost({
      requestHandlers: {
        "chat.send": { status: "started", runId: active ? "steer-run" : "new-run" },
      },
      chatMessage: "follow-up prompt",
      chatRunId: active ? "active-run" : null,
      chatHasAutoScrolled: true,
      chatFollowLocked: true,
      chatScrollElement: () => container,
      chatScrollToEnd: scrollToEnd,
    });

    await handleSendChat(host, undefined, active ? { followUpMode: "steer" } : undefined);
    await Promise.resolve();

    if (shouldResume) {
      expect(scrollToEnd).toHaveBeenCalledWith(expect.objectContaining({ source: "manual" }));
      expect(host.chatFollowLocked).toBe(false);
      expect(container.scrollTop).toBe(1600);
    } else {
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(host.chatFollowLocked).toBe(true);
      expect(container.scrollTop).toBe(initialScrollTop);
    }
  },
);

it.each([
  { label: "scrolled up 600 px", distance: 600, shouldResume: false },
  { label: "within 120 px near end", distance: 60, shouldResume: true },
] as const)(
  "applies reader preservation to explicit /steer commands ($label)",
  async ({ distance, shouldResume }) => {
    const container = document.createElement("div");
    Object.defineProperties(container, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 400 },
    });
    const initialScrollTop = 2000 - 400 - distance;
    container.scrollTop = initialScrollTop;
    const scrollToEnd = vi.fn(() => {
      container.scrollTop = 1600;
      return true;
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const host = makeChatHost({
      requestHandlers: {
        "chat.send": { status: "started", runId: "steer-cmd-run" },
      },
      chatMessage: "/steer focus on tests",
      chatRunId: "active-run",
      chatHasAutoScrolled: true,
      chatFollowLocked: true,
      chatScrollElement: () => container,
      chatScrollToEnd: scrollToEnd,
    });

    await handleSendChat(host);
    await Promise.resolve();

    if (shouldResume) {
      expect(scrollToEnd).toHaveBeenCalledWith(expect.objectContaining({ source: "manual" }));
      expect(host.chatFollowLocked).toBe(false);
      expect(container.scrollTop).toBe(1600);
    } else {
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(host.chatFollowLocked).toBe(true);
      expect(container.scrollTop).toBe(initialScrollTop);
    }
  },
);
