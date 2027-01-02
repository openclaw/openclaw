import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import "../../../styles.css";
import { registerMcpAppUnmountTarget } from "../../../components/mcp-app-unmount.ts";
import "../../../styles/chat.ts";
import { makeChatHost } from "../chat-host.test-support.ts";
import { forwardChatWheelToTranscript } from "../chat-scroll-input.ts";
import {
  handleChatScroll,
  handleChatScrollTakeover,
  saveChatSessionScrollPosition,
  scheduleChatScroll,
  scheduleCommittedChatScroll,
} from "../scroll.ts";
import { TranscriptTestHost, renderReadyRows } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import {
  type ChatSessionScrollPosition,
  type TranscriptScrollObservation,
  subscribeTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";

const PANE = "scroll-browser";
const SESSION = "agent:main:scroll";

class ScrollFixture extends TranscriptTestHost {
  readonly policy = makeChatHost({ chatHasAutoScrolled: true });
  readonly thread = document.createElement("div");
  readonly rows = new Map<string, HTMLElement>();
  private readonly viewport = document.createElement("div");
  private readonly content = document.createElement("div");
  override readonly transcript = createChatTranscript(() => PANE, {
    canFollowEnd: () => !this.policy.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(this.policy, towardEnd),
    onNativeScroll: (event) => handleChatScroll(this.policy, event),
    onRequestEnd: () => scheduleCommittedChatScroll(this.policy, true, true, { source: "manual" }),
  });

  constructor() {
    super();
    this.viewport.className = "chat-thread-viewport";
    this.viewport.style.cssText = "height: 400px; flex: none; padding: 0";
    this.thread.className = "chat-thread chat-thread--from-end";
    this.thread.style.setProperty("--chat-thread-padding-top", "0px");
    this.thread.tabIndex = 0;
    this.content.className = "chat-thread-content";
    this.thread.append(this.content);
    this.viewport.append(this.thread);
    this.policy.chatScrollElement = () => this.thread;
    this.policy.chatScrollToEnd = (options) => this.transcript.scrollToEnd(options);
    this.policy.chatIsProgrammaticScroll = () => this.transcript.isProgrammaticScroll;
  }

  add(keys: string[], height = 100, first = false): void {
    const added = keys.map((key): [string, HTMLElement] => {
      const element = document.createElement("div");
      element.style.height = `${height}px`;
      element.textContent = key;
      return [key, element];
    });
    const entries = first ? [...added, ...this.rows] : [...this.rows, ...added];
    this.rows.clear();
    entries.forEach(([key, element]) => this.rows.set(key, element));
  }

  resize(height: number): void {
    this.viewport.style.height = `${height}px`;
  }

  override renderTranscript = () => {
    const rows = Array.from(this.rows, ([key, content]): TranscriptRow => ({
      kind: "content",
      key,
      content,
    }));
    const list = this.transcript.renderSession(SESSION, (session) =>
      renderReadyRows(session, rows),
    );
    if (list.parentElement !== this.content) {
      this.content.replaceChildren(list);
    }
    return this.viewport;
  };
}
customElements.define("test-transcript-scroll", ScrollFixture);
customElements.define(
  "test-mounted-row",
  class extends HTMLElement {
    connectedCallback() {
      this.dispatchEvent(new Event("mounted"));
    }
  },
);

const keys = (count: number, prefix = "row") =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

const frame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

const painted = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      const channel = new MessageChannel();
      channel.port1.addEventListener("message", () => {
        channel.port1.close();
        resolve();
      });
      channel.port1.start();
      channel.port2.postMessage(null);
    });
  });

async function frames(count: number) {
  for (let index = 0; index < count; index++) {
    await frame();
  }
}

function observeOffsets(thread: HTMLElement) {
  const offsets: Extract<TranscriptScrollObservation, { type: "offset" }>[] = [];
  onTestFinished(
    subscribeTranscriptScroll(thread, (event) => {
      if (event.type === "offset") {
        offsets.push(event);
      }
    }),
  );
  return offsets;
}

let fixture: ScrollFixture | undefined;
afterEach(() => {
  fixture?.remove();
  fixture = undefined;
});

async function mount(
  saved: ChatSessionScrollPosition = { scrollTop: 0, anchorToEnd: true },
  count = 60,
  live = 0,
) {
  await page.viewport(1000, 800);
  saveChatSessionScrollPosition(PANE, SESSION, saved);
  const host = new ScrollFixture();
  fixture = host;
  host.style.cssText = "display: block; width: 800px";
  host.add(keys(count));
  if (live) {
    host.add(["live"], live);
  }
  document.body.append(host);
  await host.settleUpdates();
  await frames(20);
  const { thread } = host;
  const distance = () => thread.scrollHeight - thread.clientHeight - thread.scrollTop;
  const top = (key: string) =>
    expectDefined(host.rows.get(key), key).getBoundingClientRect().top -
    thread.getBoundingClientRect().top;
  const visible = () =>
    expectDefined(
      [...host.rows].find(
        ([key, element]) => element.isConnected && top(key) >= 0 && top(key) < thread.clientHeight,
      ),
      "visible row",
    )[0];
  const wheel = async (deltaY: number, steps = 1, stepY = deltaY) => {
    for (let step = 0; step < steps; step++) {
      thread.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      thread.scrollBy(0, stepY);
      await frame();
    }
  };
  const largestMove = async (key: string, change: () => void) => {
    const before = top(key);
    let largest = 0;
    change();
    host.requestRender();
    for (let index = 0; index < 30; index++) {
      await frame();
      largest = Math.max(largest, Math.abs(top(key) - before));
    }
    return largest;
  };
  return { host, thread, distance, top, visible, wheel, largestMove };
}

