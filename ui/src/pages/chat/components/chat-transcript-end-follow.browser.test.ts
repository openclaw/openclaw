import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/chat.ts";
import {
  MARKDOWN_CODE_BLOCK_EXPANDED_EVENT,
  revealMarkdownCodeBlockMatches,
} from "../../../components/markdown-code-blocks.ts";
import {
  canAutoFollowChat,
  type ChatScrollHost,
  handleChatScrollTakeover,
  saveChatSessionScrollPosition,
} from "../scroll.ts";
import { TranscriptTestHost, renderReadyRows } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

class EndFollowFixture extends TranscriptTestHost {
  followEnabled = true;
  scrollPolicy?: ChatScrollHost;
  override readonly transcript = createChatTranscript(() => "end-follow-browser", {
    canFollowEnd: () =>
      this.followEnabled && (this.scrollPolicy ? canAutoFollowChat(this.scrollPolicy) : true),
    onReaderScroll: (towardEnd) =>
      this.scrollPolicy && handleChatScrollTakeover(this.scrollPolicy, towardEnd),
  });
  viewportHeight = 400;
  viewportPadding = 60;
  earlierRowHeight = 400;
  lastRowHeight = 900;
  streaming = false;
  olderRows: TranscriptRow[] = [];
  terminalRows: TranscriptRow[] = [];

  private readonly viewport = document.createElement("div");
  private readonly thread = document.createElement("div");
  private readonly earlier = document.createElement("div");
  private readonly last = document.createElement("div");
  private readonly dock = document.createElement("div");
  private readonly content = [this.viewport, this.dock];
  private appliedEarlierRowHeight: number | undefined;
  private appliedLastRowHeight: number | undefined;

  constructor() {
    super();
    this.viewport.className = "chat-thread-viewport";
    this.thread.className = "chat-thread";
    this.thread.style.overflowAnchor = "none";
    this.viewport.append(this.thread);
    this.thread.addEventListener("focusin", (event) => {
      this.transcript.renderSession("agent:main:end-follow", (session) =>
        session.handleFocusIn(event),
      );
    });
    this.thread.addEventListener("focusout", (event) => {
      this.transcript.renderSession("agent:main:end-follow", (session) =>
        session.handleFocusOut(event),
      );
    });
    this.earlier.textContent = "Earlier";
    this.last.textContent = "Growing run";
    this.dock.className = "chat-prs";
    this.dock.style.cssText = "position: relative; height: 38px; margin-top: -38px";
    this.dock.textContent = "Pull request";
  }

  override renderTranscript = () => {
    this.viewport.style.cssText = `height: ${this.viewportHeight}px; flex: none; padding: 0 0 ${this.viewportPadding}px`;
    if (this.appliedEarlierRowHeight !== this.earlierRowHeight) {
      this.earlier.style.height = `${this.earlierRowHeight}px`;
      this.appliedEarlierRowHeight = this.earlierRowHeight;
    }
    if (this.appliedLastRowHeight !== this.lastRowHeight) {
      this.last.style.height = `${this.lastRowHeight}px`;
      this.appliedLastRowHeight = this.lastRowHeight;
    }
    const rows: TranscriptRow[] = [
      ...this.olderRows,
      { kind: "content", key: "earlier", content: this.earlier },
      { kind: "content", key: "growing-run", content: this.last, streaming: this.streaming },
      ...this.terminalRows,
    ];
    const content = this.transcript.renderSession("agent:main:end-follow", (session) =>
      renderReadyRows(session, rows),
    );
    if (content.parentElement !== this.thread) {
      this.thread.replaceChildren(content);
    }
    return this.content;
  };
}
customElements.define("test-transcript-end-follow", EndFollowFixture);

let fixture: EndFollowFixture | undefined;
const browserErrors: string[] = [];
const recordBrowserError = (event: ErrorEvent) => browserErrors.push(event.message);
beforeEach(() => {
  browserErrors.length = 0;
  window.addEventListener("error", recordBrowserError);
});
afterEach(() => {
  fixture?.remove();
  fixture = undefined;
  window.removeEventListener("error", recordBrowserError);
  expect(browserErrors).toEqual([]);
});

async function mountEndFollowFixture(savedOffset?: number) {
  await page.viewport(1200, 900);
  saveChatSessionScrollPosition("end-follow-browser", "agent:main:end-follow", {
    scrollTop: 0,
    anchorToEnd: false,
  });
  const host = new EndFollowFixture();
  fixture = host;
  host.style.cssText = "display: block; width: 800px";
  document.body.append(host);
  await host.updateComplete;
  const thread = host.querySelector<HTMLElement>(".chat-thread")!;
  const extent = host.querySelector<HTMLElement>(".chat-thread-inner--virtual")!;
  const dock = host.querySelector<HTMLElement>(".chat-prs")!;
  const distance = () => thread.scrollHeight - thread.clientHeight - thread.scrollTop;
  await expect.poll(() => extent.offsetHeight).toBe(1300);
  if (savedOffset === undefined) {
    host.transcript.scrollToEnd();
  } else {
    host.transcript.scrollToOffset(savedOffset);
  }
  const row = host.querySelector<HTMLElement>('[data-virtual-row-key="growing-run"]')!;
  return { host, thread, row, extent, dock, distance };
}

async function mountFollowingFixture(keepEarlierMounted = false) {
  const view = await mountEndFollowFixture(keepEarlierMounted ? 0 : undefined);
  if (keepEarlierMounted) {
    const earlier = view.host.querySelector<HTMLElement>('[data-virtual-row-key="earlier"] > div')!;
    earlier.tabIndex = -1;
    earlier.focus();
  }
  view.host.transcript.scrollToEnd();
  await expect.poll(view.distance).toBe(0);
  await settleFrames();
  return view;
}

