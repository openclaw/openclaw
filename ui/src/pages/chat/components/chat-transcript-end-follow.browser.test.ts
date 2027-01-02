import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/chat.ts";
import { saveChatSessionScrollPosition } from "../scroll.ts";
import { TranscriptTestHost, renderReadyRows } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";

class EndFollowFixture extends TranscriptTestHost {
  followEnabled = true;
  override readonly transcript = createChatTranscript(() => "end-follow-browser", {
    canFollowEnd: () => this.followEnabled,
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
  private readonly list = document.createElement("div");
  private readonly earlier = document.createElement("div");
  private readonly last = document.createElement("div");
  private readonly dock = document.createElement("div");
  private readonly content = [this.viewport, this.dock];
  private appliedEarlierRowHeight: number | undefined;
  private appliedLastRowHeight: number | undefined;

  constructor() {
    super();
    this.viewport.className = "chat-thread-viewport";
    this.thread.className = "chat-thread chat-thread--from-end";
    this.list.className = "chat-thread-content";
    this.thread.append(this.list);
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
    if (content.parentElement !== this.list) {
      this.list.replaceChildren(content);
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

async function mountFollowingFixture() {
  await page.viewport(1200, 900);
  saveChatSessionScrollPosition("end-follow-browser", "agent:main:end-follow", {
    scrollTop: 0,
    anchorToEnd: true,
  });
  const host = new EndFollowFixture();
  fixture = host;
  host.style.cssText = "display: block; width: 800px";
  document.body.append(host);
  await host.settleUpdates();
  const thread = host.querySelector<HTMLElement>(".chat-thread")!;
  const distance = () => thread.scrollHeight - thread.clientHeight - thread.scrollTop;
  await expect.poll(distance).toBe(0);
  await settleFrames();
  const row = host.querySelector<HTMLElement>('[data-virtual-row-key="growing-run"]')!;
  return { host, thread, row, distance };
}

async function settleFrames() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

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

it("keeps the working indicator below the reply when a tool row collapses during reveal", async () => {
  const { row, text, indicator, resized, top } = await mountWorkingRun();
  const activity = document.createElement("div");
  activity.className = "chat-activity-group";
  activity.style.height = "24px";
  activity.textContent = "Checking files";
  const start = resized(() => {
    for (const animation of row.closest(".chat-thread-inner")!.getAnimations({ subtree: true })) {
      animation.pause();
    }
  });
  indicator.before(activity);
  await start;
  await settleFrames();
  const collapsed = resized(() => top(indicator) - text.getBoundingClientRect().bottom);
  activity.hidden = true;
  expect(await collapsed).toBeGreaterThanOrEqual(0);
});

const followOffset = (element: Element) =>
  Number.parseFloat(getComputedStyle(element).getPropertyValue("--chat-follow-offset"));

it("moves only the column and its working indicators while a reply grows", async () => {
  const { row, text, indicator, register, resized } = await mountWorkingRun();
  const column = row.closest(".chat-thread-inner")!;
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

it.each(["", "No matches"])("keeps a short chat steady as it grows %s", async (notice) => {
  const { host, row, text, resized, top } = await mountWorkingRun();
  if (notice) {
    const status = document.createElement("div");
    status.textContent = notice;
    row.closest(".chat-thread-inner")!.before(status);
  }
  host.earlierRowHeight = 40;
  host.requestRender();
  await host.updateComplete;
  await settleFrames();
  const initial = top(text);
  const firstPaint = resized(() => top(text));
  text.style.height = "120px";
  expect(await firstPaint).toBeCloseTo(initial, 0);
  const slides = row.closest(".chat-thread-inner")!.getAnimations();
  await Promise.all(slides.map((slide) => slide.finished));
  await settleFrames();
  expect(top(text)).toBeCloseTo(initial, 0);
});

it("settles a working indicator that mounts before the column starts moving", async () => {
  const { row, text, indicator, register, resized } = await mountWorkingRun();
  const column = row.closest(".chat-thread-inner")!;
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
    const column = thread.querySelector<HTMLElement>(".chat-thread-inner")!;
    host.streaming = streaming;
    host.requestRender();
    await host.updateComplete;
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
    expect(distance()).toBe(0);
    if (streaming && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      expect(row.getBoundingClientRect().top).toBeGreaterThan(top - 64);
      expect(getComputedStyle(column).translate).toBe("none");
      expect(getComputedStyle(column).transform).toBe("none");
      const [growth] = column.getAnimations();
      await growth!.ready;
      growth!.currentTime = 0;
      const slot = thread.parentElement!;
      const moving = row.getBoundingClientRect().top;
      slot.style.height = `${host.viewportHeight + 32}px`;
      host.transcript.syncViewportGeometry();
      expect(row.getBoundingClientRect().top).toBeCloseTo(moving, 0);
      slot.style.height = `${host.viewportHeight + 64}px`;
      host.transcript.syncViewportGeometry();
      expect(row.getBoundingClientRect().top).toBeCloseTo(top, 0);
      slot.style.height = `${host.viewportHeight}px`;
      host.transcript.syncViewportGeometry();
      await Promise.all(column.getAnimations().map((motion) => motion.finished));
    }
    await settleFrames();
    expect(row.getBoundingClientRect().top).toBeCloseTo(top - 64);
    expect(distance()).toBe(0);
  },
);