const height = (host: ScrollFixture, key: string, value: number) => {
  expectDefined(host.rows.get(key), key).style.height = `${value}px`;
};

it("opens at the end and fills the screen", async () => {
  const { host, thread, distance, top } = await mount();
  expect(distance()).toBe(0);
  expect(top("row-59")).toBeCloseTo(300, 0);
  const mounted = [...host.rows.values()].filter((element) => element.isConnected).length;
  expect(mounted * 100).toBeGreaterThanOrEqual(thread.clientHeight);
  expect(mounted).toBeLessThan(60);
});

it("reopens a chat at the message that was being read", async () => {
  const { top } = await mount({
    scrollTop: 1000,
    anchorToEnd: false,
    rowKey: "row-20",
    rowTop: -30,
  });
  expect(top("row-20")).toBeCloseTo(-30, 0);
});

it.each([
  ["older messages load", (host: ScrollFixture) => host.add(keys(40, "older"), 130, true)],
  ["a message arrives", (host: ScrollFixture) => host.add(["newest"], 300)],
  ["a row above grows", (host: ScrollFixture) => height(host, "row-51", 420)],
  ["a row above shrinks", (host: ScrollFixture) => height(host, "row-51", 20)],
  ["the reply below grows", (host: ScrollFixture) => height(host, "row-59", 900)],
  ["the reply below shrinks", (host: ScrollFixture) => height(host, "row-59", 20)],
])("keeps the message being read still while %s", async (_, change) => {
  const { host, visible, wheel, largestMove } = await mount();
  await wheel(-100, 4);
  const reading = visible();
  expect(await largestMove(reading, () => change(host))).toBeLessThan(1);
  await frames(30);
  expect(await largestMove(reading, () => {})).toBeLessThan(1);
});

it("attributes a coalesced wheel and instant jump to the landing", async () => {
  const { host, thread, wheel, distance } = await mount();
  const offsets = observeOffsets(thread);
  const moved = wheel(-120);
  expect(distance()).toBe(120);
  host.transcript.scrollToEnd({ behavior: "auto" });
  expect(distance()).toBe(0);
  expect(offsets).toHaveLength(0);
  await moved;
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  expect(offsets).toEqual([
    expect.objectContaining({ delta: 0, programmatic: true, scrolling: true }),
    expect.objectContaining({ delta: 0, programmatic: false, scrolling: false }),
  ]);
});

it("does not replay a wheel step when Latest lands at the current offset", async () => {
  const { host, thread, wheel, distance } = await mount();
  const offsets = observeOffsets(thread);
  await wheel(-120);
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  offsets.length = 0;
  const moved = wheel(120);
  expect(distance()).toBe(0);
  host.transcript.scrollToEnd({ behavior: "auto" });
  expect(offsets).toHaveLength(0);
  await moved;
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  expect(offsets.map(({ delta, scrolling }) => [delta, scrolling])).toEqual([
    [0, true],
    [0, false],
  ]);
});

it("reports reader movement even if layout settles before native scroll delivery", async () => {
  const { host, thread, wheel, distance } = await mount();
  const offsets = observeOffsets(thread);
  const moved = wheel(-200);
  host.resize(380);
  host.transcript.syncViewportGeometry();
  expect(distance()).toBe(200);
  expect(offsets).toHaveLength(0);
  await moved;
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  expect(offsets).toEqual([
    expect.objectContaining({ delta: -200, programmatic: false, scrolling: true }),
    expect.objectContaining({ delta: 0, programmatic: false, scrolling: false }),
  ]);
});

it("signals rest after moving the transcript to hold a reader in place", async () => {
  const { host, thread, visible, wheel, top } = await mount();
  const offsets = observeOffsets(thread);
  await wheel(-100, 4);
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  const reading = visible();
  const before = top(reading);
  offsets.length = 0;
  height(host, "row-59", 900);
  host.requestRender();
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  expect(offsets).toContainEqual(
    expect.objectContaining({ delta: 0, programmatic: true, scrolling: true }),
  );
  expect(Math.abs(top(reading) - before)).toBeLessThan(1);
});