async function settleFrames() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function observeNativeScroll(
  thread: HTMLElement,
  observe: (options: ScrollToOptions | undefined, scroll: () => void) => void,
) {
  const native = thread.scrollTo.bind(thread);
  thread.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
    observe(typeof options === "number" ? undefined : options, () => {
      if (typeof options === "number") {
        native(options, y ?? 0);
      } else {
        native(options);
      }
    });
  };
  onTestFinished(() => {
    thread.scrollTo = native;
  });
}

it("does not scroll past the measured start while a touch holds a row shrink", async () => {
  const { host, thread, row } = await mountEndFollowFixture(420);
  host.followEnabled = false;
  await expect.poll(() => thread.scrollTop).toBe(420);
  await settleFrames();
  const touch = new Touch({ identifier: 1, target: thread });
  thread.dispatchEvent(new TouchEvent("touchstart", { touches: [touch], changedTouches: [touch] }));
  const before = row.getBoundingClientRect().top;
  host.earlierRowHeight = 320;
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();
  expect(row.getBoundingClientRect().top).toBe(before);
  thread.scrollTop = 95;
  await settleFrames();
  thread.scrollTop = 60;
  await settleFrames();
  expect(row.getBoundingClientRect().top).toBeCloseTo(before + 340, 0);
});

it("releases a completed Latest target when the reader takes over without moving", async () => {
  const { host, thread, extent } = await mountFollowingFixture();
  host.transcript.scrollToEnd({ behavior: "auto" });
  host.transcript.cancelScroll();
  const offset = thread.scrollTop;
  host.lastRowHeight += 42;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1342);
  await settleFrames();
  expect(thread.scrollTop).toBe(offset);
});

it("keeps an explicit jump to the start when an earlier result arrives", async () => {
  const { host, thread } = await mountEndFollowFixture(0);
  host.followEnabled = false;
  await settleFrames();
  const match = document.createElement("div");
  match.style.height = "180px";
  match.textContent = "Earlier result";
  host.olderRows = [{ kind: "content", key: "match", content: match }];
  await new Promise<void>((resolve) => {
    host.transcript.scrollToOffset(0, () => resolve());
  });
  await expect.poll(() => match.offsetHeight).toBe(180);
  await settleFrames();
  expect(thread.scrollTop).toBe(0);
});

it("keeps the cached tail mounted when full history replaces the boot window", async () => {
  await page.viewport(1200, 900);
  saveChatSessionScrollPosition("end-follow-browser", "agent:main:end-follow", {
    scrollTop: 0,
    anchorToEnd: true,
  });
  const host = new EndFollowFixture();
  fixture = host;
  host.earlierRowHeight = 120;
  const historyRow = (index: number): TranscriptRow => {
    const content = document.createElement("div");
    content.style.height = "120px";
    return { kind: "content", key: `history-${index}`, content };
  };
  host.olderRows = Array.from({ length: 80 }, (_, index) => historyRow(index + 100));
  host.style.cssText = "display: block; width: 800px";
  document.body.append(host);
  await host.settleUpdates();
  await settleFrames();
  const thread = host.querySelector<HTMLElement>(".chat-thread")!;
  const windows: string[][] = [];
  const observer = new MutationObserver(() => {
    windows.push(
      Array.from(
        thread.querySelectorAll<HTMLElement>(".chat-virtual-row"),
        (row) => row.dataset.virtualRowKey!,
      ),
    );
  });
  observer.observe(thread, { childList: true, subtree: true });
  try {
    host.olderRows = [
      ...Array.from({ length: 100 }, (_, index) => historyRow(index)),
      ...host.olderRows,
    ];
    const notice = document.createElement("div");
    notice.style.height = "32px";
    host.terminalRows = [{ kind: "content", key: "terminal-notice", content: notice }];
    host.requestRender();
    await host.settleUpdates();
    await settleFrames();
    expect(windows.length).toBeGreaterThan(0);
    expect(windows.every((keys) => keys.includes("growing-run"))).toBe(true);
    expect(thread.scrollHeight - thread.clientHeight - thread.scrollTop).toBe(0);
  } finally {
    observer.disconnect();
  }
});

it.each([true, false])(
  "preserves footer-only resize intent while following: %s",
  async (following) => {
    const { host, thread } = following
      ? await mountFollowingFixture()
      : await mountEndFollowFixture(200);
    host.followEnabled = following;
    if (!following) {
      await expect.poll(() => thread.scrollTop).toBe(200);
    }
    const before = thread.scrollTop;
    host.viewportPadding = 69;
    thread.parentElement!.style.paddingBottom = "69px";
    await expect.poll(() => thread.style.paddingBottom).toBe("69px");
    await settleFrames();
    expect(thread.scrollTop).toBe(following ? before + 9 : before);
  },
);

async function resizeViewport(host: EndFollowFixture, thread: HTMLElement, height: number) {
  host.viewportHeight = height;
  host.requestRender();
  await expect.poll(() => thread.clientHeight).toBe(height);
}

async function growLastRow(host: EndFollowFixture, extent: HTMLElement) {
  host.lastRowHeight += 48;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1348);
  await settleFrames();
}

function departAndClamp(host: EndFollowFixture, thread: HTMLElement) {
  host.followEnabled = false;
  thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -32 }));
  thread.scrollTop -= 32;
  host.viewportHeight = 600;
}

async function commitTask(host: EndFollowFixture, change: () => void) {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      change();
      host.requestRender();
      void host.updateComplete.then(() => resolve());
    }, 0);
  });
}

