import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFrameClock } from "../../test-helpers/animation-frame-clock.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { CHAT_TRANSCRIPT_END_THRESHOLD_PX } from "./components/chat-transcript-scroll-events.ts";
import type { RenderLifecycle } from "./render-lifecycle.ts";
import {
  cancelChatScroll,
  canAutoFollowChat,
  type ChatScrollHost,
  type ChatScrollToEndOptions,
  getChatSessionScrollPosition,
  handleChatScroll,
  handleChatScrollTakeover,
  lockChatScroll,
  resetChatScroll,
  saveChatSessionScrollPosition,
  scheduleChatScroll,
  scheduleCommittedChatScroll,
} from "./scroll.ts";

function createScrollHost(
  { scrollHeight = 2000, scrollTop = 1500, clientHeight = 500 } = {},
  deferred = false,
) {
  const container = document.createElement("div");
  Object.defineProperties(container, {
    scrollHeight: { configurable: true, writable: true, value: scrollHeight },
    clientHeight: { configurable: true, writable: true, value: clientHeight },
  });
  container.scrollTop = scrollTop;

  let commit = () => {};
  let cancel = () => {};
  const cancelCommit = vi.fn();
  const renderLifecycle: Pick<RenderLifecycle, "afterCommit"> = {
    afterCommit: vi.fn((effect, onCancel) => {
      cancel = () => onCancel?.();
      commit = () => {
        cancel =
          effect(() => {
            cancel = () => {};
          }) ?? (() => {});
      };
      if (!deferred) {
        commit();
      }
      return cancelCommit;
    }),
  };
  const host = {
    renderLifecycle,
    chatScrollElement: vi.fn<() => HTMLElement | null>().mockReturnValue(container),
    chatLastEndDistance: 0,
    chatLastScrollHeight: 0,
    chatHasAutoScrolled: false,
    chatFollowLocked: false,
    chatReadingHistory: false,
    chatNewMessagesBelow: false,
    chatIsProgrammaticScroll: () => false,
    chatScrollToEnd: vi.fn<(options: ChatScrollToEndOptions) => boolean>(() => {
      container.scrollTop = container.scrollHeight;
      return true;
    }),
  };

  return { host, container, commit: () => commit(), cancel: () => cancel(), cancelCommit };
}

function scroll(host: ChatScrollHost, scrollTop: number, clientHeight = 400) {
  handleChatScroll(
    host,
    Object.defineProperty(new Event("scroll"), "currentTarget", {
      value: { scrollHeight: 2000, scrollTop, clientHeight },
    }),
  );
}

function installAnimationFrameQueue() {
  const clock = createFrameClock();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(clock.request);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    clock.cancel(id);
  });
  return {
    pending: clock.frames,
    runNext(timestamp = 0) {
      const entry = clock.frames.entries().next().value;
      if (!entry) {
        throw new Error("expected a queued animation frame");
      }
      const [id, callback] = entry;
      clock.frames.delete(id);
      callback(timestamp);
    },
  };
}

function immediateFrames() {
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });
}

useMockCleanup({ realTimers: true, unstubGlobals: true });