it.each([
  ["at once", 1],
  ["after the commit", 40],
])(
  "paints the message being read in place when mounted rows settle %s and the list keeps its height",
  async (_, microtasks) => {
    const { host, top, visible, wheel } = await mount();
    let below = 5000;
    let mounted = 0;
    height(host, "row-58", below);
    await frames(20);
    for (const element of host.rows.values()) {
      if (!element.isConnected) {
        const probe = document.createElement("test-mounted-row");
        probe.addEventListener("mounted", () => {
          mounted++;
          below -= 100;
          height(host, "row-58", below - 90);
          const settled = below;
          const settle = (left: number) =>
            queueMicrotask(() => (left > 1 ? settle(left - 1) : height(host, "row-58", settled)));
          settle(microtasks);
        });
        element.append(probe);
      }
    }
    await wheel(-5200);
    await painted();
    for (let step = 0; step < 12; step++) {
      void wheel(-150);
      const reading = visible();
      const before = top(reading);
      for (let paint = 0; paint < 6; paint++) {
        await painted();
        expect(Math.abs(top(reading) - before)).toBeLessThan(1);
      }
    }
    expect(mounted).toBeGreaterThan(0);
  },
);

it("paints the message being read in place when a row below measures itself and grows", async () => {
  const { host, top, visible, wheel } = await mount();
  await wheel(-120, 30);
  await frames(20);
  const row = expectDefined(host.rows.get("row-59"), "row-59");
  const measured = document.createElement("div");
  measured.style.height = "10px";
  row.style.height = "auto";
  row.append(measured);
  await frames(20);
  let size = 10;
  const observer = new ResizeObserver(() => {
    row.style.paddingBottom = `${(size - 10) * 34}px`;
  });
  observer.observe(measured);
  await frames(5);
  const reading = visible();
  const before = top(reading);
  for (let step = 0; step < 6; step++) {
    size++;
    measured.style.height = `${size}px`;
    for (let paint = 0; paint < 3; paint++) {
      await painted();
      expect(Math.abs(top(reading) - before)).toBeLessThan(1);
    }
  }
  observer.disconnect();
});

it("keeps the message being read still when a finished reply is split into new rows", async () => {
  const { host, top, visible, wheel, largestMove } = await mount(undefined, 120, 3000);
  for (let index = 0; index < 120; index++) {
    height(host, `row-${index}`, 60 + ((index * 37) % 181));
  }
  await frames(20);
  await wheel(-300, 50);
  await frames(40);
  const isolated = !expectDefined(host.rows.get("row-119"), "row-119").isConnected;
  expect(isolated).toBe(true);
  const reading = visible();
  expect(reading).toMatch(/^row-/);
  const before = top(reading);
  const moved = await largestMove(reading, () => {
    host.rows.delete("live");
    host.add(keys(40, "part"), 75);
  });
  expect(moved).toBeLessThan(1);
  await frames(30);
  expect(Math.abs(top(reading) - before)).toBeLessThan(1);
});

it("moves only as far as the wheel while rows around the reader change size", async () => {
  const { host, thread, top, visible, wheel } = await mount();
  await wheel(-120, 3);
  for (let step = 0; step < 40; step++) {
    const reading = visible();
    const before = top(reading);
    const position = thread.scrollTop;
    height(host, "row-59", 100 + step * 23);
    for (const [index, element] of [...host.rows.values()].entries()) {
      if (index % 7 === step % 7 && top(`row-${index}`) + element.offsetHeight < 0) {
        element.style.height = `${80 + ((step * 37) % 200)}px`;
      }
    }
    await wheel(-60);
    if (position > 60) {
      expect(Math.abs(top(reading) - before - 60)).toBeLessThan(1);
    }
  }
});

it.each([
  ["", 0, -60, false, 40],
  [" after pushing against the start", 40, -60, false, 40],
  [" after turning back down", 40, 60, false, 40],
  [" after turning down by more than half a page", 0, 120, false, 2],
  [" when the footer forwards both directions before a scroll event", 0, -140, true, 2],
])(
  "preserves wheel movement when older messages load%s",
  async (_, pushes, deltaY, forwarded, count) => {
    const { host, thread, top, visible, wheel } = await mount();
    await wheel(-120, 30);
    await wheel(-1500);
    await wheel(-600, pushes);
    await wheel(60, pushes ? 2 : 0);
    if (deltaY > 0) {
      await wheel(60 + deltaY, 1, 60);
    }
    const box = expectDefined(host.querySelector<HTMLElement>(".chat-thread-content"), "box");
    const before = box.offsetHeight;
    host.add(keys(count, "older"), 100, true);
    host.requestRender();
    for (let index = 0; index < 30 && box.offsetHeight === before; index++) {
      await (deltaY > 0 ? frame() : wheel(-1));
    }
    const added = box.offsetHeight - before;
    expect(added).toBeGreaterThan(count === 2 ? 0 : 1000);
    const reading = visible();
    const position = top(reading);
    const offsets = observeOffsets(thread);
    if (forwarded) {
      for (const step of [-200, 60]) {
        forwardChatWheelToTranscript(new WheelEvent("wheel", { deltaY: step }), thread);
      }
    } else {
      if (deltaY < 0) {
        thread.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      }
      thread.scrollBy(0, deltaY - added);
    }
    await painted();
    expect(Math.abs(top(reading) - position + deltaY)).toBeLessThan(2);
    await frames(30);
    expect(Math.abs(top(reading) - position + deltaY)).toBeLessThan(2);
    const movement = offsets.filter((event) => event.scrolling && !event.programmatic);
    expect(movement.map((event) => event.delta)).toEqual([deltaY]);
  },
);

