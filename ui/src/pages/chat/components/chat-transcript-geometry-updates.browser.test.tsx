import { expectDefined } from "@openclaw/normalization-core";
import { action, createEffect, createRoot, createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ApplicationContext } from "../../../app/context.ts";
import { nextFrame } from "../../../test-helpers/modal-dialog.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { projectChatFields } from "../chat-field-projection.ts";
import { createMountedPanes } from "../chat-pane-mounted.test-support.ts";
import { ChatPaneRuntime } from "../chat-pane-render.ts";
import "../../../styles.css";
import "../../../styles/chat.ts";
import { createPaneTestHost } from "../chat-pane.test-support.ts";
import { makeMessage } from "../chat-thread.test-support.ts";
import { saveChatSessionScrollPosition } from "../scroll.ts";
import type { ChatWidgetLayout } from "../session-message-cache.ts";
import { prepareMessageGroupFrame } from "./chat-message-group-frame.ts";
import { createMessageGroup } from "./chat-message.test-support.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { ChatThread } from "./chat-thread-view.tsx";
import type { ChatTranscript } from "./chat-transcript-controller.ts";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createOffsetVirtualizer } from "./chat-transcript-offset-observer.test-support.ts";
import {
  observeTranscriptOffset,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import { GuardedTranscriptItem } from "./chat-transcript-render-guard.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";
import { ChatSessionVirtualizerHost } from "./chat-transcript-virtualizer-host.ts";
import { offsetOwner, requireElement, threadProps } from "./chat-transcript.test-support.ts";

// mock-isolation: Keep the pane shell small while exercising the production transcript owner.
vi.mock("../chat-pane-layout-view.tsx", async (importOriginal) => {
  const { PaneLayout } = await importOriginal<typeof import("../chat-pane-layout-view.tsx")>();
  const { createPaneLayoutFixture } = await import("../chat-pane-layout.test-support.tsx");
  return createPaneLayoutFixture(PaneLayout);
});

vi.mock("./chat-message-group-frame.ts", { spy: true });

function geometryMessages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `Row ${index}`,
    timestamp: index + 1,
    __openclaw: { id: `geometry-row-${index}` },
  }));
}

class GeometryPane extends ChatPaneRuntime {
  session: ChatSessionVirtualizerHost | undefined;
  fixtureStream: string | null = null;
  fixtureHistory = false;
  fixtureMessages: unknown[] = [];
  private rowHeight = 120;
  private fixtureWidgetLayout?: ChatWidgetLayout;

  initialize(
    context: ApplicationContext,
    followEnd = false,
    rowHeight = followEnd ? 360 : 120,
    widgetLayout?: ChatWidgetLayout,
    scrollTop = 0,
    messages?: unknown[],
  ) {
    projectChatFields(this, ["fixtureStream", "fixtureHistory", "fixtureMessages"]);
    this.context = context;
    this.paneId = "geometry-render";
    this.sessionKey = "agent:main:geometry-render";
    this.rowHeight = rowHeight;
    this.fixtureWidgetLayout = widgetLayout;
    this.fixtureMessages = messages ?? geometryMessages(100);
    saveChatSessionScrollPosition(this.paneId, this.sessionKey, {
      scrollTop,
      anchorToEnd: followEnd,
    });
  }

  renderGeometry() {
    this.transcript.renderSession(this.sessionKey, (session) => {
      if (!(session instanceof ChatSessionVirtualizerHost)) {
        throw new Error("Expected the session virtualizer owner");
      }
      this.session = session;
    });
    return {
      layout: {
        component: GeometryLayout,
        props: {
          transcript: this.transcript,
          thread: threadProps(this.paneId, this.sessionKey, this.fixtureMessages, {
            stream: this.fixtureStream,
            assistantName: "Assistant",
            historyPagination: this.fixtureHistory
              ? { hasMore: true, loading: false, onShowEarlier: () => {} }
              : undefined,
            widgetLayout: this.fixtureWidgetLayout,
          }),
          rowHeight: this.rowHeight,
        },
      },
      dialog: undefined,
      capabilityDialogs: undefined,
      providerReviewSource: undefined,
    };
  }
}

function GeometryLayout(props: {
  transcript: ChatTranscript;
  thread: ChatThreadProps;
  rowHeight: number;
}) {
  return (
    <div
      class="geometry-transcript-fixture"
      style={{ "--geometry-row-height": `${props.rowHeight}px` }}
    >
      <style>{`
        .geometry-transcript-fixture .chat-thread-viewport {
          height: 400px; flex: none; padding: 20px 0;
        }
        .geometry-transcript-fixture .chat-thread { overflow-anchor: none; }
        .geometry-transcript-fixture .chat-virtual-row { height: var(--geometry-row-height); }
      `}</style>
      <ChatThread props={props.thread} transcript={props.transcript} />
    </div>
  );
}

let pane: (GeometryPane & HTMLElement) | undefined;
afterEach(() => {
  pane?.remove();
  pane = undefined;
  vi.restoreAllMocks();
});

function watchResize(viewport: HTMLDivElement) {
  const resized = vi.fn();
  const stop = subscribeTranscriptScroll(viewport, (event) => {
    if (event.type === "resize") {
      resized(event);
    }
  });
  return { resized, stop };
}

// Let real ResizeObservers and their resulting commits finish between widths.
async function settleLayout() {
  for (let frame = 0; frame < 4; frame++) {
    await nextFrame();
    await pane?.updateComplete;
  }
}

it("publishes native scroll policy and row position in one Solid update", async () => {
  const viewport = document.body.appendChild(document.createElement("div"));
  viewport.style.cssText = "height: 100px; overflow: auto; scroll-behavior: auto";
  viewport.appendChild(document.createElement("div")).style.height = "1000px";
  onTestFinished(() => viewport.remove());
  const updates: Array<readonly [number, number]> = [];
  createRoot((dispose) => {
    onTestFinished(dispose);
    const [policy, setPolicy] = createSignal(0);
    const [position, setPosition] = createSignal(0);
    createEffect(
      () => [policy(), position()],
      (value) => {
        updates.push(value);
      },
    );
    const virtualizer = createOffsetVirtualizer(viewport);
    virtualizer.scrollElement = viewport;
    virtualizer.targetWindow = window;
    const offsetState = new TranscriptOffsetState();
    onTestFinished(
      observeTranscriptOffset(
        offsetOwner(offsetState, viewport, { onNativeScroll: () => setPolicy(1) }),
        virtualizer,
        () => setPosition(1),
      ),
    );
  });
  flush();
  viewport.scrollTop = 20;
  await vi.waitFor(() => expect(updates.at(-1)).toEqual([1, 1]));
  expect(updates).toEqual([
    [0, 0],
    [1, 1],
  ]);
});