describe("handleChatScroll", () => {
  it.each([0, 24, 1500])("records reader takeover before native movement (range: %i)", (range) => {
    const { host, container } = createScrollHost({ scrollHeight: 500 + range, scrollTop: range });
    handleChatScrollTakeover(host);
    expect(canAutoFollowChat(host)).toBe(true);
    handleChatScrollTakeover(host, false);
    expect(canAutoFollowChat(host)).toBe(range === 0);
    expect(container.scrollTop).toBe(range);
    handleChatScrollTakeover(host, true);
    expect(canAutoFollowChat(host)).toBe(true);
  });

  it("shows the scroll-to-bottom affordance only beyond the shared end boundary", () => {
    const { host } = createScrollHost();
    scroll(host, 1600 - CHAT_TRANSCRIPT_END_THRESHOLD_PX + 0.5);
    expect(host.chatNewMessagesBelow).toBe(false);
    scroll(host, 1600 - CHAT_TRANSCRIPT_END_THRESHOLD_PX - 0.5);
    expect(host.chatNewMessagesBelow).toBe(true);
  });

  it("keeps reader control when a shrinking dock leaves the reader near the end", () => {
    const { host, container } = createScrollHost({ scrollTop: 1600, clientHeight: 400 });
    scroll(host, 1568);
    expect(host.chatFollowLocked).toBe(true);
    scroll(host, 1368, 600);
    expect(host).toMatchObject({ chatFollowLocked: true });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    container.scrollTop = 1368;
    handleChatScrollTakeover(host);
    expect(host).toMatchObject({ chatReadingHistory: true, chatFollowLocked: true });
    container.scrollTop = 1400;
    handleChatScrollTakeover(host, true);
    expect(host).toMatchObject({
      chatReadingHistory: false,
      chatNewMessagesBelow: false,
      chatFollowLocked: false,
    });
  });
});