async function commitScrollTask(
  host: EndFollowFixture,
  thread: HTMLElement,
  target: number,
  change: () => void,
) {
  const listener = new AbortController();
  let frame: number | undefined;
  const scrolled = new Promise<void>((resolve) => {
    thread.addEventListener(
      "scroll",
      () => {
        if (thread.scrollTop === target) {
          frame = requestAnimationFrame(() => resolve());
        }
      },
      { signal: listener.signal },
    );
  });
  try {
    await commitTask(host, change);
    await scrolled;
  } finally {
    listener.abort();
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
  }
}

it("paints a saved reader only after its measured range and offset commit together", async () => {
  const visible: Array<{ top: number; height: number }> = [];
  let frame = 0;
  const frames = new Promise<void>((resolve) => {
    let count = 0;
    const sample = () => {
      const thread = fixture?.querySelector<HTMLElement>(".chat-thread");
      const extent = thread?.querySelector<HTMLElement>(".chat-thread-inner--virtual");
      if (thread && extent && getComputedStyle(extent).visibility !== "hidden") {
        visible.push({ top: thread.scrollTop, height: extent.offsetHeight });
      }
      if (++count < 24 || visible.length === 0) {
        frame = requestAnimationFrame(sample);
      } else {
        resolve();
      }
    };
    frame = requestAnimationFrame(sample);
  });
  onTestFinished(() => cancelAnimationFrame(frame));
  await mountEndFollowFixture(400);
  await frames;
  expect(
    visible.every(({ top, height }) => top === 400 && height === 1300),
    JSON.stringify(visible),
  ).toBe(true);
});

it.each(["requested", "smooth no-op", "native observation"] as const)(
  "preserves the %s end through same-key row measurement growth",
  async (acquisition) => {
    const { host, thread, row, extent, dock, distance } = await mountEndFollowFixture();
    if (acquisition === "smooth no-op") {
      thread.scrollTop = 0;
      await settleFrames();
      await new Promise<void>((resolve) => {
        const stop = subscribeTranscriptScroll(thread, (event) => {
          if (event.type === "offset" && !event.scrolling && distance() === 0) {
            stop();
            resolve();
          }
        });
        host.transcript.scrollToEnd();
      });
      host.transcript.scrollToEnd({ source: "auto", behavior: "smooth" });
      await settleFrames();
    } else {
      if (acquisition === "native observation") {
        await commitTask(host, () => {
          thread.scrollTop = thread.scrollHeight;
        });
      } else {
        host.transcript.scrollToEnd();
      }
      await expect.poll(distance).toBe(0);
      if (acquisition === "native observation") {
        await settleFrames();
        await expect.poll(() => host.transcript.isProgrammaticScroll).toBe(false);
      }
    }

    const previousMax = thread.scrollHeight - thread.clientHeight;
    const growth = acquisition === "smooth no-op" ? 35 : 48;
    await commitScrollTask(host, thread, previousMax + growth, () => {
      if (acquisition === "requested") {
        host.transcript.scrollToEnd({ behavior: "auto" });
      }
      host.lastRowHeight += growth;
    });
    await expect.poll(() => extent.offsetHeight).toBe(1300 + growth);
    if (acquisition !== "smooth no-op") {
      await expect.poll(() => host.transcript.isProgrammaticScroll).toBe(false);
    }
    expect(distance()).toBe(0);
    if (acquisition === "requested") {
      expect(thread.scrollHeight - thread.clientHeight - previousMax).toBe(48);
      expect(
        row.getBoundingClientRect().bottom - dock.getBoundingClientRect().top,
      ).toBeLessThanOrEqual(0);
    }
  },
);

it.each([null, 400, 380])(
  "preserves native reader departure through growth or a deferred %s px viewport commit",
  async (viewportHeight) => {
    const { host, thread, extent, distance } = await mountFollowingFixture();
    if (viewportHeight === null) {
      expect(host.transcript.isProgrammaticScroll).toBe(false);
      await commitTask(host, () => {
        thread.scrollTop -= 300;
      });
    } else {
      await commitTask(host, () => {
        host.viewportHeight = viewportHeight;
      });
      thread.scrollTop -= 8;
    }
    const movedPosition = thread.scrollTop;
    if (viewportHeight === null) {
      await commitTask(host, () => {
        host.lastRowHeight += 48;
      });
      await expect.poll(() => extent.offsetHeight).toBe(1348);
    } else {
      expect(host.transcript.isMaintenanceScroll).toBe(false);
    }
    await settleFrames();
    if (viewportHeight === null) {
      expect(Math.abs(thread.scrollTop - movedPosition)).toBeLessThanOrEqual(1);
    } else {
      expect(thread.scrollTop).toBe(movedPosition);
      expect(distance()).toBe(408 - viewportHeight);
    }
  },
);

it.each([
  [{ deltaY: 120 }, 0, true],
  [{ deltaY: -120 }, 0, false],
  [{ deltaY: 120 }, 11, true],
  [{ deltaY: -120 }, 11, false],
  [{ deltaX: 120 }, 11, true],
  ["tap", 0, true],
] as const)(
  "preserves scroll intent through late growth (%j, %i px above the viewport)",
  async (input, earlierGrowth, follows) => {
    const { host, thread, extent, row, dock, distance } = await mountFollowingFixture(true);

    await new Promise<void>((resolve) => {
      setTimeout(() => {
        if (input === "tap") {
          const touches = [new Touch({ identifier: 1, target: row })];
          const init = { bubbles: true, changedTouches: touches };
          row.dispatchEvent(new TouchEvent("touchstart", { ...init, touches }));
          row.dispatchEvent(new TouchEvent("touchend", init));
        } else {
          thread.dispatchEvent(new WheelEvent("wheel", input));
        }
        const earlier = host.querySelector<HTMLElement>('[data-virtual-row-key="earlier"] > div')!;
        earlier.style.height = `${400 + earlierGrowth}px`;
        (row.firstElementChild as HTMLElement).style.height = "1100px";
        resolve();
      }, 0);
    });
    await expect.poll(() => extent.offsetHeight).toBe(1500 + earlierGrowth);
    await settleFrames();
    expect(distance()).toBe(follows ? 0 : 200);
    if (follows) {
      expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        dock.getBoundingClientRect().top,
      );
    }
  },
);