it("stays at the end while a reply grows, and leaves when the reader scrolls up", async () => {
  const { host, distance, wheel } = await mount();
  for (let step = 1; step <= 10; step++) {
    height(host, "row-59", 100 + step * 40);
    await frame();
    await frame();
    expect(distance()).toBe(0);
  }
  await wheel(-60);
  height(host, "row-59", 900);
  await frames(20);
  expect(distance()).toBeGreaterThan(8);
  await wheel(2000, 2);
  height(host, "row-59", 1000);
  await frames(20);
  expect(distance()).toBe(0);
});

it.each([-1, -2, -40, -300])(
  "lets the scrollbar leave the end by %i px while a reply grows",
  async (distanceUp) => {
    const { host, thread, distance, visible, largestMove } = await mount();
    thread.scrollBy(0, distanceUp);
    height(host, "row-59", 140);
    await frames(3);
    expect(host.policy.chatFollowLocked).toBe(true);
    expect(distance()).toBeGreaterThan(0);
    expect(await largestMove(visible(), () => height(host, "row-59", 600))).toBeLessThan(1);
  },
);

it.each([true, false])(
  "stops its frame work once the chat rests (following: %s)",
  async (follows) => {
    const { wheel } = await mount();
    if (!follows) {
      await wheel(-100, 6);
    }
    await frames(40);
    const requested = vi.spyOn(window, "requestAnimationFrame");
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(requested).not.toHaveBeenCalled();
    requested.mockRestore();
  },
);

it("keeps the mounted end small while messages arrive behind the reader", async () => {
  const { host, visible, wheel, top } = await mount();
  await wheel(-300, 12);
  await frames(20);
  const reading = visible();
  const before = top(reading);
  for (let batch = 0; batch < 12; batch++) {
    host.add(keys(10, `later-${batch}`));
    host.requestRender();
    await frames(3);
  }
  await frames(20);
  expect(top(reading)).toBeCloseTo(before, 0);
  const later = [...host.rows].filter(([key, row]) => key.startsWith("later") && row.isConnected);
  expect(later.length).toBeLessThan(50);
  expect(host.rows.get("later-11-9")?.isConnected).toBe(true);
});

it("goes straight down to the latest message while a reply grows", async () => {
  const { host, thread, distance, wheel } = await mount();
  await wheel(-400, 10);
  await frames(15);
  let backwards = 0;
  let last: number | undefined;
  scheduleChatScroll(host.policy, true, true, { source: "manual" });
  for (let step = 0; step < 60; step++) {
    height(host, "row-59", 100 + step * 10);
    await frame();
    const element = expectDefined(host.rows.get("row-57"), "row-57");
    const position = element.isConnected ? element.getBoundingClientRect().top : undefined;
    if (last !== undefined && position !== undefined) {
      backwards = Math.max(backwards, position - last);
    }
    last = position;
  }
  expect(backwards).toBeLessThan(1);
  await frames(20);
  expect(distance()).toBe(0);
  expect(thread.scrollHeight).toBeGreaterThan(thread.clientHeight);
});

it.each(["finish", "cancel", "jump to latest"])(
  "waits for a smooth jump to finish or stop before resting (%s)",
  async (action) => {
    const { host, thread, wheel, distance } = await mount();
    const rests: boolean[] = [];
    let jumping = false;
    let moved = false;
    onTestFinished(
      subscribeTranscriptScroll(thread, (event) => {
        if (event.type !== "offset") {
          return;
        }
        if (!event.scrolling) {
          rests.push(host.transcript.isProgrammaticScroll);
        } else if (jumping && event.programmatic && !moved) {
          moved = true;
          if (action === "cancel") {
            host.transcript.cancelScroll();
          } else if (action === "jump to latest") {
            host.transcript.scrollToEnd({ behavior: "auto" });
          }
        }
      }),
    );
    await wheel(action === "jump to latest" ? -80 : -1_200);
    await expect.poll(() => rests.length).toBeGreaterThan(0);
    rests.length = 0;
    jumping = true;
    host.transcript.scrollToEnd({ behavior: "smooth" });
    await expect.poll(() => rests.length).toBeGreaterThan(0);
    await frames(2);
    expect(rests).toEqual([false]);
    expect(moved).toBe(true);
    if (action === "cancel") {
      expect(distance()).toBeGreaterThan(0);
    } else {
      expect(distance()).toBe(0);
    }
  },
);