async function mountPane(
  followEnd = false,
  rowHeight?: number,
  widgetLayout?: ChatWidgetLayout,
  scrollTop = 0,
  messages?: unknown[],
) {
  const fixture = createMountedPanes([
    { key: "agent:main:geometry-render", kind: "direct", updatedAt: 1 },
  ]);
  fixture.pane.applyGatewaySnapshot({
    ...fixture.context.gateway.snapshot,
    phase: "stopped",
    client: null,
  });
  pane = createPaneTestHost("test-transcript-geometry-pane", GeometryPane);
  Object.assign(pane, { render: pane.renderGeometry.bind(pane) });
  pane.initialize(fixture.context, followEnd, rowHeight, widgetLayout, scrollTop, messages);
  pane.style.cssText = "display: block; width: 800px";
  document.body.append(pane.element);
  await pane.updateComplete;
  await vi.dynamicImportSettled();
  await settleLayout();
  const session = expectDefined(pane.session, "mounted transcript session");
  const viewport = expectDefined(session.scrollElement, "mounted transcript viewport");
  return {
    host: pane,
    session,
    viewport,
    slot: expectDefined(viewport.parentElement, "viewport slot"),
    virtualizer: session["virtualizer"],
  };
}

function scrollReader(viewport: HTMLElement, offset: number) {
  viewport.dispatchEvent(
    new WheelEvent("wheel", { deltaY: offset - viewport.scrollTop, bubbles: true }),
  );
  viewport.scrollTop = offset;
  viewport.dispatchEvent(new Event("scroll"));
  flush();
}

it.each(["older", "newer"] as const)(
  "keeps short-window survivor nodes while rendering the %s replacement",
  async (direction) => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent =
      ".geometry-transcript-fixture .chat-thread-viewport { height: 2000px !important; padding: 0 !important; }";
    onTestFinished(() => style.remove());
    const messages = Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `reply-fact body ${index + 1}`,
      timestamp: (index + 1) * 10,
      __openclaw: { id: `reply-fact-${index + 1}`, seq: index + 1, runId: `turn-${index >> 1}` },
    }));
    const initial = direction === "older" ? messages.slice(4) : messages.slice(0, 10);
    const incoming = direction === "older" ? messages.slice(0, 10) : messages.slice(4);
    const survivors = messages.slice(4, 10);
    const { host, viewport } = await mountPane(false, 100, undefined, 0, initial);
    const bubble = (message: (typeof messages)[number]) =>
      host.querySelector<HTMLElement>(`[data-entry-id="${message.__openclaw.id}"]`);
    const visible = (message: (typeof messages)[number]) => {
      const element = bubble(message);
      const row = element?.closest<HTMLElement>(".chat-virtual-row");
      if (!element || !row || row.dataset.preparedRow === "true") {
        return false;
      }
      const bounds = element.getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      return bounds.height > 0 && bounds.bottom > view.top && bounds.top < view.bottom;
    };
    await expect.poll(() => viewport.clientHeight).toBe(2000);
    await expect.poll(() => initial.every(visible)).toBe(true);
    await expect
      .poll(() =>
        initial.every((message) => {
          const height = bubble(message)
            ?.closest<HTMLElement>(".chat-virtual-row")
            ?.getBoundingClientRect().height;
          return height !== undefined && Math.abs(height - 100) < 0.5;
        }),
      )
      .toBe(true);
    const before = survivors.map((message) => {
      const node = expectDefined(bubble(message), "initial survivor");
      return { node, row: node.closest<HTMLElement>(".chat-virtual-row")?.dataset.virtualRowKey };
    });
    const preparation = vi.mocked(prepareMessageGroupFrame);
    const boundaryBefore = expectDefined(
      preparation.mock.calls
        .map(([group]) => group)
        .find((group) => group.messages.some(({ message }) => message === survivors[0])),
      "first surviving user group",
    );
    const previousBoundaryId = direction === "older" ? undefined : "reply-fact-4";
    expect(boundaryBefore.replyPreviousMessageId).toBe(previousBoundaryId);
    preparation.mockClear();

    host.fixtureMessages = incoming;
    await host.updateComplete;
    await settleLayout();
    // Fresh prefix/tail nodes are a positive control for the actual replacement.
    await expect.poll(() => incoming.every(visible)).toBe(true);
    const retained = new Set<unknown>(survivors);
    const incomingSources = new Set<unknown>(incoming);
    const prepared = preparation.mock.calls.flatMap(([group]) =>
      group.messages.map((entry) => entry.message),
    );
    expect(prepared.some((message) => incomingSources.has(message) && !retained.has(message))).toBe(
      true,
    );
    const boundaryAfter = expectDefined(
      preparation.mock.calls
        .map(([group]) => group)
        .find((group) => group.messages.some(({ message }) => message === survivors[0])),
      "refreshed first surviving user group",
    );
    expect(boundaryAfter).not.toBe(boundaryBefore);
    expect(boundaryAfter.replyPreviousMessageId).toBe(
      direction === "older" ? "reply-fact-4" : undefined,
    );
    expect(boundaryBefore.replyPreviousMessageId).toBe(previousBoundaryId);
    // Boundary adjacency changes at 5; latest-assistant status changes at 10.
    // The complete interior turn 7–8 keeps every frame dependency unchanged.
    expect(prepared).toContain(survivors[5]);
    const unchanged = new Set<unknown>(survivors.slice(2, 4));
    expect(prepared.filter((message) => unchanged.has(message))).toHaveLength(0);
    for (const [index, message] of survivors.entries()) {
      const node = expectDefined(bubble(message), "replacement survivor");
      expect(node.textContent).toContain(message.content);
      expect(node).toBe(before[index]!.node);
      expect(node.closest<HTMLElement>(".chat-virtual-row")?.dataset.virtualRowKey).toBe(
        before[index]!.row,
      );
    }
  },
);