it("does not turn a resize-clamped reader into permission to follow", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  await commitTask(host, () => departAndClamp(host, thread));
  await expect.poll(distance).toBe(0);
  const clamped = thread.scrollTop;
  expect(host.transcript.scrollToEnd({ source: "auto" })).toBe(false);
  await commitTask(host, () => {
    host.lastRowHeight += 48;
  });
  await expect.poll(() => extent.offsetHeight).toBe(1348);
  await settleFrames();
  expect(Math.abs(thread.scrollTop - clamped)).toBeLessThanOrEqual(1);
  expect(distance()).toBe(48);
  expect(host.transcript.scrollToEnd({ source: "manual" })).toBe(true);
  host.followEnabled = true;
  await expect.poll(distance).toBe(0);
});

it("preserves compensation provenance for later native scroll listeners", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture(true);
  const readerIdle = new Promise<void>((resolve) => {
    let sawScrolling = false;
    const unsubscribe = subscribeTranscriptScroll(thread, (observation) => {
      if (observation.type !== "offset" || thread.clientHeight !== 600 || distance() !== 0) {
        return;
      }
      sawScrolling ||= observation.scrolling;
      if (sawScrolling && !observation.scrolling) {
        unsubscribe();
        resolve();
      }
    });
  });
  await commitTask(host, () => departAndClamp(host, thread));
  await readerIdle;
  await expect.poll(() => thread.clientHeight).toBe(600);
  await expect.poll(distance).toBe(0);
  await settleFrames();
  expect(host.transcript.isProgrammaticScroll).toBe(false);

  const expectedOffset = thread.scrollTop + 48;
  const observations: Array<{ trusted: boolean; programmatic: boolean }> = [];
  thread.addEventListener("scroll", (event) => {
    observations.push({
      trusted: event.isTrusted,
      programmatic: host.transcript.isProgrammaticScroll,
    });
  });
  await commitScrollTask(host, thread, expectedOffset, () => {
    host.earlierRowHeight += 48;
  });
  await expect.poll(() => extent.offsetHeight).toBe(1348);
  expect(observations[0]).toEqual({ trusted: true, programmatic: true });
  thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
  expect(host.transcript.isProgrammaticScroll).toBe(false);
});

it.each([
  ["settled", true, 0, false],
  ["settled", true, 8, false],
  ["settled", true, 8, true],
  ["auto", true, 8, true],
  ["auto", false, 8, true],
  ["smooth", true, 8, true],
  ["smooth", false, 8, true],
] as const)(
  "preserves clamp intent (%s, at end: %s, movement: %i, before clamp: %s)",
  async (behavior, fromEnd, readerMovement, beforeClamp) => {
    const { host, thread, extent, distance } =
      behavior === "settled" ? await mountFollowingFixture() : await mountEndFollowFixture();
    if (behavior !== "settled" && fromEnd) {
      host.transcript.scrollToEnd({ behavior });
      await expect.poll(distance).toBe(0);
    } else if (behavior !== "settled") {
      await new Promise<void>((resolve) => {
        host.transcript.scrollToOffset(0, () => resolve());
      });
      let arrived = false;
      const stop = subscribeTranscriptScroll(thread, (event) => {
        if (event.type === "offset" && event.scrolling && distance() === 0) {
          arrived = true;
        }
      });
      try {
        host.transcript.scrollToEnd({ behavior });
        await expect
          .poll(() => ({ arrived, distance: distance() }))
          .toEqual({ arrived: true, distance: 0 });
      } finally {
        stop();
      }
    }
    if (behavior !== "settled") {
      await settleFrames();
    }
    const original = thread.scrollTop;
    let readerDeparted = false;
    let scrollingAtClamp = false;
    let idleAtClamp = false;
    const unsubscribe = subscribeTranscriptScroll(thread, (event) => {
      if (event.type === "offset" && thread.scrollTop === original - readerMovement) {
        readerDeparted = true;
      }
      if (event.type === "offset" && thread.clientHeight === 500) {
        scrollingAtClamp ||= event.scrolling;
        idleAtClamp ||= scrollingAtClamp && !event.scrolling;
      }
    });
    try {
      if (beforeClamp) {
        thread.scrollTop -= readerMovement;
        await expect.poll(() => readerDeparted).toBe(true);
      }
      await resizeViewport(host, thread, 500);
      expect(thread.scrollTop).toBe(original - 100);
      if (!beforeClamp) {
        thread.scrollTop -= readerMovement;
      }
      const readerPosition = thread.scrollTop;
      if (behavior !== "settled") {
        await expect.poll(() => idleAtClamp).toBe(true);
      }
      await resizeViewport(host, thread, 400);
      await settleFrames();
      expect(thread.scrollTop).toBe(readerMovement ? readerPosition : original);
      await growLastRow(host, extent);
      expect(thread.scrollTop).toBe(readerMovement ? readerPosition : original + 48);
    } finally {
      unsubscribe();
    }
  },
);