it("lets the reader stop the trip to the latest message", async () => {
  const { host, distance, visible, wheel, largestMove } = await mount();
  await wheel(-400, 10);
  await frames(15);
  host.transcript.scrollToEnd({ behavior: "smooth" });
  await frames(3);
  await wheel(-30);
  await frame();
  expect(host.transcript.isProgrammaticScroll).toBe(false);
  expect(distance()).toBeGreaterThan(8);
  expect(await largestMove(visible(), () => height(host, "row-59", 500))).toBeLessThan(1);
});

it("reaches the first message with Home and the last with End", async () => {
  const { thread, top, distance, host } = await mount();
  const press = (key: string) =>
    thread.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  press("Home");
  await expect.poll(() => host.transcript.isPositionSettled && thread.scrollTop).toBe(0);
  expect(top("row-0")).toBeCloseTo(0, 0);
  press("End");
  await expect.poll(distance).toBe(0);
});

it("turns around at once when Latest is chosen on the way to an earlier message", async () => {
  const { host, thread, distance } = await mount();
  thread.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  for (let step = 0; step < 120 && thread.scrollTop >= thread.clientHeight; step++) {
    await frame();
  }
  expect(thread.scrollTop).toBeGreaterThan(0);
  const before = distance();
  host.transcript.scrollToEnd({ behavior: "smooth" });
  let furthest = 0;
  for (let step = 0; step < 40; step++) {
    await frame();
    furthest = Math.max(furthest, distance());
  }
  expect(furthest).toBeLessThanOrEqual(before + 1);
  expect(distance()).toBe(0);
});

it.each([
  ["right after scrolling", 0],
  ["after a pause", 15],
])("keeps following paused when a taller window shows the whole chat %s", async (_when, wait) => {
  const { host, thread, distance, wheel, largestMove } = await mount(undefined, 5);
  await wheel(-32);
  await frames(wait);
  expect(distance()).toBeCloseTo(32, 0);
  expect(host.policy.chatFollowLocked).toBe(true);
  host.resize(700);
  await frames(15);
  expect(thread.scrollHeight).toBe(thread.clientHeight);
  expect(host.policy.chatFollowLocked).toBe(true);
  expect(await largestMove("row-2", () => host.add(["newest"], 900))).toBeLessThan(1);
});

it.each(["scroll", "layout"])("settles a viewport clamp when %s runs first", async (first) => {
  const { host, thread, wheel, distance } = await mount(undefined, 5);
  const offsets = observeOffsets(thread);
  await wheel(-32);
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  offsets.length = 0;
  host.resize(700);
  if (first === "layout") {
    host.transcript.syncViewportGeometry();
  } else {
    thread.style.height = "700px";
  }
  expect(distance()).toBe(0);
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  expect(offsets).toEqual([
    expect.objectContaining({ delta: 0, programmatic: true, scrolling: true }),
    expect.objectContaining({ delta: 0, programmatic: false, scrolling: false }),
  ]);
  expect(host.policy.chatFollowLocked).toBe(true);
});

it("lands on the first message when a row grows on the way up", async () => {
  const { host, thread, top } = await mount();
  thread.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  await frame();
  height(host, "row-1", 600);
  await expect.poll(() => host.transcript.isPositionSettled && thread.scrollTop).toBe(0);
  expect(Math.abs(top("row-0"))).toBeLessThanOrEqual(1);
});

it("keeps a clicked disclosure under the pointer while its row opens", async () => {
  const { host, top, largestMove } = await mount();
  const row = expectDefined(host.rows.get("row-58"), "row-58");
  const button = document.createElement("button");
  button.setAttribute("aria-expanded", "false");
  row.replaceChildren(button);
  await frames(2);
  const before = top("row-58");
  const moved = await largestMove("row-58", () => {
    button.click();
    row.style.height = "700px";
  });
  expect(moved).toBeLessThan(1);
  expect(top("row-58")).toBeCloseTo(before, 0);
});

it.each([
  { change: "does not change its row", size: 100, follows: true },
  { change: "opens a long row", size: 700, follows: false },
])("follows a reply after a click that $change: $follows", async ({ size, follows }) => {
  const { host, top, distance } = await mount();
  const row = expectDefined(host.rows.get("row-58"), "row-58");
  const button = document.createElement("button");
  button.setAttribute("aria-expanded", "false");
  row.replaceChildren(button);
  await frames(2);
  const before = top("row-58");
  button.click();
  row.style.height = `${size}px`;
  for (let step = 0; step < 40; step++) {
    host.add([`reply-${step}`], 30);
    host.requestRender();
    host.transcript.scrollToEnd({ source: "auto" });
    await frame();
  }
  await frames(20);
  expect(host.policy.chatFollowLocked).toBe(!follows);
  if (follows) {
    expect(distance()).toBe(0);
  } else {
    expect(top("row-58")).toBeCloseTo(before, 0);
  }
});