it.each([30, "estimate", "oversized"] as const)(
  "keeps a measuring predecessor paintable without moving retained content (%s)",
  async (size) => {
    const messages = [
      makeMessage("geometry-question", 1, { role: "user" }),
      ...Array.from({ length: 260 }, (_, index) =>
        makeMessage(`geometry-work-${index}`, index + 2, { phase: "commentary" }),
      ),
      makeMessage("geometry-answer", 262, { phase: "final_answer", stopReason: "stop" }),
    ];
    const offset = 120 + 3 * 480 + 20;
    const { host, viewport, virtualizer } = await mountPane(
      false,
      480,
      undefined,
      offset,
      messages,
    );
    const retained = requireElement(host, '.chat-virtual-row[data-index="4"]');
    expect(host.querySelector('.chat-virtual-row[data-index="2"]')).toBeNull();
    const style = document.createElement("style");
    const estimate = virtualizer.options.estimateSize(2);
    const height = size === "oversized" ? estimate + 2_000 : size === "estimate" ? estimate : size;
    style.textContent = `.geometry-transcript-fixture .chat-virtual-row[data-index="2"] { height: ${height}px; }`;
    host.append(style);
    const before = retained.getBoundingClientRect().top;
    const painted = vi.fn();
    const frame = requestAnimationFrame(painted);
    try {
      scrollReader(viewport, offset - 1);
      await Promise.resolve();
      flush();
      await Promise.resolve();
      flush();
      const predecessor = requireElement(host, '.chat-virtual-row[data-index="2"]');
      const flow = requireElement(host, ".chat-virtual-row:not([data-prepared-row])");
      expect(
        Math.abs(predecessor.getBoundingClientRect().bottom - flow.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(1);
      expect(predecessor.getBoundingClientRect().height).toBe(height);
      expect(getComputedStyle(predecessor).opacity).toBe("1");
      expect(getComputedStyle(predecessor).position).toBe("absolute");
      expect(getComputedStyle(predecessor).clip).toBe("auto");
      expect(predecessor.hasAttribute("inert")).toBe(true);
      expect(requireElement(host, '.chat-virtual-row[data-index="4"]')).toBe(retained);
      expect(painted).not.toHaveBeenCalled();
      expect(viewport.scrollTop).toBe(offset - 1);
      expect(Math.abs(retained.getBoundingClientRect().top - before - 1)).toBeLessThanOrEqual(1);
      await settleLayout();
      expect(
        requireElement(host, '.chat-virtual-row[data-index="2"]').hasAttribute("data-prepared-row"),
      ).toBe(false);
    } finally {
      cancelAnimationFrame(frame);
    }
  },
);

it("admits an incoming row above the reader once it is measured", async () => {
  const { host, viewport } = await mountPane(false, 120, undefined, 500);
  scrollReader(viewport, 499);
  await Promise.resolve();
  flush();
  expect(
    requireElement(host, '.chat-virtual-row[data-index="2"]').hasAttribute("data-prepared-row"),
  ).toBe(true);
  await settleLayout();
  expect(
    requireElement(host, '.chat-virtual-row[data-index="2"]').hasAttribute("data-prepared-row"),
  ).toBe(false);
});

it("keeps the displayed reader still when a predecessor is measured during a pending refresh", async () => {
  const { host, viewport, virtualizer } = await mountPane(false, 120, undefined, 500);
  const style = document.createElement("style");
  style.textContent =
    '.geometry-transcript-fixture .chat-virtual-row[data-index="2"] { height: 98px; }';
  host.append(style);
  scrollReader(viewport, 499);
  await Promise.resolve();
  flush();
  viewport.dispatchEvent(new Event("scrollend"));
  const predecessor = requireElement(host, '.chat-virtual-row[data-index="2"][data-prepared-row]');
  const retained = requireElement(host, '.chat-virtual-row[data-index="4"]');
  const top = retained.getBoundingClientRect().top;
  const offset = viewport.scrollTop;
  const refresh = Promise.withResolvers<void>();
  const pending = action(function* () {
    virtualizer.resizeItem(2, predecessor.getBoundingClientRect().height);
    yield refresh.promise;
  })();
  try {
    await new Promise(requestAnimationFrame);
    expect(Math.abs(retained.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1);
  } finally {
    refresh.resolve();
    await pending;
  }
  await expect
    .poll(
      () =>
        host.querySelector('.chat-virtual-row[data-index="2"]:not([data-prepared-row])') !== null,
    )
    .toBe(true);
  expect(viewport.scrollTop).toBe(offset - 22);
  const settled = requireElement(host, '.chat-virtual-row[data-index="4"]');
  expect(Math.abs(settled.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1);
});

it.each([
  { name: "interior", offset: 100, height: 1600, resize: false, expected: 100 },
  { name: "clamped", offset: 1400, height: 1600, resize: true, expected: 1200 },
  {
    name: "undelivered native offset",
    offset: 100,
    nextOffset: 1400,
    height: 1600,
    resize: true,
    expected: 1200,
  },
  { name: "fractional edge", offset: 1200, height: 1600.25, resize: true, expected: 1200 },
])("measures a shrinking range only near the native end ($name)", (scenario) => {
  const slot = document.body.appendChild(document.createElement("div"));
  const viewport = slot.appendChild(document.createElement("div"));
  viewport.style.cssText = "width: 600px; height: 400px; overflow: auto; overflow-anchor: none";
  const column = viewport.appendChild(document.createElement("div"));
  column.className = "chat-thread-content";
  const content = column.appendChild(document.createElement("div"));
  const changed = vi.fn();
  const layout = new TranscriptLayoutOwner(changed);
  layout.connect(viewport);
  layout.commitRange(content, 2400);
  viewport.scrollTop = scenario.offset;
  layout.commitRange(content, 2200);
  if (scenario.nextOffset !== undefined) {
    viewport.scrollTop = scenario.nextOffset;
  }
  const before = viewport.scrollTop;
  changed.mockClear();
  const { resized, stop } = watchResize(viewport);
  const extentReads = vi.spyOn(viewport, "scrollHeight", "get");
  try {
    layout.commitRange(content, scenario.height);
    expect(extentReads).toHaveBeenCalledTimes(scenario.resize ? 1 : 0);
    expect(resized).toHaveBeenCalledTimes(scenario.resize ? 1 : 0);
    const after = viewport.scrollTop;
    expect(after).toBe(scenario.expected);
    if (scenario.resize) {
      expect(changed).toHaveBeenCalledExactlyOnceWith(before, after);
      expect(resized).toHaveBeenCalledWith(
        expect.objectContaining({
          viewport: expect.objectContaining({ scrollTop: after }),
          ...(after !== before ? { scrollCorrection: { before, after } } : {}),
        }),
      );
    } else {
      expect(changed).not.toHaveBeenCalled();
    }
  } finally {
    extentReads.mockRestore();
    stop();
    layout.disconnect();
    slot.remove();
  }
});

it("retains the accepted history-header space while a touch holds the older row model", async () => {
  const { host, viewport } = await mountPane();
  host.fixtureHistory = true;
  await settleLayout();
  const retained = requireElement(host, ".chat-virtual-row");
  const top = retained.getBoundingClientRect().top;
  const touch = new Touch({ identifier: 1, target: viewport, clientY: 100 });
  viewport.dispatchEvent(
    new TouchEvent("touchstart", { touches: [touch], changedTouches: [touch], bubbles: true }),
  );
  host.fixtureMessages = [
    { role: "assistant", content: "Earlier synthetic message", timestamp: 0 },
    ...host.fixtureMessages,
  ];
  host.fixtureHistory = false;
  await settleLayout();
  expect(host.querySelector(".chat-history-boundary")).toBeNull();
  expect(retained.dataset.index).toBe("0");
  expect(Math.abs(retained.getBoundingClientRect().top - top)).toBeLessThanOrEqual(2);

  viewport.dispatchEvent(
    new TouchEvent("touchend", { touches: [], changedTouches: [touch], bubbles: true }),
  );
  await settleLayout();
  expect(retained.dataset.index).toBe("1");
  expect(Math.abs(retained.getBoundingClientRect().top - top)).toBeLessThanOrEqual(2);
});

it("clears an immediate correction's row shift when the pane disconnects before rows measure", async () => {
  const { host, session, viewport, virtualizer } = await mountPane(false, 120, undefined, 600);
  const margin = virtualizer.options.scrollMargin;
  const edge = viewport.getBoundingClientRect().top;
  const above = expectDefined(
    [...host.querySelectorAll<HTMLElement>(".chat-virtual-row:not([data-prepared-row])")].find(
      (row) => row.getBoundingClientRect().bottom <= edge,
    ),
    "row above",
  );
  above.style.height = `${above.getBoundingClientRect().height + 45}px`;
  await new Promise(requestAnimationFrame);
  session.disconnect();
  expect(session["layout"].rowShift).toBe(0);
  expect(virtualizer.options.scrollMargin).toBe(margin);
});

it("settles a correction held by a stationary touch when the finger lifts", async () => {
  const { host, session, viewport } = await mountPane(false, 120, undefined, 600);
  const rows = [
    ...host.querySelectorAll<HTMLElement>(".chat-virtual-row:not([data-prepared-row])"),
  ];
  const edge = viewport.getBoundingClientRect().top;
  const above = expectDefined(
    rows.find((row) => row.getBoundingClientRect().bottom <= edge),
    "row above",
  );
  const reader = expectDefined(
    rows.find((row) => row.getBoundingClientRect().top >= edge),
    "reader",
  );
  const top = reader.getBoundingClientRect().top;
  const touch = new Touch({ identifier: 1, target: viewport, clientY: 100 });
  viewport.dispatchEvent(
    new TouchEvent("touchstart", { touches: [touch], changedTouches: [touch], bubbles: true }),
  );
  above.style.height = `${above.getBoundingClientRect().height + 45}px`;
  await settleLayout();
  expect(Math.abs(reader.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1);

  viewport.dispatchEvent(
    new TouchEvent("touchend", { touches: [], changedTouches: [touch], bubbles: true }),
  );
  await settleLayout();
  expect(session["renderer"].columnElement?.style.marginTop).toBe("");
  expect(viewport.scrollTop).toBe(645);
  expect(Math.abs(reader.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1);
});

it.each([
  { offset: null, rowHeight: 120, cachedRows: 100, expected: [95, 96, 97, 98, 99] },
  { offset: 3600, rowHeight: 120, cachedRows: 100, expected: [28, 29, 30, 31, 32, 33, 34] },
  { offset: null, rowHeight: 128, cachedRows: 3, expected: [97, 98, 99] },
])(
  "commits the cached initial window with $cachedRows footprints and $rowHeight px rows at $offset",
  async ({ offset, rowHeight, cachedRows, expected }) => {
    const cachedHeight = (key: string) =>
      key.startsWith("row:v1:") && Number(/geometry-row-(\d+):/.exec(key)?.[1]) >= 100 - cachedRows
        ? rowHeight
        : undefined;
    const windows: number[][] = [];
    const observer = new MutationObserver(() => {
      const active = [
        ...document.querySelectorAll<HTMLElement>(".chat-virtual-row:not([data-prepared-row])"),
      ].map((row) => Number(row.dataset.index));
      if (active.length && active.join(",") !== windows.at(-1)?.join(",")) {
        windows.push(active);
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-prepared-row"],
    });
    try {
      const { viewport } = await mountPane(
        offset === null,
        rowHeight,
        {
          read: cachedHeight,
          readRows: () => {
            const layout = expectDefined(pane?.session, "mounted transcript session").layout;
            return Object.fromEntries(
              layout.rows.flatMap((_, index) => {
                const key = layout["rowLayoutKey"](index);
                return key && cachedHeight(key) ? [[key, rowHeight]] : [];
              }),
            );
          },
          write: () => {},
          writeRows: () => {},
          invalidateRow: () => {},
        },
        offset ?? 0,
      );
      expect(
        windows.filter((rows) => rows.length > 0).length,
        JSON.stringify(windows),
      ).toBeLessThanOrEqual(cachedRows === 100 ? 2 : 3);
      if (cachedRows === 3) {
        expect(windows.find((rows) => rows.length > 1)).toEqual([97, 98, 99]);
      }
      expect(windows.at(-1)).toEqual(expected);
      if (offset === null) {
        expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBe(0);
      } else {
        expect(viewport.scrollTop).toBe(offset);
      }
    } finally {
      observer.disconnect();
    }
  },
);

it("keeps measured rows aligned when the cold viewport admits a shorter predecessor", async () => {
  const { host, viewport, virtualizer } = await mountPane(
    true,
    72,
    undefined,
    0,
    geometryMessages(30),
  );
  const incoming = '.chat-virtual-row[data-index="23"]:not([data-prepared-row])';
  expect(host.querySelector(incoming)).toBeNull();
  const retained = requireElement(host, '.chat-virtual-row[data-index="28"]');
  const before = retained.getBoundingClientRect().top;
  const offset = viewport.scrollTop;
  const distance = 72;
  requestAnimationFrame(() => {
    virtualizer.scrollToOffset(offset - distance, { behavior: "instant" });
    viewport.dispatchEvent(new Event("scroll"));
  });
  const firstFrame = await new Promise<number>((resolve) => {
    requestAnimationFrame(() => resolve(retained.getBoundingClientRect().top));
  });
  expect(Math.abs(firstFrame - (before + distance))).toBeLessThanOrEqual(2);
  await expect.poll(() => host.querySelector(incoming)?.getBoundingClientRect().height).toBe(72);
  expect(Math.abs(retained.getBoundingClientRect().top - (before + distance))).toBeLessThanOrEqual(
    2,
  );
});

it.each([120, 360, 1200])(
  "prepares only the tail window while initial %ipx rows settle",
  async (rowHeight) => {
    const mounted = new Map<string, Set<Element>>();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) {
            continue;
          }
          const rows = node.matches(".chat-virtual-row")
            ? [node]
            : node.querySelectorAll(".chat-virtual-row");
          for (const row of rows) {
            const key = row.getAttribute("data-virtual-row-key")!;
            const elements = mounted.get(key) ?? new Set<Element>();
            elements.add(row);
            mounted.set(key, elements);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      const { host, viewport, virtualizer } = await mountPane(true, rowHeight);
      const tail = expectDefined(host.querySelector('[data-index="99"]'), "last transcript row");
      expect([...mounted.values()][0]).toEqual(new Set([tail]));
      expect([...mounted.get(tail.getAttribute("data-virtual-row-key")!)!]).toEqual([tail]);
      expect([...mounted.keys()].some((key) => key.includes("geometry-row-0:"))).toBe(false);
      expect(mounted.size).toBe(host.querySelectorAll(".chat-virtual-row").length);
      expect(
        [...mounted.values()].every((elements) => [...elements].every((row) => row.isConnected)),
      ).toBe(true);
      expect(
        virtualizer.getVirtualItems().reduce((height, row) => height + row.size, 0) +
          Number.parseFloat(getComputedStyle(viewport).paddingBottom),
      ).toBeGreaterThanOrEqual(viewport.clientHeight);
      expect(getComputedStyle(tail).visibility).toBe("visible");
      expect(
        viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      ).toBeLessThanOrEqual(1);
    } finally {
      observer.disconnect();
    }
  },
);

it("keeps a revealed message visible when row measurements arrive after the jump", async () => {
  const { host, viewport, session, virtualizer } = await mountPane(false, 40);
  const measureElement = virtualizer.options.measureElement;
  virtualizer.setOptions({
    ...virtualizer.options,
    measureElement: (element, _entry, instance) => {
      const index = instance.indexFromElement(element);
      return (
        instance.itemSizeCache.get(instance.options.getItemKey(index)) ??
        instance.options.estimateSize(index)
      );
    },
  });
  try {
    expect(session.revealMessage("geometry-row-80")).toBe(true);
    await expect
      .poll(() => host.querySelector('[data-entry-id="geometry-row-80"].chat-bubble--reply-target'))
      .not.toBeNull();
    const original = requireElement(host, '[data-entry-id="geometry-row-80"]');
    const rows = [...virtualizer.elementsCache.values()].filter(
      (row) => row.isConnected && row.dataset.preparedRow !== "true",
    );
    const targetIndex = Number(original.closest(".chat-virtual-row")?.getAttribute("data-index"));
    const preceding = expectDefined(
      rows.find((row) => Number(row.dataset.index) < targetIndex),
      "preceding transcript row",
    );
    const precedingHeight = preceding.getBoundingClientRect().height;
    preceding.style.setProperty("--geometry-row-height", `${precedingHeight + 80}px`);
    expect(preceding.getBoundingClientRect().height).toBeGreaterThan(precedingHeight);
    virtualizer.setOptions({ ...virtualizer.options, measureElement });
    for (const row of rows) {
      virtualizer.resizeItem(Number(row.dataset.index), row.getBoundingClientRect().height);
    }
    await settleLayout();
    expect(requireElement(host, '[data-entry-id="geometry-row-80"]')).toBe(original);
    expect(original.classList.contains("chat-bubble--reply-target")).toBe(true);
    const target = original.getBoundingClientRect();
    const clip = viewport.getBoundingClientRect();
    expect(Math.min(target.bottom, clip.bottom) - Math.max(target.top, clip.top)).toBeGreaterThan(
      0,
    );
  } finally {
    virtualizer.setOptions({ ...virtualizer.options, measureElement });
  }
});

it("keeps a top-clamped reply still when a preceding row grows", async () => {
  const { host, viewport, session } = await mountPane(false, 80);
  const original = requireElement(host, '[data-entry-id="geometry-row-1"]');
  const preceding = requireElement(host, '.chat-virtual-row[data-index="0"]');
  const landedTop = original.getBoundingClientRect().top;
  expect(landedTop - viewport.getBoundingClientRect().top).toBeLessThan(
    viewport.clientTop + (viewport.clientHeight - original.getBoundingClientRect().height) / 2,
  );
  const queued: Array<() => void> = [];
  const queue = vi.spyOn(session.renderer, "queueAfterCommit").mockImplementation((effect) => {
    queued.push(effect);
  });
  try {
    expect(session.revealMessage("geometry-row-1")).toBe(true);
    for (const effect of queued.splice(0)) {
      effect();
    }
    expect(original.classList.contains("chat-bubble--reply-target")).toBe(true);
    expect(viewport.scrollTop).toBe(0);
    preceding.style.setProperty(
      "--geometry-row-height",
      `${preceding.getBoundingClientRect().height + 80}px`,
    );
    for (const effect of queued.splice(0)) {
      effect();
    }
  } finally {
    queue.mockRestore();
  }
  await settleLayout();
  expect(original.getBoundingClientRect().top).toBeCloseTo(landedTop, 1);
});

it("parks retained rows at zero size and restores their resized geometry and nested scroll", async () => {
  const prose = "A retained paragraph wraps to the current conversation width. ".repeat(20);
  const source = [prose, "```text", "wide".repeat(160), "```"].join("\n\n");
  const messages = [
    makeMessage("geometry-question", 1, { role: "user" }),
    ...Array.from({ length: 34 }, (_, index) =>
      makeMessage(`geometry-work-${index}`, index + 2, { phase: "commentary" }),
    ),
    makeMessage("geometry-answer", 36, {
      phase: "final_answer",
      stopReason: "stop",
      content: source,
    }),
    ...geometryMessages(222).map((message, index) =>
      Object.assign({}, message, { timestamp: 400 + index }),
    ),
  ];
  const { host, viewport, session, virtualizer } = await mountPane(
    false,
    120,
    undefined,
    0,
    messages,
  );
  expect(session.revealMessage("geometry-answer")).toBe(true);
  await expect.poll(() => host.querySelector('[data-entry-id="geometry-answer"]')).not.toBeNull();
  const row = expectDefined(
    requireElement(host, '[data-entry-id="geometry-answer"]').closest<HTMLElement>(
      ".chat-virtual-row",
    ),
    "answer virtual row",
  );
  const targetIndex = Number(row.dataset.index);
  for (let index = 0; index < virtualizer.options.count; index++) {
    if (index !== targetIndex) {
      virtualizer.resizeItem(index, 120);
    }
  }
  session.cancelScroll();
  virtualizer.scrollToIndex(targetIndex, { align: "start", behavior: "auto" });
  await settleLayout();
  row.style.setProperty("--geometry-row-height", "auto");
  await settleLayout();
  const key = expectDefined(row.dataset.virtualRowKey, "retained row key");
  const code = requireElement(row, ".code-block-viewport");
  const height = row.getBoundingClientRect().height;
  const extent = viewport.scrollHeight;
  expect(height).toBeGreaterThan(120);
  expect(virtualizer.itemSizeCache.get(key)).toBeCloseTo(height, 1);
  expect(code.scrollWidth - code.clientWidth).toBeGreaterThan(80);
  code.scrollLeft = 37;
  expect(code.scrollLeft).toBe(37);

  const deliveredHeights: number[] = [];
  let parkedReceipt: ResizeObserverEntry | undefined;
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === row) {
        const size = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
        deliveredHeights.push(size);
        if (size === 0) {
          parkedReceipt = entry;
        }
      }
    }
  });
  observer.observe(row, { box: "border-box" });
  try {
    virtualizer.scrollToIndex(targetIndex + 5, { align: "start", behavior: "auto" });
    await expect.poll(() => row.hasAttribute("data-prepared-row")).toBe(true);
    await settleLayout();
    expect(row.isConnected).toBe(true);
    expect(row.getClientRects().length).toBe(CSS.supports("-webkit-nbsp-mode", "space") ? 0 : 1);
    expect(row.getBoundingClientRect().height).toBe(0);
    expect(deliveredHeights).toContain(0);
    expect(virtualizer.itemSizeCache.get(key)).toBeCloseTo(height, 1);
    expect(Math.abs(viewport.scrollHeight - extent)).toBeLessThanOrEqual(1);

    host.style.width = "480px";
    session.syncViewportGeometry();
    await settleLayout();
    expect(row.getBoundingClientRect().height).toBe(0);
    expect(virtualizer.itemSizeCache.get(key)).toBeCloseTo(height, 1);
    expect(Math.abs(viewport.scrollHeight - extent)).toBeLessThanOrEqual(1);

    virtualizer.scrollToIndex(targetIndex, { align: "start", behavior: "auto" });
    await expect.poll(() => row.hasAttribute("data-prepared-row")).toBe(false);
    await settleLayout();
    expect(requireElement(host, `.chat-virtual-row[data-index="${targetIndex}"]`)).toBe(row);
    expect(requireElement(row, ".code-block-viewport")).toBe(code);
    expect(code.scrollLeft).toBe(37);
    const resizedHeight = row.getBoundingClientRect().height;
    expect(resizedHeight).toBeGreaterThan(height);
    expect(virtualizer.itemSizeCache.get(key)).toBeCloseTo(resizedHeight, 1);
    expect(deliveredHeights.some((value) => value > height)).toBe(true);
    expect(Math.abs(viewport.scrollHeight - extent - (resizedHeight - height))).toBeLessThanOrEqual(
      1,
    );
    virtualizer.resizeItem(
      targetIndex,
      virtualizer.options.measureElement(
        row,
        expectDefined(parkedReceipt, "parked zero-size receipt"),
        virtualizer,
      ),
    );
    expect(virtualizer.itemSizeCache.get(key)).toBeCloseTo(resizedHeight, 1);
    row.style.height = "0px";
    await expect.poll(() => virtualizer.itemSizeCache.get(key)).toBe(0);
  } finally {
    observer.disconnect();
  }
});

it("reconciles the streaming end only when native row geometry changes", async () => {
  const { host, viewport, virtualizer } = await mountPane(
    true,
    360,
    undefined,
    0,
    geometryMessages(6),
  );
  host.fixtureStream = "Initial streaming text";
  await settleLayout();
  const tail = requireElement(host, ".chat-virtual-row:not([data-prepared-row]):last-child");
  await expect.poll(() => tail.getBoundingClientRect().height).toBe(360);
  await expect.poll(() => virtualizer.isScrolling).toBe(false);
  await settleLayout();
  expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThanOrEqual(1);
  const keys = () =>
    [...host.querySelectorAll<HTMLElement>(".chat-virtual-row")].map(
      (row) => row.dataset.virtualRowKey,
    );
  const initialKeys = keys();
  const reconcile = vi.spyOn(TranscriptEndAnchor.prototype, "scheduleReconcile");
  for (const text of ["First delta", "Second delta", "Third delta"]) {
    host.fixtureStream = text;
    await settleLayout();
    expect(tail.textContent).toContain(text);
  }
  expect(reconcile).not.toHaveBeenCalled();

  const before = viewport.scrollHeight;
  tail.style.height = `${tail.getBoundingClientRect().height + 12}px`;
  await settleLayout();
  expect(viewport.scrollHeight).toBe(before + 12);
  expect(reconcile).toHaveBeenCalled();
  expect(keys()).toEqual(initialKeys);
  expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThanOrEqual(1);
});

it("commits uncompensated extents while coalescing reader row updates", async () => {
  const { host, session, viewport, virtualizer } = await mountPane(false, 120);
  scrollReader(viewport, 480);
  expect(virtualizer.isScrolling).toBe(true);
  expect(session.isPositionSettled).toBe(true);
  const inner = requireElement(host, ".chat-thread-inner");
  const height = Number.parseFloat(inner.style.height);
  const commit = vi.spyOn(session.layout, "commitRange");
  const notification = vi.spyOn(virtualizer.options, "onChange");
  requireElement(host, '.chat-virtual-row[data-index="6"]').style.height = "180px";
  virtualizer.resizeItem(6, 180);
  requireElement(host, '.chat-virtual-row[data-index="7"]').style.height = "210px";
  virtualizer.resizeItem(7, 210);
  flush();
  await Promise.resolve();
  flush();

  expect(notification.mock.calls).toEqual([
    [virtualizer, false],
    [virtualizer, false],
  ]);
  expect(commit).toHaveBeenCalledWith(inner, height + 150);
  expect(Number.parseFloat(inner.style.height)).toBe(height + 150);
  expect(viewport.scrollTop).toBe(480);

  await nextFrame();
  flush();
  expect(commit).toHaveBeenCalledWith(inner, height + 150);
  expect(Number.parseFloat(inner.style.height)).toBe(height + 150);
  expect(viewport.scrollTop).toBe(480);
});

it.each([
  { name: "uncompensated measurement", offset: 600, rowHeight: 180 },
  { name: "fast scroll measurement", offset: 1800, rowHeight: 120 },
])("defers $name read-back until the next frame", async ({ offset, rowHeight }) => {
  const { host, session, viewport, virtualizer } = await mountPane(false, 120, undefined, 480);
  scrollReader(viewport, 480);
  const inner = requireElement(host, ".chat-thread-inner");
  const height = Number.parseFloat(inner.style.height);
  const row = requireElement(host, '.chat-virtual-row[data-index="6"]');
  const render = vi.spyOn(session["renderer"], "render");
  const paint = vi.fn();
  const frame = requestAnimationFrame(paint);
  try {
    viewport.scrollTop = offset;
    row.style.height = `${rowHeight}px`;
    const entry: ResizeObserverEntry = {
      target: row,
      borderBoxSize: [{ inlineSize: 800, blockSize: rowHeight }],
      contentBoxSize: [{ inlineSize: 800, blockSize: rowHeight }],
      devicePixelContentBoxSize: [],
      contentRect: row.getBoundingClientRect(),
    };
    virtualizer.resizeItem(6, virtualizer.options.measureElement(row, entry, virtualizer));
    expect(virtualizer.scrollOffset).toBe(offset);
    expect(render).not.toHaveBeenCalled();
    await Promise.resolve();
    flush();
    expect(render).not.toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
    await nextFrame();
    flush();
    expect(render).toHaveBeenCalledOnce();
    expect(Number.parseFloat(inner.style.height)).toBe(height + rowHeight - 120);
    expect(viewport.scrollTop).toBe(offset);
    const bounds = viewport.getBoundingClientRect();
    const visible = [...host.querySelectorAll<HTMLElement>(".chat-virtual-row")]
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.bottom > bounds.top && rect.top < bounds.bottom);
    expect(Math.min(...visible.map((rect) => rect.top))).toBeLessThanOrEqual(bounds.top);
    expect(Math.max(...visible.map((rect) => rect.bottom))).toBeGreaterThanOrEqual(bounds.bottom);
  } finally {
    cancelAnimationFrame(frame);
  }
});

it("keeps a pending native jump when outgoing rows resize before paint", async () => {
  let onResize: (() => void) | undefined;
  const observer = new ResizeObserver(() => onResize?.());
  onTestFinished(() => observer.disconnect());
  const { host, viewport } = await mountPane(false, 120, undefined, 480);
  scrollReader(viewport, 480);
  await settleLayout();
  const outgoing = requireElement(host, '.chat-virtual-row[data-index="6"]');
  await new Promise<void>((resolve) => {
    onResize = resolve;
    observer.observe(outgoing, { box: "border-box" });
  });

  const target = 1800;
  const firstPaint = await new Promise<{
    offset: number;
    top: number;
    bottom: number;
    viewportTop: number;
    viewportBottom: number;
  }>((resolve) => {
    onResize = () => {
      onResize = undefined;
      viewport.scrollTop = target;
      requestAnimationFrame(() => {
        const bounds = viewport.getBoundingClientRect();
        const rows = [
          ...host.querySelectorAll<HTMLElement>(".chat-virtual-row:not([data-prepared-row])"),
        ].map((row) => row.getBoundingClientRect());
        resolve({
          offset: viewport.scrollTop,
          top: Math.min(...rows.map((row) => row.top)),
          bottom: Math.max(...rows.map((row) => row.bottom)),
          viewportTop: bounds.top,
          viewportBottom: bounds.bottom,
        });
      });
    };
    outgoing.style.height = "180px";
  });

  expect(firstPaint.offset).toBe(target);
  expect(firstPaint.top).toBeLessThanOrEqual(firstPaint.viewportTop);
  expect(firstPaint.bottom).toBeGreaterThanOrEqual(firstPaint.viewportBottom);
  await settleLayout();
  expect(viewport.scrollTop).toBe(target);
});

it("commits rows before paint when an uncompensated extent shrink clamps the reader", async () => {
  const { host, viewport, virtualizer } = await mountPane(
    false,
    360,
    undefined,
    0,
    geometryMessages(6),
  );
  scrollReader(viewport, viewport.scrollHeight - viewport.clientHeight);
  await settleLayout();
  const last = requireElement(host, '.chat-virtual-row[data-index="5"]');
  last.style.height = "120px";
  virtualizer.resizeItem(5, 120);
  await settleLayout();
  scrollReader(viewport, viewport.scrollHeight - viewport.clientHeight - 200);
  const inner = requireElement(host, ".chat-thread-inner");
  const height = Number.parseFloat(inner.style.height);
  const before = viewport.scrollTop;
  const notification = vi.spyOn(virtualizer.options, "onChange");
  const paint = vi.fn();
  const frame = requestAnimationFrame(paint);
  try {
    requireElement(host, '.chat-virtual-row[data-index="4"]').style.height = "30px";
    virtualizer.resizeItem(4, 30);
    flush();
    await Promise.resolve();
    flush();

    expect(notification).toHaveBeenCalledWith(virtualizer, false);
    expect(Number.parseFloat(inner.style.height)).toBe(height - 330);
    expect(viewport.scrollTop).toBeLessThan(before);
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
    const finalRow = expectDefined(
      virtualizer.getVirtualItems().find((row) => row.index === 5),
      "final virtual row",
    );
    expect(
      Math.abs(
        last.getBoundingClientRect().top -
          inner.getBoundingClientRect().top -
          (finalRow.start - virtualizer.options.scrollMargin),
      ),
    ).toBeLessThanOrEqual(1);
    expect(paint).not.toHaveBeenCalled();
  } finally {
    cancelAnimationFrame(frame);
  }
});

it("holds deferred reader compensation without interrupting native scrolling", async () => {
  const { host, viewport, virtualizer } = await mountPane();
  const style = document.createElement("style");
  style.textContent =
    '.geometry-transcript-fixture .chat-virtual-row[data-index="2"] { height: 150px; }';
  host.append(style);
  scrollReader(viewport, 480);
  expect(virtualizer.isScrolling).toBe(true);
  expect(virtualizer.scrollDirection).toBe("forward");
  await new Promise(requestAnimationFrame);
  const retained = requireElement(host, '.chat-virtual-row[data-index="5"]');
  const top = retained.getBoundingClientRect().top;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + 110);
  const paint = vi.fn();
  const frame = requestAnimationFrame(paint);
  try {
    requireElement(host, '.chat-virtual-row[data-index="6"]').style.height = "180px";
    virtualizer.resizeItem(6, 180);
    virtualizer.resizeItem(2, 150);
    flush();
    await Promise.resolve();
    flush();

    expect(viewport.scrollTop).toBe(480);
    expect(paint).not.toHaveBeenCalled();

    await settleLayout();
    expect(retained.getBoundingClientRect().top).toBe(top);
    await expect.poll(() => virtualizer.isScrolling).toBe(false);
    flush();
    expect(retained.getBoundingClientRect().top).toBe(top);
  } finally {
    cancelAnimationFrame(frame);
  }
});