async function mountWorkingRun() {
  const { host, thread, row, distance } = await mountFollowingFixture();
  host.streaming = true;
  host.requestRender();
  await host.updateComplete;
  const body = row.querySelector<HTMLElement>(":scope > div")!;
  body.className = "chat chat-group assistant";
  body.style.height = "auto";
  const messages = document.createElement("div");
  messages.className = "chat-group-messages";
  const run = document.createElement("div");
  run.className = "chat-agent-run-body";
  run.style.display = "contents";
  const text = document.createElement("div");
  text.className = "chat-bubble";
  text.textContent = "Checking reports";
  const indicator = document.createElement("div");
  indicator.className = "chat-working-indicator chat-working-indicator--continued";
  indicator.textContent = "Working";
  run.append(text, indicator);
  messages.append(run);
  body.replaceChildren(messages);
  const register = (element: HTMLElement) =>
    onTestFinished(
      host.transcript.renderSession("agent:main:end-follow", (session) =>
        session.messageElements.workingIndicator(element),
      ),
    );
  register(indicator);
  await settleFrames();
  await expect.poll(distance).toBe(0);
  const resized = <T>(read: () => T, target: Element = row) =>
    new Promise<T>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve(read());
      });
      observer.observe(target);
      onTestFinished(() => observer.disconnect());
    });
  const clip = (element: Element) => getComputedStyle(element).clipPath;
  const top = (element: Element) => element.getBoundingClientRect().top;
  return { host, thread, row, distance, text, indicator, register, resized, clip, top };
}

it("keeps the working indicator steady while a tool row appears above it", async () => {
  const { row, distance, text, indicator, resized, clip, top } = await mountWorkingRun();
  const initial = top(indicator);
  const height = row.offsetHeight;
  const activity = document.createElement("div");
  activity.className = "chat-activity-group";
  const label = document.createElement("button");
  label.className = "chat-inline-disclosure chat-activity-group__summary";
  label.textContent = "Read file";
  activity.append(label);
  activity.hidden = true;
  indicator.before(activity);
  expect.soft(row.offsetHeight).toBe(height);
  const measured = resized(() => ({
    indicator: top(indicator),
    textBottom: text.getBoundingClientRect().bottom,
    activityClip: clip(activity),
    textClip: clip(text),
  }));
  activity.hidden = false;
  const reveal = await measured;
  expect(reveal.indicator).toBeCloseTo(initial, 0);
  expect(reveal.textBottom).toBeLessThanOrEqual(reveal.indicator);
  expect(reveal.activityClip).toMatch(/^inset\(0px 0px [1-9]/);
  expect(reveal.textClip).toBe("none");
  expect(row.offsetHeight).toBeGreaterThan(height);
  expect(distance()).toBe(0);
});

const followOffset = (element: Element) =>
  Number.parseFloat(getComputedStyle(element).getPropertyValue("--chat-follow-offset"));

it("moves only the column and its working indicators while a reply grows", async () => {
  const { row, text, indicator, register, resized } = await mountWorkingRun();
  const column = row.closest(".chat-virtual-sizer")!;
  const measured = resized(() => ({
    column: followOffset(column),
    indicator: followOffset(indicator),
    text: followOffset(text),
  }));
  text.style.height = "120px";
  const started = await measured;
  expect(started.column).toBeGreaterThan(0);
  expect(started.indicator).toBe(started.column);
  expect(started.text).toBe(0);

  const [growth] = column.getAnimations();
  await growth!.ready;
  growth!.currentTime = 40;
  const replacement = indicator.cloneNode(true) as HTMLElement;
  indicator.replaceWith(replacement);
  register(replacement);
  const moving = { column: followOffset(column), replacement: followOffset(replacement) };
  expect(moving.column).toBeGreaterThan(0);
  expect(moving.column).toBeLessThan(started.column);
  expect(moving.replacement).toBe(moving.column);
});

it("settles a working indicator that mounts before the column starts moving", async () => {
  const { row, text, indicator, register, resized } = await mountWorkingRun();
  const column = row.closest(".chat-virtual-sizer")!;
  const replacement = indicator.cloneNode(true) as HTMLElement;
  const mounted = resized(() => {
    const [growth] = column.getAnimations();
    const pending = growth!.pending;
    indicator.replaceWith(replacement);
    register(replacement);
    return { growth: growth!, pending, offset: followOffset(replacement) };
  });
  text.style.height = "120px";
  const { growth, pending, offset } = await mounted;
  expect(pending).toBe(true);
  expect(offset).toBeGreaterThan(0);
  await growth.finished;
  expect(followOffset(replacement)).toBe(0);
});

it("keeps the working row intact while another active row grows", async () => {
  const { host, distance, text, indicator, resized, clip } = await mountWorkingRun();
  const other = document.createElement("div");
  other.innerHTML =
    '<div class="chat-agent-run-body"><div style="height: 24px">Other run</div></div>';
  const otherText = other.querySelector<HTMLElement>(".chat-agent-run-body > div")!;
  host.terminalRows = [{ kind: "content", key: "other-run", content: other, streaming: true }];
  host.requestRender();
  await host.updateComplete;
  await expect.poll(distance).toBe(0);
  await settleFrames();
  const otherRow = other.closest(".chat-virtual-row")!;
  const read = () => ({
    clip: clip(text),
    free: indicator.getBoundingClientRect().top - text.getBoundingClientRect().bottom,
  });

  const otherGrowth = resized(read, otherRow);
  otherText.style.height = "120px";
  const afterOther = await otherGrowth;
  expect(afterOther.clip).toBe("none");
  expect(afterOther.free).toBeGreaterThanOrEqual(0);

  await settleFrames();
  const workingGrowth = resized(read);
  text.style.paddingTop = "80px";
  const afterWorking = await workingGrowth;
  expect(afterWorking.clip).toBe("none");
  expect(afterWorking.free).toBeGreaterThanOrEqual(0);
  expect(distance()).toBe(0);
});

it("keeps a lone working indicator inside its row while another active row grows", async () => {
  const { host, row, distance, text, indicator, resized } = await mountWorkingRun();
  const other = document.createElement("div");
  other.style.height = "24px";
  host.terminalRows = [{ kind: "content", key: "other-run", content: other, streaming: true }];
  host.requestRender();
  await host.updateComplete;
  text.remove();
  await settleFrames();
  await expect.poll(distance).toBe(0);
  const measured = resized(
    () => indicator.getBoundingClientRect().top - row.getBoundingClientRect().top,
    other.closest(".chat-virtual-row")!,
  );
  other.style.height = "124px";
  expect(await measured).toBeGreaterThanOrEqual(0);
  expect(distance()).toBe(0);
});

it("shows the whole tool row when the reader scrolls away during its reveal", async () => {
  const { thread, text, indicator, resized, clip } = await mountWorkingRun();
  const activity = document.createElement("div");
  activity.className = "chat-activity-group";
  activity.style.height = "24px";
  const measured = resized(() => {
    const revealing = clip(activity);
    thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -32 }));
    return { revealing, released: clip(activity) };
  });
  text.after(activity);
  expect(indicator.previousElementSibling).toBe(activity);
  const { revealing, released } = await measured;
  expect(revealing).toMatch(/^inset\(0px 0px [1-9]/);
  expect(released).toBe("none");
});