it("holds the message under a resting finger until it lifts and after", async () => {
  const { host, thread, visible, wheel, largestMove } = await mount();
  await wheel(-100, 4);
  await frames(15);
  const touch = { identifier: 1, target: thread, clientX: 20, clientY: 20 };
  const send = (type: string, touches: Array<typeof touch>) => {
    const event = Object.setPrototypeOf(new Event(type, { bubbles: true }), TouchEvent.prototype);
    Object.defineProperties(event, {
      touches: { value: touches },
      changedTouches: { value: [touch] },
    });
    thread.dispatchEvent(event);
  };
  send("touchstart", [touch]);
  const reading = visible();
  expect(
    await largestMove(reading, () => {
      host.add(keys(30, "older"), 90, true);
      height(host, "row-59", 600);
      height(host, "row-50", 260);
    }),
  ).toBeLessThan(1);
  expect(await largestMove(reading, () => send("touchend", []))).toBeLessThan(1);
});

it("finishes a jump whose final scroll lands while the chat is hidden", async () => {
  const { host, thread, wheel, distance } = await mount();
  const offsets = observeOffsets(thread);
  await wheel(-80);
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(true);
  scheduleCommittedChatScroll(host.policy, true, false, { source: "manual" });
  await frame();
  expect(distance()).toBe(0);
  host.style.display = "none";
  await frames(5);
  host.resize(380);
  host.style.display = "block";
  await expect.poll(() => offsets.at(-1)?.scrolling).toBe(false);
  await frames(2);
  expect(distance()).toBe(0);
  expect(offsets.filter((event) => !event.scrolling)).toHaveLength(1);
});

it("returns to the same place after the chat was hidden", async () => {
  const { host, visible, wheel, top } = await mount();
  await wheel(-100, 6);
  await frames(15);
  const reading = visible();
  const before = top(reading);
  host.style.display = "none";
  await frames(5);
  host.style.display = "block";
  await frames(20);
  expect(top(reading)).toBeCloseTo(before, 0);
});

it.each([true, false])(
  "keeps its place when the composer grows (following: %s)",
  async (follows) => {
    const { host, distance, visible, wheel, top } = await mount();
    if (!follows) {
      await wheel(-100, 6);
      await frames(15);
    }
    const reading = visible();
    const before = top(reading);
    host.resize(300);
    await frames(20);
    expect(distance() === 0).toBe(follows);
    expect(top(reading)).toBeCloseTo(follows ? before - 100 : before, 0);
  },
);

it("shows the messages wherever the scrollbar is dragged", async () => {
  const { host, thread, top, visible } = await mount(undefined, 300);
  expect(thread.scrollHeight).toBeCloseTo(30_000, -2);
  thread.scrollTop = 15_000;
  await frames(3);
  const reading = visible();
  expect(top(reading)).toBeLessThan(100);
  expect(Number(reading.slice(4))).toBeGreaterThan(145);
  expect(Number(reading.slice(4))).toBeLessThan(155);
  thread.scrollTop = 0;
  await frames(20);
  expect(host.rows.get("row-0")?.isConnected).toBe(true);
  expect(top("row-0")).toBeCloseTo(0, 0);
  expect([...host.rows.values()].filter((row) => row.isConnected).length).toBeLessThan(150);
});

it.each([60, 300])(
  "reaches the first of %i messages when rows grow during a jump to the top",
  async (count) => {
    const { host, thread, top, visible } = await mount(undefined, count);
    thread.scrollTop = 0;
    for (let index = count - 12; index < count; index++) {
      height(host, `row-${index}`, 200);
    }
    await frames(30);
    expect(thread.scrollTop).toBe(0);
    expect(visible()).toBe("row-0");
    expect(Math.abs(top("row-0"))).toBeLessThanOrEqual(1);
  },
);

it.each([
  [60, false],
  [300, false],
  [300, true],
])(
  "keeps a jump to the top of %i messages made while rows are being mounted (wheel: %s)",
  async (count, withWheel) => {
    const { host, thread, top, visible, wheel } = await mount(undefined, count);
    for (let index = count - 12; index < count; index++) {
      height(host, `row-${index}`, 200);
    }
    for (let step = 0; step < 3; step++) {
      await frame();
      thread.scrollTop = 0;
      if (withWheel) {
        await wheel(-240);
      }
      await frames(30);
      expect(thread.scrollTop).toBe(0);
      expect(visible()).toBe("row-0");
      expect(Math.abs(top("row-0"))).toBeLessThanOrEqual(1);
      host.transcript.scrollToEnd({ behavior: "auto" });
      await frames(5);
    }
  },
);

it.each([
  ["after scrolling stopped", 30, "row-55"],
  ["while still scrolling", 0, "row-51"],
])(
  "moves only as far as asked when a message grew %s and a later scroll ends where the top used to be",
  async (_, rest, key) => {
    const { host, thread, wheel } = await mount();
    const range = thread.scrollHeight - thread.clientHeight;
    await wheel(-300);
    await frames(rest);
    height(host, key, 500);
    await expect.poll(() => thread.scrollHeight - thread.clientHeight).toBe(range + 400);
    await frames(30);
    await wheel(400 - thread.scrollTop);
    await frames(30);
    expect(thread.scrollTop).toBe(400);
  },
);