it("keeps the visible reader through reverse forecasts, row growth, and tail streaming", async () => {
  const slot = document.body.appendChild(document.createElement("div"));
  slot.style.cssText = "height:600px;width:800px";
  const viewport = slot.appendChild(document.createElement("div"));
  viewport.className = "reverse-forecast-fixture";
  viewport.style.cssText = "height:600px;width:800px;overflow:auto;overflow-anchor:none";
  const style = viewport.appendChild(document.createElement("style"));
  style.textContent = `
    .reverse-forecast-fixture .chat-virtual-row { height: 100px; }
    .reverse-forecast-fixture .chat-virtual-row[data-growing] { height: 500px; }
  `;
  const group = (index: number, text = `Reader row ${index}`) =>
    createMessageGroup({ role: "assistant", content: text, timestamp: index }, "assistant");
  let rows: TranscriptRow<ReturnType<typeof group>>[] = Array.from({ length: 256 }, (_, index) => ({
    kind: "item",
    key: `reader:${index}`,
    item: group(index),
    estimatedSize: 100,
    retainDom: true,
    prewarm: true,
    streaming: index === 255,
  }));
  let disposed = false;
  let queued = false;
  const renderRow = (row: (typeof rows)[number]) =>
    row.kind === "item"
      ? new GuardedTranscriptItem([row.item], {
          kind: "group",
          group: row.item,
          options: { showReasoning: false },
        })
      : row.content;
  const draw = () => {
    if (disposed) {
      return;
    }
    const root = host.render(rows, renderRow, null, false);
    if (root.parentElement !== viewport) {
      viewport.append(root);
    }
    host.update();
    flush();
  };
  const host = new ChatSessionVirtualizerHost(
    () => {
      if (!queued) {
        queued = true;
        queueMicrotask(() => {
          queued = false;
          draw();
        });
      }
    },
    24_000,
    undefined,
    { canFollowEnd: () => false },
  );
  let frame: number | undefined;
  onTestFinished(() => {
    disposed = true;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
    host.dispose();
    slot.remove();
  });
  host.layout.configureRows(threadProps("reverse-forecast"), "gutter", false);
  host.connect();
  draw();
  await expect.poll(() => host.initialRange.pending).toBe(false);
  for (const offset of [24_000, 18_000, 12_050]) {
    scrollReader(viewport, offset);
    await nextFrame();
  }
  const first = requireElement(viewport, ".chat-virtual-row:not([data-prepared-row])");
  const firstIndex = Number(first.dataset.index);
  const readingLine = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  const anchor = expectDefined(
    [...viewport.querySelectorAll<HTMLElement>(".chat-bubble")].find((bubble) => {
      const row = bubble.closest<HTMLElement>(".chat-virtual-row");
      const rect = bubble.getBoundingClientRect();
      return (
        row &&
        Number(row.dataset.index) > firstIndex &&
        rect.bottom > readingLine &&
        rect.top < viewport.getBoundingClientRect().bottom
      );
    }),
    "visible reader below the growing row",
  );
  const anchorRow = expectDefined(anchor.closest<HTMLElement>(".chat-virtual-row"), "anchor row");
  const key = anchorRow.dataset.virtualRowKey;
  const top = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  const samples: Array<{
    key: string | undefined;
    connected: boolean;
    top: number;
    offset: number;
    column: string;
  }> = [];
  const forecasts = new Set<number>();
  const sample = () => {
    samples.push({
      key: anchorRow.dataset.virtualRowKey,
      connected: anchor.isConnected,
      top: anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      offset: viewport.scrollTop,
      column: host.renderer.columnElement?.style.marginTop ?? "",
    });
    if (Math.abs(Number(first.dataset.rowSize) - 500) < 1) {
      for (const row of viewport.querySelectorAll<HTMLElement>(
        "[data-preparing-row][data-prepared-row]",
      )) {
        forecasts.add(Number(row.dataset.index));
      }
    }
    frame = requestAnimationFrame(sample);
  };
  sample();
  first.dataset.growing = "true";
  for (const text of ["First tail update", "Second tail update"]) {
    rows = rows.map((row, index) =>
      row.kind === "item" && index === 255 ? { ...row, item: group(index, text) } : row,
    );
    draw();
    await nextFrame();
  }
  await expect.poll(() => Number(first.dataset.rowSize)).toBeCloseTo(500, 0);
  await expect.poll(() => forecasts.size).toBeGreaterThan(0);
  await nextFrame();
  await nextFrame();
  cancelAnimationFrame(frame!);
  frame = undefined;
  expect(samples.length).toBeGreaterThan(2);
  expect(
    samples.every((entry) => entry.connected && entry.key === key),
    JSON.stringify(samples),
  ).toBe(true);
  expect(
    Math.max(...samples.map((entry) => Math.abs(entry.top - top))),
    JSON.stringify(samples),
  ).toBeLessThanOrEqual(2);
  expect(Math.max(...forecasts)).toBeLessThan(firstIndex);
  expect(host.scrollToEnd({ source: "manual", behavior: "instant" })).toBe(true);
  await expect
    .poll(() => {
      const tail = viewport.querySelector<HTMLElement>('[data-index="255"]');
      if (!tail) {
        return false;
      }
      const bounds = tail.getBoundingClientRect();
      const visible = viewport.getBoundingClientRect();
      return bounds.height > 0 && bounds.bottom > visible.top && bounds.top < visible.bottom;
    })
    .toBe(true);
  await expect
    .poll(() => viewport.querySelector('[data-index="255"]')?.textContent)
    .toContain("Second tail update");
});