describe("scheduleChatScroll", () => {
  beforeEach(immediateFrames);

  it.each([false, true])("guards DOM access until commit (cancelled: %s)", (cancelled) => {
    const { host, container, commit, cancelCommit } = createScrollHost(
      { scrollTop: 1600, clientHeight: 400 },
      true,
    );
    scheduleChatScroll(host);
    expect(host.chatScrollElement).not.toHaveBeenCalled();
    expect(container.scrollTop).toBe(1600);
    if (cancelled) {
      cancelChatScroll(host);
    }
    commit();
    if (cancelled) {
      expect(cancelCommit).toHaveBeenCalledOnce();
      expect(host.chatScrollElement).not.toHaveBeenCalled();
    } else {
      expect(container.scrollTop).toBe(container.scrollHeight);
    }
  });

  it.each(["before commit", "after commit"])(
    "releases a cancelled render's manual jump %s",
    (phase) => {
      const frames = installAnimationFrameQueue();
      const { host, commit, cancel } = createScrollHost({}, true);
      scheduleChatScroll(host, true, false, { source: "manual" });
      if (phase === "after commit") {
        commit();
      }
      cancel();
      expect(frames.pending.size).toBe(0);
      scheduleCommittedChatScroll(host);
      expect(frames.pending.size).toBe(1);
      frames.runNext();
      expect(host.chatScrollToEnd).toHaveBeenCalledExactlyOnceWith({
        behavior: "auto",
        source: "auto",
      });
    },
  );

  it("keeps only the newest equivalent session-key scroll position", () => {
    const latest = { scrollTop: 200, anchorToEnd: false };
    saveChatSessionScrollPosition("alias-pane", "main", { scrollTop: 100, anchorToEnd: false });
    saveChatSessionScrollPosition("alias-pane", "agent:main:main", latest);
    expect(getChatSessionScrollPosition("alias-pane", "main")).toEqual(latest);
  });

  it("remembers each pane's own place after nine other sessions", () => {
    const place = (scrollTop: number) => ({ scrollTop, anchorToEnd: false });
    saveChatSessionScrollPosition("cache-main", "agent:main:first", place(420));
    saveChatSessionScrollPosition("cache-detail", "agent:main:first", place(840));
    for (let index = 0; index < 9; index++) {
      saveChatSessionScrollPosition("cache-main", `agent:main:other-${index}`, place(200));
    }
    expect(getChatSessionScrollPosition("cache-main", "agent:main:first")).toEqual(place(420));
    expect(getChatSessionScrollPosition("cache-detail", "agent:main:first")).toEqual(place(840));
  });

  it("preserves a locked viewport across the same resize", () => {
    const { host, container } = createScrollHost({ scrollTop: 1100, clientHeight: 900 });
    host.chatHasAutoScrolled = true;
    host.chatFollowLocked = true;
    host.chatLastScrollHeight = 2000;
    Object.defineProperty(container, "clientHeight", { value: 400 });
    scheduleChatScroll(host, false, false, { source: "resize" });
    expect(container.scrollTop).toBe(1100);
    expect(host).toMatchObject({ chatFollowLocked: true, chatNewMessagesBelow: false });
  });

  it("shows Scroll to latest when a 1 px measured resize pushes paused overflow past 8 px", () => {
    const { host, container } = createScrollHost({
      scrollTop: 0,
      clientHeight: 400,
      scrollHeight: 408,
    });
    host.chatHasAutoScrolled = true;
    host.chatFollowLocked = true;
    host.chatLastScrollHeight = 408;
    scheduleCommittedChatScroll(host, false, false, { source: "resize" });
    expect(host.chatNewMessagesBelow).toBe(false);

    Object.defineProperty(container, "scrollHeight", { value: 409, configurable: true });
    scheduleCommittedChatScroll(host, false, false, { source: "resize" });
    expect(host).toMatchObject({ chatFollowLocked: true, chatNewMessagesBelow: true });
  });

  it("shows Scroll to latest when a viewport-only shrink pushes paused overflow from 8 px to 9 px", () => {
    const { host, container } = createScrollHost({
      scrollTop: 0,
      clientHeight: 400,
      scrollHeight: 408,
    });
    host.chatHasAutoScrolled = true;
    host.chatFollowLocked = true;
    host.chatLastScrollHeight = 408;
    scheduleCommittedChatScroll(host, false, false, { source: "resize" });
    expect(host.chatNewMessagesBelow).toBe(false);

    Object.defineProperty(container, "clientHeight", { value: 399, configurable: true });
    scheduleCommittedChatScroll(host, false, false, { source: "resize" });
    expect(host).toMatchObject({ chatFollowLocked: true, chatNewMessagesBelow: true });
  });

  it("does not re-stick streaming after a user scrolls slightly up near the bottom", () => {
    const { host, container } = createScrollHost({ scrollTop: 1589, clientHeight: 400 });
    host.chatHasAutoScrolled = true;
    scroll(host, 1589);
    expect(host).toMatchObject({ chatFollowLocked: true });
    Object.defineProperty(container, "scrollHeight", { value: 2050 });
    scheduleChatScroll(host);
    expect(container.scrollTop).toBe(1589);
    expect(host.chatNewMessagesBelow).toBe(true);
    container.scrollTop = 1600;
    scroll(host, 1600);
    expect(host).toMatchObject({
      chatFollowLocked: false,
      chatNewMessagesBelow: false,
    });
  });

  it.each([1600, 1200])("settles a manual return only at the end (starting at %s)", (scrollTop) => {
    const { host, container } = createScrollHost({ scrollTop, clientHeight: 400 });
    Object.assign(host, {
      chatHasAutoScrolled: true,
      chatFollowLocked: true,
      chatReadingHistory: true,
      chatLastEndDistance: 1600 - scrollTop,
    });
    host.chatScrollToEnd.mockImplementation(() => true);
    if (scrollTop < 1600) {
      host.chatIsProgrammaticScroll = () => container.scrollTop < 1592;
    }
    scheduleChatScroll(host, true, true, { source: "manual" });
    expect(host).toMatchObject({ chatFollowLocked: false, chatReadingHistory: scrollTop < 1600 });
    if (scrollTop < 1600) {
      container.scrollTop = 1400;
      scroll(host, 1400);
      expect(host.chatReadingHistory).toBe(true);
      container.scrollTop = 1600;
      scroll(host, 1600);
      expect(host.chatReadingHistory).toBe(false);
    }
  });
});

it("resets state for new chat session", () => {
  const { host } = createScrollHost();
  host.chatHasAutoScrolled = true;
  host.chatFollowLocked = true;
  host.chatLastEndDistance = 300;
  resetChatScroll(host);
  expect(host).toMatchObject({
    chatHasAutoScrolled: false,
    chatFollowLocked: false,
    chatLastEndDistance: 0,
  });
});