it("reaches the first message left when the old one is gone after a jump to the top", async () => {
  const { host, thread, top, visible } = await mount();
  thread.scrollTop = 0;
  for (const key of keys(10)) {
    host.rows.delete(key);
  }
  for (let index = 48; index < 60; index++) {
    height(host, `row-${index}`, 200);
  }
  host.requestRender();
  await frames(30);
  expect(thread.scrollTop).toBe(0);
  expect(visible()).toBe("row-10");
  expect(Math.abs(top("row-10"))).toBeLessThanOrEqual(1);
});

it("stops at the old first message when older messages arrive during a wheel step", async () => {
  const { host, thread, visible, wheel } = await mount();
  await wheel(-4800);
  host.add(keys(100, "older"), 100, true);
  host.requestRender();
  await wheel(-thread.scrollTop);
  await painted();
  expect(visible()).toBe("row-0");
});

it("keeps its place when a wheel jumps past the mounted messages", async () => {
  const { host, thread, top, visible } = await mount(undefined, 300);
  [...host.rows.values()].forEach((row, index) => {
    row.style.height = `${60 + ((index * 53) % 170)}px`;
  });
  await frames(20);
  const reading = visible();
  const before = top(reading);
  const mounted = [...host.rows.values()].find((row) => row.isConnected);
  const above =
    thread.getBoundingClientRect().top -
    expectDefined(mounted, "mounted row").getBoundingClientRect().top;
  const jump = above + 700;
  thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -jump, bubbles: true, cancelable: true }));
  thread.scrollBy(0, -jump);
  await frames(2);
  expect(top(reading)).toBeCloseTo(before + jump, 0);
  expect(top(visible())).toBeLessThan(230);
});

it("keeps an app running above the screen when a message arrives", async () => {
  const { host, wheel, top } = await mount();
  await wheel(-400, 6);
  await frames(20);
  const row = expectDefined(
    [...host.rows].find(([key, element]) => element.isConnected && top(key) < -100),
    "row above the screen",
  )[1];
  const teardown = vi.fn(async () => {});
  const app = Object.assign(row.appendChild(document.createElement("div")), {
    teardown,
    restartAfterTeardown: vi.fn(),
  });
  const release = registerMcpAppUnmountTarget(app);
  host.add(["newest"]);
  host.requestRender();
  await frames(10);
  expect(teardown).not.toHaveBeenCalled();
  expect(app.isConnected).toBe(true);
  release();
});

it("lets go of the messages left behind during a fast scroll and refills once it stops", async () => {
  const { host, thread, wheel } = await mount(undefined, 600);
  const turns = 24;
  const passedPerTurn = 12;
  let mostMounted = 0;
  for (let turn = 0; turn < turns; turn++) {
    await wheel(-100 * passedPerTurn);
    const rows = [...host.rows.values()].filter((row) => row.isConnected);
    mostMounted = Math.max(mostMounted, rows.length);
    expect(
      rows.some((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        const view = thread.getBoundingClientRect().top;
        return top <= view && bottom > view;
      }),
    ).toBe(true);
  }
  expect(mostMounted).toBeLessThan((turns * passedPerTurn) / 2);
  const readyAbove = () => {
    const first = [...host.rows.values()].find((row) => row.isConnected);
    return (
      thread.getBoundingClientRect().top -
      expectDefined(first, "mounted row").getBoundingClientRect().top
    );
  };
  await expect.poll(readyAbove).toBeGreaterThan(4000);
});

it.each([2400, 3000, 3600, 4200, 4800, 5400])(
  "fills the screen in every frame when the reader turns around and jumps %i px down",
  async (jump) => {
    const { host, thread, wheel } = await mount(undefined, 600);
    for (let turn = 0; turn < 12; turn++) {
      await wheel(-1200);
    }
    await frames(20);
    const readingAt = () => {
      const view = thread.getBoundingClientRect().top;
      const [key, row] = expectDefined(
        [...host.rows].find(
          ([, candidate]) =>
            candidate.isConnected && candidate.getBoundingClientRect().bottom > view,
        ),
        "first visible row",
      );
      return Number(key.replace("row-", "")) * 100 + view - row.getBoundingClientRect().top;
    };
    const before = readingAt();
    thread.dispatchEvent(
      new WheelEvent("wheel", { deltaY: jump, bubbles: true, cancelable: true }),
    );
    thread.scrollBy(0, jump);
    const empty: string[] = [];
    for (let index = 0; index < 6; index++) {
      await painted();
      const view = thread.getBoundingClientRect();
      const rows = [...host.rows.values()]
        .filter((row) => row.isConnected)
        .map((row) => row.getBoundingClientRect());
      for (let y = view.top + 10; y < view.bottom; y += 20) {
        if (!rows.some((row) => row.top <= y && row.bottom > y)) {
          empty.push(`frame ${index}: nothing from ${Math.round(y - view.top)} px`);
          break;
        }
      }
    }
    expect(empty).toEqual([]);
    expect(Math.abs(readingAt() - before - jump)).toBeLessThanOrEqual(1);
  },
);