it.each(["pending", "committed"] as const)(
  "commits a non-sync measurement before paint from a %s transcript update",
  async (phase) => {
    const { host, session, virtualizer } = await mountPane();
    const notification = vi.spyOn(virtualizer.options, "onChange");
    const updates = vi.spyOn(host, "render");
    const paint = vi.fn();
    const frame = requestAnimationFrame(paint);
    const measure = () => virtualizer.resizeItem(0, 180);
    if (phase === "committed") {
      session["renderer"].afterCommit(measure);
    }
    host.style.width = "780px";
    session.syncViewportGeometry();
    notification.mockClear();
    if (phase === "pending") {
      measure();
    }
    try {
      await host.updateComplete;
      flush();
      await Promise.resolve();
      flush();
      expect(notification).toHaveBeenCalledExactlyOnceWith(virtualizer, false);
      expect(updates).not.toHaveBeenCalled();
      expect(
        Number.parseFloat(requireElement(host, ".chat-thread-inner").style.height),
      ).toBeCloseTo(12060, 6);
      expect(paint).not.toHaveBeenCalled();
    } finally {
      cancelAnimationFrame(frame);
    }
  },
);

it.each([
  { scale: 1, boxSizing: "border-box", width: 620.25, height: 460.5 },
  { scale: 0.8, boxSizing: "border-box", width: 620.25, height: 460.5 },
  { scale: 0.8, boxSizing: "content-box", width: 626.25, height: 506.5 },
  { scale: 1, boxSizing: "border-box", slotWidth: 1001.5, width: 1001.5, height: 460.5 },
])(
  "consumes the unscaled $boxSizing rect once at scale $scale and publishes its native clamp",
  async ({ scale, boxSizing, slotWidth = 620.25, width, height }) => {
    const { host, session, viewport, slot } = await mountPane();
    viewport.scrollTop = viewport.scrollHeight;
    const before = viewport.scrollTop;
    const { resized, stop } = watchResize(viewport);
    const mutations = new MutationObserver(() => {});
    mutations.observe(viewport, { attributes: true, attributeFilter: ["style"] });
    const observed: Array<{ width: number; height: number }> = [];
    const observer = new ResizeObserver(([entry]) => {
      const size = expectDefined(entry?.borderBoxSize[0], "viewport border box");
      observed.push({ width: size.inlineSize, height: size.blockSize });
    });
    observer.observe(viewport, { box: "border-box" });
    const updates = vi.spyOn(host, "render");
    try {
      slot.style.cssText = `box-sizing: ${boxSizing}; width: ${slotWidth}px; height: 460.5px; flex: none; padding: 20px 0; border: 3px solid transparent; transform: scale(${scale})`;
      session.layout.sync();
      expect(viewport.style.width).toBe(`${width}px`);
      expect(viewport.style.height).toBe(`${height}px`);
      expect(viewport.scrollTop).toBeLessThan(before);
      expect(resized).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ scrollCorrection: { before, after: viewport.scrollTop } }),
      );
      expect(mutations.takeRecords().length).toBeGreaterThan(0);
      session.layout.sync();
      expect(mutations.takeRecords()).toEqual([]);
      expect(resized).toHaveBeenCalledTimes(1);
      session.syncViewportGeometry();
      const rect = { width: Math.round(width), height: Math.round(height) };
      expect(session["virtualizer"].scrollRect).toEqual(rect);
      await host.updateComplete;
      expect(updates).not.toHaveBeenCalled();
      await settleLayout();
      expect(observed).toEqual([{ width, height }]);
      expect(session["virtualizer"].scrollRect).toEqual(rect);
      expect(updates).not.toHaveBeenCalled();
    } finally {
      observer.disconnect();
      mutations.disconnect();
      stop();
    }
  },
);

it("synchronizes padding changes even when the viewport's outer rect stays the same", async () => {
  const { session, viewport, slot, virtualizer } = await mountPane();
  const rect = virtualizer.scrollRect;
  expect(virtualizer.options.scrollMargin).toBe(20);
  slot.style.paddingTop = "24px";
  session.syncViewportGeometry();
  expect(viewport.style.paddingTop).toBe("24px");
  expect(virtualizer.scrollRect).toEqual(rect);
  expect(virtualizer.options.scrollMargin).toBe(24);
  expect(virtualizer.getVirtualItems()[0]?.start).toBe(24);
});

it("retains measured viewport geometry while its slot is hidden", async () => {
  const { session, viewport, slot } = await mountPane();
  const before = viewport.style.cssText;
  const rect = session["virtualizer"].scrollRect;
  slot.style.display = "none";
  slot.style.width = "620px";
  slot.style.height = "500px";
  session.syncViewportGeometry();
  expect(viewport.style.cssText).toBe(before);
  expect(session["virtualizer"].scrollRect).toBe(rect);
  slot.style.display = "";
  session.syncViewportGeometry();
  expect(session["virtualizer"].scrollRect).toEqual({ width: 620, height: 500 });
});