it.each(["disclosure", "indicator", "same bubble"])(
  "keeps visible prose unclipped when the %s changes the run height",
  async (change) => {
    const { row, distance, text, indicator, resized, clip, top } = await mountWorkingRun();
    const disclosure = document.createElement("div");
    disclosure.className = "chat-activity-group";
    disclosure.style.height = "24px";
    text.before(disclosure);
    await settleFrames();
    await expect.poll(distance).toBe(0);
    const initial = top(indicator);
    if (change === "indicator") {
      indicator.remove();
      await settleFrames();
      await expect.poll(distance).toBe(0);
    }
    const height = row.offsetHeight;
    const measured = resized(() => ({
      indicator: top(indicator),
      textBottom: text.getBoundingClientRect().bottom,
      textClip: clip(text),
    }));
    if (change === "indicator") {
      text.after(indicator);
    } else if (change === "disclosure") {
      disclosure.style.height = "160px";
    } else {
      text.style.paddingTop = "120px";
    }
    const settled = await measured;
    expect(row.offsetHeight).toBeGreaterThan(height + 8);
    expect(settled.indicator).toBeCloseTo(initial, 0);
    expect(settled.textBottom).toBeLessThanOrEqual(settled.indicator);
    expect(settled.textClip).toBe("none");
    expect(distance()).toBe(0);
  },
);

it.each([false, true])(
  "keeps the end aligned without transforming the history on first resize (streaming: %s)",
  async (streaming) => {
    const { host, thread, row, distance } = await mountFollowingFixture();
    const column = thread.querySelector<HTMLElement>(".chat-virtual-sizer")!;
    host.streaming = streaming;
    host.requestRender();
    await host.updateComplete;
    const before = thread.scrollTop;
    const top = row.getBoundingClientRect().top;
    const firstResize = new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        if (row.offsetHeight === host.lastRowHeight) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(row);
      onTestFinished(() => observer.disconnect());
    });
    host.lastRowHeight += 64;
    host.requestRender();
    await firstResize;
    expect(thread.scrollTop).toBe(before + 64);
    if (streaming && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      expect(row.getBoundingClientRect().top).toBeGreaterThan(top - 64);
      expect(getComputedStyle(column).translate).toBe("none");
      expect(getComputedStyle(column).transform).toBe("none");
      await Promise.all(column.getAnimations().map((motion) => motion.finished));
    }
    await settleFrames();
    expect(row.getBoundingClientRect().top).toBeCloseTo(top - 64);
    expect(distance()).toBe(0);
  },
);

it("does not expose unmeasured intrinsic overflow as an independent scroll range", async () => {
  const { host, thread, row, extent, distance } = await mountFollowingFixture();
  const original = thread.scrollTop;
  const range = thread.scrollHeight;
  const body = row.firstElementChild;
  if (!(body instanceof HTMLElement)) {
    throw new Error("Missing growing row body");
  }

  body.style.height = "1100px";
  expect(thread.scrollHeight).toBe(range);
  expect(thread.scrollTop).toBe(original);
  thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  host.lastRowHeight = 1100;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1500);
  await settleFrames();
  expect(thread.scrollTop).toBe(original);
  expect(distance()).toBe(200);
});

it("keeps a shrinking end target smooth during a native scroll", async () => {
  const { host, thread, extent, distance } = await mountEndFollowFixture(800);
  await expect.poll(() => thread.scrollTop).toBe(800);
  const originalEnd = thread.scrollHeight - thread.clientHeight;
  const writes: Array<ScrollToOptions & { before: number; jump: number }> = [];
  let shrinking = false;
  observeNativeScroll(thread, (options, scroll) => {
    const before = thread.scrollTop;
    scroll();
    writes.push({ ...options, before, jump: thread.scrollTop - before });
    if (options?.behavior === "smooth" && !shrinking) {
      shrinking = true;
      host.lastRowHeight -= 17;
      host.requestRender();
    }
  });
  host.transcript.scrollToEnd({ behavior: "smooth" });
  await expect.poll(() => extent.offsetHeight).toBe(1283);
  await expect.poll(distance).toBe(0);
  expect(writes.find((write) => write.top === originalEnd)?.behavior).toBe("smooth");
  const end = thread.scrollHeight - thread.clientHeight;
  expect(end).toBe(originalEnd - 17);
  await expect
    .poll(() => {
      const retarget = writes.find((write) => write.top === end);
      return retarget?.before === end || retarget?.behavior === "smooth";
    })
    .toBe(true);
  expect(writes.every((write) => Math.abs(write.jump) <= 1)).toBe(true);
});