it("keeps a focused row mounted while the reader scrolls away", async () => {
  const { host, thread, wheel } = await mount();
  thread.addEventListener("focusin", (event) =>
    host.transcript.renderSession(SESSION, (session) => session.handleFocusIn(event)),
  );
  const row = expectDefined(host.rows.get("row-59"), "row-59");
  const input = document.createElement("input");
  row.replaceChildren(input);
  input.focus({ preventScroll: true });
  await wheel(-300, 16);
  await frames(20);
  expect(row.isConnected).toBe(true);
  expect(document.activeElement).toBe(input);
});

it.each([
  [{ deltaY: -120 }, false],
  [{ deltaY: 120 }, true],
  [{ deltaX: 120, deltaY: -1 }, true],
  [{ deltaY: -120, ctrlKey: true }, true],
  [{ deltaY: -120, shiftKey: true }, true],
] as const)("decides from the wheel %j whether to keep following", async (input, follows) => {
  const { host, thread } = await mount();
  thread.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ...input }));
  expect(host.policy.chatFollowLocked).toBe(!follows);
});

it.each([
  { top: 120, overscroll: "auto", follows: true },
  { top: 0, overscroll: "auto", follows: false },
  { top: 0, overscroll: "contain", follows: true },
])("leaves a nested scroller its own wheel (%j)", async ({ top, overscroll, follows }) => {
  const { host } = await mount();
  const nested = document.createElement("div");
  nested.style.cssText = `height: 80px; overflow-y: auto; overscroll-behavior-y: ${overscroll}`;
  const inner = document.createElement("div");
  inner.style.height = "400px";
  nested.append(inner);
  host.rows.get("row-59")!.replaceChildren(nested);
  nested.scrollTop = top;
  nested.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
  expect(host.policy.chatFollowLocked).toBe(!follows);
});

it("names the message in the middle of the screen as the current one", async () => {
  const { host, thread, distance, top, wheel } = await mount();
  const ids = [...host.rows.keys()];
  const identity = new Map(ids.map((id) => [id, id]));
  const current = () =>
    host.transcript.renderSession(SESSION, (session) => session.activeMessageId(ids));
  host.transcript.renderSession(SESSION, (session) => session.syncMessageRows(identity, identity));
  host.requestRender();
  await host.settleUpdates();
  await frames(2);
  expect(current()).toBe("row-59");
  await wheel(-250, 6);
  await frames(15);
  const middle = thread.clientHeight / 2;
  expect(current()).toBe(ids.findLast((id) => host.rows.get(id)?.isConnected && top(id) <= middle));
  await wheel(3000, 2);
  expect(distance()).toBe(0);
  expect(current()).toBe("row-59");
});

it("holds the live paragraph when saved markup replaces the bubble and removes activity", async () => {
  const { host, thread, wheel } = await mount(undefined, 60, 900);
  const row = expectDefined(host.rows.get("live"), "live");
  const renderReply = (live: boolean) => {
    const bubble = document.createElement("div");
    bubble.dataset.messageId = live ? "stream-working:run" : "msg:saved";
    const text = document.createElement("div");
    text.className = "chat-text";
    const spacer = document.createElement("div");
    spacer.style.height = live ? "240px" : "70px";
    const reading = document.createElement("p");
    reading.style.cssText = "margin:0;line-height:30px;height:260px";
    reading.innerHTML = "The <em>retained</em> starting line of the current answer. ".repeat(12);
    text.append(reading);
    bubble.append(text);
    row.replaceChildren(spacer, bubble);
    return reading;
  };
  const live = renderReply(true);
  const view = () => thread.getBoundingClientRect().top;
  await frames(3);
  const move = live.getBoundingClientRect().top - view() - thread.clientHeight / 3 + 10;
  await wheel(move);
  await frames(16);
  const before = live.getBoundingClientRect().top - view();
  expect(Math.abs(before - thread.clientHeight / 3)).toBeLessThan(20);
  const saved = renderReply(false);
  row.style.height = "730px";
  host.requestRender();
  await frames(12);
  expect(Math.abs(saved.getBoundingClientRect().top - view() - before)).toBeLessThan(1);
  expect(host.policy.chatFollowLocked).toBe(true);
});

it("remembers a wheel away from the end before a short reply overflows", async () => {
  const { host, wheel } = await mount(undefined, 1);
  await wheel(-15);
  expect(host.policy.chatFollowLocked).toBe(true);
  expect(host.policy.chatNewMessagesBelow).toBe(false);
  height(host, "row-0", 700);
  host.requestRender();
  await frames(12);
  expect(host.policy.chatFollowLocked).toBe(true);
});