describe("programmatic scroll ownership", () => {
  beforeEach(immediateFrames);

  it("leaves restoration policy unchanged when automatic follow is declined", () => {
    const { host, container } = createScrollHost({ scrollTop: 420 });
    host.chatScrollToEnd = vi.fn(() => false);
    host.chatIsProgrammaticScroll = () => true;
    host.chatNewMessagesBelow = true;
    scheduleChatScroll(host, true);
    expect(host.chatScrollToEnd).toHaveBeenCalledWith({ behavior: "auto", source: "auto" });
    expect(container.scrollTop).toBe(420);
    expect(host).toMatchObject({ chatHasAutoScrolled: false, chatNewMessagesBelow: true });
  });

  it("keeps the affordance hidden while the owner reports an active command", () => {
    const frames = installAnimationFrameQueue();
    const { host } = createScrollHost({ scrollTop: 500 });
    host.chatScrollToEnd = vi.fn(() => true);
    host.chatIsProgrammaticScroll = () => true;
    host.chatNewMessagesBelow = true;
    host.chatLastEndDistance = 1000;
    expect(canAutoFollowChat(host)).toBe(true);
    scheduleChatScroll(host, true, true, { source: "manual" });
    expect(canAutoFollowChat(host)).toBe(false);
    frames.runNext();
    expect(canAutoFollowChat(host)).toBe(false);
    expect(host.chatScrollToEnd).not.toHaveBeenCalled();
    scheduleCommittedChatScroll(host, false, false, { source: "resize" });
    frames.runNext();
    expect(canAutoFollowChat(host)).toBe(true);
    expect(host.chatScrollToEnd).toHaveBeenCalledWith({ behavior: "smooth", source: "manual" });
    expect(frames.pending.size).toBe(0);
    scroll(host, 900);
    expect(host).toMatchObject({ chatLastEndDistance: 700, chatNewMessagesBelow: false });
  });

  it("uses auto under reduced motion without adding a page scroll guard", () => {
    const frames = installAnimationFrameQueue();
    const { host } = createScrollHost({ scrollTop: 500 });
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    host.chatHasAutoScrolled = true;
    scheduleChatScroll(host, true, true, { source: "manual" });
    frames.runNext();
    expect(host.chatScrollToEnd).toHaveBeenCalledWith({ behavior: "auto", source: "manual" });
    expect(frames.pending.size).toBe(0);
  });

  it("user takeover retires queued follow after a downward delta", () => {
    const frames = installAnimationFrameQueue();
    const { host, container } = createScrollHost({ scrollTop: 600 });
    host.chatLastEndDistance = 1000;
    scheduleChatScroll(host, true, true, { source: "manual" });
    frames.runNext();
    expect(canAutoFollowChat(host)).toBe(false);
    handleChatScrollTakeover(host);
    expect(frames.pending.size).toBe(0);
    expect(host.chatScrollToEnd).not.toHaveBeenCalled();
    expect(container.scrollTop).toBe(600);
    expect(host).toMatchObject({
      chatHasAutoScrolled: true,
      chatFollowLocked: true,
      chatNewMessagesBelow: true,
    });
  });
});

it("retires pending follow at the physical end until the reader returns", () => {
  const { host } = createScrollHost();
  const frames = installAnimationFrameQueue();
  scheduleChatScroll(host, true);
  expect(frames.pending.size).toBe(1);
  lockChatScroll(host);
  expect(frames.pending.size).toBe(0);
  expect(host).toMatchObject({
    chatFollowLocked: true,
    chatHasAutoScrolled: true,
    chatReadingHistory: false,
    chatNewMessagesBelow: false,
  });
  handleChatScrollTakeover(host, true);
  expect(host).toMatchObject({ chatFollowLocked: false });
});