it("holds the canceled viewport after a smooth journey's automatic final approach", async () => {
  const { host, thread, extent, distance } = await mountEndFollowFixture(0);
  let finalApproach = false;
  let grewNearEnd = false;
  let canceledOffset: number | undefined;
  observeNativeScroll(thread, (options, scroll) => {
    finalApproach ||= grewNearEnd && options?.behavior === "auto";
    scroll();
  });
  const listener = new AbortController();
  onTestFinished(() => listener.abort());
  const canceled = new Promise<number>((resolve) => {
    thread.addEventListener(
      "scroll",
      () => {
        if (canceledOffset !== undefined) {
          return;
        }
        if (finalApproach) {
          canceledOffset = thread.scrollTop;
          host.transcript.cancelScroll();
          host.lastRowHeight += 42;
          host.requestRender();
          resolve(canceledOffset);
        } else if (!grewNearEnd && distance() <= thread.clientHeight) {
          grewNearEnd = true;
          host.earlierRowHeight = 442;
          host.lastRowHeight += 48;
          host.requestRender();
        }
      },
      { capture: true, signal: listener.signal },
    );
  });
  host.transcript.scrollToEnd({ behavior: "smooth" });
  const offset = await canceled;
  await expect.poll(() => extent.offsetHeight).toBe(1390);
  await settleFrames();
  expect(thread.scrollTop).toBe(offset);
});

function attachPaneFollowPolicy(host: EndFollowFixture, thread: HTMLElement): ChatScrollHost {
  const policy: ChatScrollHost = {
    renderLifecycle: { afterCommit: () => () => {} },
    chatScrollElement: () => thread,
    chatLastScrollTop: thread.scrollTop,
    chatLastScrollHeight: thread.scrollHeight,
    chatHasAutoScrolled: true,
    chatFollowLocked: false,
    chatReadingHistory: false,
    chatNewMessagesBelow: false,
    chatIsProgrammaticScroll: () => host.transcript.isProgrammaticScroll,
    chatIsMaintenanceScroll: () => host.transcript.isMaintenanceScroll,
    chatScrollToEnd: (options) => host.transcript.scrollToEnd(options),
  };
  host.scrollPolicy = policy;
  return policy;
}

it("keeps a reader at an expanded disclosure when stream completion requests automatic scrollToEnd", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Tool details";
  summary.style.height = "32px";
  const body = document.createElement("div");
  body.style.height = "120px";
  body.textContent = "Expanded disclosure content";
  details.append(summary, body);
  // Place the disclosure at the bottom of the followed row so it is visible while actively following at end.
  const rowBody = host.querySelector<HTMLElement>('[data-virtual-row-key="growing-run"] > div')!;
  rowBody.style.display = "flex";
  rowBody.style.flexDirection = "column";
  rowBody.style.justifyContent = "flex-end";
  rowBody.append(details);
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();

  expect(distance()).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  summary.click();
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  const pinnedOffset = thread.scrollTop;

  // Stream grows and then completes with an automatic scrollToEnd.
  host.lastRowHeight += 600;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1900);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  await settleFrames();
  expect(thread.scrollTop).toBe(pinnedOffset);

  // Manual scrollToEnd resumes following via the pane policy.
  policy.chatFollowLocked = false;
  expect(host.transcript.scrollToEnd({ source: "manual", behavior: "auto" })).toBe(true);
  await expect.poll(() => thread.scrollHeight - thread.clientHeight - thread.scrollTop).toBe(0);
  host.lastRowHeight += 80;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1980);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
});

it("keeps live following active when clicking Read aloud or a reaction picker trigger", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const readAloud = document.createElement("button");
  readAloud.type = "button";
  readAloud.className = "chat-footer-btn";
  readAloud.setAttribute("aria-pressed", "false");
  readAloud.textContent = "Read aloud";

  const selectedJsonMode = document.createElement("button");
  selectedJsonMode.type = "button";
  selectedJsonMode.className = "code-block-json-mode";
  selectedJsonMode.setAttribute("aria-pressed", "true");
  selectedJsonMode.textContent = "Tree";

  const picker = document.createElement("openclaw-message-reaction-picker");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "false");
  trigger.textContent = "Add reaction";
  picker.append(trigger);

  const rowBody = host.querySelector<HTMLElement>('[data-virtual-row-key="growing-run"] > div')!;
  rowBody.style.display = "flex";
  rowBody.style.flexDirection = "column";
  rowBody.style.justifyContent = "flex-end";
  rowBody.append(readAloud, selectedJsonMode, picker);
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();

  expect(distance()).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  readAloud.click();
  selectedJsonMode.click();
  trigger.click();
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(false);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);

  host.lastRowHeight += 200;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1500);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  await expect.poll(distance).toBe(0);
});

it("keeps code wrap aria-pressed controls on the pre-resize anchor path", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const wrapToggle = document.createElement("button");
  wrapToggle.type = "button";
  wrapToggle.className = "code-block-wrap";
  wrapToggle.setAttribute("aria-pressed", "false");
  wrapToggle.textContent = "Wrap";

  const rowBody = host.querySelector<HTMLElement>('[data-virtual-row-key="growing-run"] > div')!;
  rowBody.style.display = "flex";
  rowBody.style.flexDirection = "column";
  rowBody.style.justifyContent = "flex-end";
  rowBody.append(wrapToggle);
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();

  expect(distance()).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
  wrapToggle.click();
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(true);
  const pinnedOffset = thread.scrollTop;

  host.lastRowHeight += 300;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1600);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  expect(thread.scrollTop).toBe(pinnedOffset);
});

it("locks follow on upward wheel at scrollTop 0 before the transcript overflows", async () => {
  const { host, thread, extent } = await mountEndFollowFixture(0);
  host.earlierRowHeight = 80;
  host.lastRowHeight = 120;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(200);
  await settleFrames();
  const policy = attachPaneFollowPolicy(host, thread);
  expect(thread.scrollTop).toBe(0);
  expect(thread.scrollHeight - thread.clientHeight).toBeLessThanOrEqual(0);
  expect(policy.chatFollowLocked).toBe(false);

  thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(true);

  host.lastRowHeight = 900;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(980);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  expect(thread.scrollTop).toBe(0);
});

it("declines automatic scrollToEnd after a small upward scroll within the end threshold", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const bottom = thread.scrollTop;

  // Native upward scroll of 6 px (within CHAT_TRANSCRIPT_END_THRESHOLD_PX = 8 px).
  thread.scrollTop = bottom - 6;
  thread.dispatchEvent(new Event("scroll"));
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(thread.scrollTop).toBe(bottom - 6);

  // Stream grows and finalizes with scrollToEnd({ source: "auto" }).
  host.lastRowHeight += 500;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1800);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  await settleFrames();
  expect(thread.scrollTop).toBe(bottom - 6);

  // Scrolling back down to the physical end resumes automatic following via pane policy.
  thread.scrollTop = thread.scrollHeight - thread.clientHeight;
  thread.dispatchEvent(new Event("scroll"));
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(false);
  expect(distance()).toBe(0);
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
});

it("declines automatic scrollToEnd after a 1 px native upward scroll from the bottom", async () => {
  const { host, thread, extent } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const bottom = thread.scrollTop;

  // Native 1 px upward scroll (within the 1 px end tolerance).
  thread.scrollTop = bottom - 1;
  thread.dispatchEvent(new Event("scroll"));
  await settleFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(thread.scrollTop).toBe(bottom - 1);

  // Stream grows and finalizes with scrollToEnd({ source: "auto" }).
  host.lastRowHeight += 400;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1700);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);
  await settleFrames();
  expect(thread.scrollTop).toBe(bottom - 1);
});

it("keeps live following enabled after a passive browser bottom clamp when content shrinks", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const initialBottom = thread.scrollTop;
  expect(distance()).toBe(0);

  // Layout shrinks while settled at bottom; browser passively clamps scrollTop to the new maxScrollTop.
  host.lastRowHeight -= 200;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1100);
  await settleFrames();
  expect(thread.scrollTop).toBeLessThan(initialBottom);
  expect(distance()).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);

  // Subsequent growth in the same reply continues following automatically without another scrollToEnd call.
  host.lastRowHeight += 350;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1450);
  await settleFrames();
  await expect.poll(distance).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
});

it("still allows automatic scrollToEnd after internal cancelScroll", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  host.transcript.cancelScroll();
  host.lastRowHeight += 120;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(1420);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  await expect.poll(distance).toBe(0);
  expect(thread.scrollTop).toBe(thread.scrollHeight - thread.clientHeight);
});

it("keeps live following active when a link inside a details summary is clicked", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const row = thread.querySelector<HTMLElement>(".chat-virtual-row");
  expect(row).not.toBeNull();
  const details = document.createElement("details");
  const summary = details.appendChild(document.createElement("summary"));
  const link = summary.appendChild(document.createElement("a"));
  link.href = "https://example.com";
  link.textContent = "Docs";
  link.addEventListener("click", (event) => event.preventDefault());
  details.appendChild(document.createTextNode("More detail"));
  row!.appendChild(details);
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();

  expect(distance()).toBe(0);
  link.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
  link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await settleFrames();
  expect(details.open).toBe(false);
  expect(policy.chatFollowLocked).toBe(false);

  const beforeHeight = extent.offsetHeight;
  host.lastRowHeight += 240;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(beforeHeight + 240);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  await expect.poll(distance).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
});

it("keeps live following and active navigation intact when search reveals a collapsed code block", async () => {
  const { host, thread, extent, distance } = await mountFollowingFixture();
  const policy = attachPaneFollowPolicy(host, thread);
  const row = thread.querySelector<HTMLElement>(".chat-virtual-row");
  expect(row).not.toBeNull();

  const wrapper = document.createElement("div");
  wrapper.className = "code-block-wrapper is-collapsible";
  const viewportEl = document.createElement("div");
  viewportEl.className = "code-block-viewport";
  const pre = viewportEl.appendChild(document.createElement("pre"));
  const code = pre.appendChild(document.createElement("code"));
  code.textContent = Array.from({ length: 12 }, (_, i) => `const line${i + 1} = ${i + 1};`).join(
    "\n",
  );
  const expand = document.createElement("button");
  expand.type = "button";
  expand.className = "code-block-expand";
  expand.setAttribute("aria-expanded", "false");
  expand.textContent = "Show 5 more lines";
  wrapper.append(viewportEl, expand);
  row!.appendChild(wrapper);
  host.requestRender();
  await host.settleUpdates();
  await settleFrames();

  expect(distance()).toBe(0);
  let expandEvents = 0;
  let clickEvents = 0;
  thread.addEventListener(MARKDOWN_CODE_BLOCK_EXPANDED_EVENT, () => {
    expandEvents += 1;
  });
  thread.addEventListener("click", () => {
    clickEvents += 1;
  });
  revealMarkdownCodeBlockMatches(new Set([viewportEl]));
  await settleFrames();

  expect(wrapper.classList.contains("is-expanded")).toBe(true);
  expect(expand.getAttribute("aria-expanded")).toBe("true");
  expect(expandEvents).toBe(1);
  expect(clickEvents).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);

  const beforeHeight = extent.offsetHeight;
  host.lastRowHeight += 240;
  host.requestRender();
  await expect.poll(() => extent.offsetHeight).toBe(beforeHeight + 240);
  await settleFrames();
  expect(host.transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);
  await expect.poll(distance).toBe(0);
  expect(policy.chatFollowLocked).toBe(false);
});
