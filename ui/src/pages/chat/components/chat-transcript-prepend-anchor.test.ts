/* @vitest-environment jsdom */
import { Virtualizer } from "@tanstack/virtual-core";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import {
  isTranscriptProgrammaticScroll,
  observeTranscriptOffset,
  scrollTranscriptOffset,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import { TranscriptPrependAnchor } from "./chat-transcript-prepend-anchor.ts";

const rect = (top: number, height: number) => new DOMRect(0, top, 800, height);
const measuredRows = () => true;
const unmeasuredRows = () => false;

function fixture(scrollHeight = 1600) {
  const scroller = document.body.appendChild(document.createElement("div"));
  scroller.getBoundingClientRect = () => rect(100, 500);
  Object.defineProperties(scroller, {
    clientHeight: { value: 500 },
    scrollHeight: { configurable: true, value: scrollHeight },
  });
  scroller.innerHTML =
    '<div class="chat-virtual-row" data-index="4"><div class="chat-bubble" data-message-id="visible"></div></div>';
  const row = scroller.firstElementChild as HTMLElement;
  const bubble = row.firstElementChild as HTMLElement;
  const messageElements = new Map([["visible", bubble]]);
  const measureRows = vi.fn(() => false);
  bubble.getBoundingClientRect = () => rect(90, 180);
  const virtualizer = {
    scrollElement: scroller,
    cancelScroll: vi.fn(),
    scrollToOffset: vi.fn((offset: number) => {
      scroller.scrollTop = Math.max(0, Math.min(offset, scrollHeight - scroller.clientHeight));
    }),
    scrollOffset: 200,
  };
  return {
    scroller,
    row,
    bubble,
    virtualizer,
    instance: virtualizer as unknown as Virtualizer<HTMLDivElement, HTMLElement>,
    messageElements,
    measureRows,
    anchor: new TranscriptPrependAnchor(messageElements, vi.fn(), measureRows),
  };
}

const messages = (...ids: string[]) => new Set(ids);
afterEach(() => document.body.replaceChildren());

it("preserves an observed reader scroll after successive prepend corrections", () => {
  const seed = 207160;
  let random = seed;
  const next = (limit: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return Math.floor((random / 2 ** 32) * limit);
  };

  vi.useFakeTimers();
  try {
    for (let sample = 0; sample < 24; sample++) {
      const start = 120 + next(600);
      // Cover rounding in both directions, without depending on half-pixel ties.
      const fraction = (1 + next(3)) / 8 + (sample % 2) / 2;
      const first = 24 + next(80);
      const second = 24 + next(80) + fraction;
      const readerDelta = fraction < 0.5 ? 1 : -1;
      const input = JSON.stringify({ seed, sample, start, first, second, readerDelta });
      const { scroller, bubble, anchor } = fixture();
      scroller.scrollTop = start;
      let contentTop = start + 90;
      bubble.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
      const offsetState = new TranscriptOffsetState();
      const offsetHost = { layout: new TranscriptLayoutOwner(() => {}), contentElement: null };
      Object.defineProperty(scroller, "scrollTo", {
        value: ({ top }: ScrollToOptions) => {
          scroller.scrollTop = Math.round(top ?? 0);
        },
      });
      const instance = new Virtualizer<HTMLDivElement, HTMLElement>({
        count: 1,
        estimateSize: () => scroller.scrollHeight,
        initialOffset: start,
        getScrollElement: () => scroller,
        observeElementRect: (_, callback) => callback({ width: 800, height: 500 }),
        observeElementOffset: (virtualizer, callback) =>
          observeTranscriptOffset(
            {
              state: offsetState,
              getScrollElement: () => scroller,
              prependAnchor: anchor,
              endAnchor: new TranscriptEndAnchor(() => {}),
              canFollowEnd: () => false,
              isProgrammaticScroll: () => isTranscriptProgrammaticScroll(offsetState, scroller),
              isMaintenanceScroll: () => false,
              cancelScroll: virtualizer.cancelScroll,
              onLayoutCorrection: () => {},
              invalidate: () => {},
              onOffset: () => {},
              onReaderScroll: () => {},
              onComposerLayout: () => {},
            },
            virtualizer,
            callback,
          ),
        scrollToFn: (...args) => scrollTranscriptOffset(offsetState, offsetHost, 0, ...args),
      });
      const { _didMount: mountVirtualizer, _willUpdate: updateVirtualizer } = instance;
      const dispose = mountVirtualizer();
      try {
        updateVirtualizer();
        anchor.messageKeys = messages("visible");
        anchor.capture(scroller, false);
        let landed = start;
        for (const [id, growth] of [
          ["older", first],
          ["oldest", second],
        ] as const) {
          anchor.messageKeys = messages(id, ...anchor.messageKeys.keys());
          anchor.capture(scroller, false);
          contentTop += growth;
          anchor.update(instance, measuredRows);
          // The host reads its instant correction before the browser delivers a scroll event.
          offsetState.syncNativeOffset?.();
          landed += Math.round(growth);
          expect(scroller.scrollTop, input).toBe(landed);
          if (id === "older") {
            vi.advanceTimersToNextFrame();
          }
        }

        // A continuing native gesture can deliver another pixel before the next paint.
        const readerOffset = landed + readerDelta;
        scroller.scrollTop = readerOffset;
        scroller.dispatchEvent(new Event("scroll"));
        vi.advanceTimersToNextFrame();
        expect(scroller.scrollTop, input).toBe(readerOffset);
      } finally {
        dispose();
        scroller.remove();
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

it("retains the reader without admitting a pending history prepend", () => {
  const { scroller, bubble, instance, anchor } = fixture();
  scroller.scrollTop = 200;
  let contentTop = 290;
  bubble.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("older", "visible");

  anchor.retainReader(scroller);
  expect(anchor.hasPrepend).toBe(true);
  expect(scroller.scrollTop).toBe(200);

  // Only the admitted projection retires the prepend; its new flow keeps the saved reader.
  anchor.capture(scroller, false);
  expect(anchor.hasPrepend).toBe(false);
  contentTop += 40;
  anchor.update(instance, unmeasuredRows);
  expect(scroller.scrollTop).toBe(240);
  expect(bubble.getBoundingClientRect().top).toBe(90);
});

it("keeps a newer scroll when a fractional prepend correction has already landed", async () => {
  const { scroller, bubble, anchor } = fixture();
  const instance = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 1,
    estimateSize: () => scroller.scrollHeight,
    getScrollElement: () => scroller,
    observeElementRect: vi.fn(),
    observeElementOffset: vi.fn(),
    scrollToFn: (offset) => {
      scroller.scrollTop = Math.round(offset);
    },
  });
  instance.scrollElement = scroller;
  instance.targetWindow = window;
  scroller.scrollTop = 200;
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("older", "visible");
  anchor.capture(scroller, false);
  bubble.getBoundingClientRect = () => rect(130.375, 180);
  anchor.update(instance, measuredRows);
  expect(scroller.scrollTop).toBe(240);

  // The virtualizer has observed the rounded position, but not the reader's next scroll event.
  instance.scrollOffset = scroller.scrollTop;
  scroller.scrollTop -= 24;
  await new Promise(requestAnimationFrame);
  expect(scroller.scrollTop).toBe(216);
});

it("restores a committed reader while measurements settle without requesting idle commits", () => {
  const { scroller, bubble, instance, anchor } = fixture();
  scroller.scrollTop = 200;
  let contentTop = 290;
  bubble.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  anchor.retainReader(scroller);

  contentTop += 40;
  expect(anchor.update(instance, unmeasuredRows)).toBe(false);
  expect(scroller.scrollTop).toBe(200);
  expect(anchor.update(instance, unmeasuredRows, true)).toBe(true);
  expect(scroller.scrollTop).toBe(240);
  expect(bubble.getBoundingClientRect().top).toBe(90);
  const idleCommits = Array.from({ length: 2 }, () =>
    anchor.update(instance, unmeasuredRows, true),
  );
  expect(idleCommits).toEqual([false, false]);
  expect(anchor.messageKey).toBe("visible");

  contentTop += 10;
  expect(anchor.update(instance, unmeasuredRows, true)).toBe(true);
  expect(scroller.scrollTop).toBe(250);
  expect(bubble.getBoundingClientRect().top).toBe(90);
  const settledCommits = Array.from({ length: 3 }, () =>
    anchor.update(instance, measuredRows, true),
  );
  expect(settledCommits).toEqual([true, true, false]);
  expect(anchor.messageKey).toBeNull();
});

it("stops requesting commits when a reachable scroll correction makes no progress", () => {
  const { scroller, bubble, virtualizer, instance, anchor } = fixture();
  scroller.scrollTop = 200;
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("older", "visible");
  anchor.capture(scroller, false);
  bubble.getBoundingClientRect = () => rect(130, 180);
  // Model a native scroll command ignored until layout is available.
  virtualizer.scrollToOffset.mockImplementation(() => {});

  const commits = Array.from({ length: 3 }, () => anchor.update(instance, measuredRows));
  expect(commits).toEqual([true, true, false]);
  expect(anchor.messageKey).toBeNull();
  expect(scroller.scrollTop).toBe(200);
});

it.each([true, false])(
  "preserves only an existing end anchor through measured prepend correction (%s)",
  (following) => {
    const { scroller, bubble, instance, messageElements } = fixture();
    const endAnchor = new TranscriptEndAnchor(() => {});
    const anchor = new TranscriptPrependAnchor(
      messageElements,
      (before, after) => endAnchor.recordLayoutCorrection(before, after),
      () => false,
    );
    let height = 1600;
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    scroller.scrollTop = 1100;
    bubble.getBoundingClientRect = () => rect(1190 - scroller.scrollTop, 180);
    anchor.messageKeys = messages("visible");
    anchor.capture(scroller, false);
    anchor.messageKeys = messages("older", "visible");
    anchor.capture(scroller, false);
    if (following) {
      endAnchor.capture(scroller);
    }

    // A shrinking range clamps the old end; a later measured prepend restores its message.
    height = 1583;
    scroller.scrollTop = 1083;
    endAnchor.recordLayoutCorrection(1100, 1083);
    height = 1631;
    anchor.update(instance, measuredRows);
    expect(scroller.scrollTop).toBe(1100);
    const follow = vi.fn();
    endAnchor.reconcile(scroller, true, false, follow);
    expect(follow).toHaveBeenCalledTimes(following ? 1 : 0);
  },
);

it("preserves a partially visible retained message rather than overscan across measurement and DOM replacement", () => {
  const { scroller, row, bubble, messageElements, virtualizer, instance, anchor } = fixture();
  const overscan = document.createElement("div");
  overscan.className = "chat-bubble";
  overscan.dataset.messageId = "above";
  overscan.getBoundingClientRect = () => rect(-200, 100);
  row.prepend(overscan);
  messageElements.set("above", overscan);
  const prepared = document.createElement("div");
  prepared.className = "chat-virtual-row";
  prepared.dataset.preparedRow = "true";
  const cached = document.createElement("div");
  cached.dataset.messageId = "cached";
  cached.getBoundingClientRect = () => {
    throw new Error("Prepend must not force layout of a prepared offscreen row");
  };
  prepared.append(cached);
  scroller.prepend(prepared);
  messageElements.set("cached", cached);
  anchor.messageKeys = messages("above", "visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("above", "visible", "peer");
  anchor.capture(scroller, false, true);
  scroller.scrollTop = 200;
  bubble.getBoundingClientRect = () => rect(130, 180);
  expect(anchor.update(instance, unmeasuredRows)).toBe(false);
  expect(scroller.scrollTop).toBe(200);
  bubble.getBoundingClientRect = () => rect(90, 180);
  expect(anchor.update(instance, measuredRows)).toBe(true);
  expect(scroller.scrollTop).toBe(200);
  const committed = bubble.cloneNode() as HTMLElement;
  let contentTop = 590;
  committed.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
  bubble.replaceWith(committed);
  messageElements.set("visible", committed);
  expect(anchor.update(instance, measuredRows)).toBe(true);
  expect(scroller.scrollTop).toBe(500);
  expect(virtualizer.scrollOffset).toBe(200);
  expect(virtualizer.scrollToOffset).toHaveBeenCalledWith(500, { behavior: "instant" });
  // The first correction can mount more rows above the reader on the next commit.
  contentTop += 80;
  expect(anchor.update(instance, measuredRows)).toBe(true);
  expect(scroller.scrollTop).toBe(580);
  expect(anchor.update(instance, measuredRows)).toBe(true);
  expect(anchor.update(instance, measuredRows)).toBe(false);
});

it("anchors the first visible current message in DOM order after later refs prepend", () => {
  const { scroller, row, messageElements, anchor, instance } = fixture();
  const first = document.createElement("div");
  first.className = "chat-bubble";
  first.dataset.messageId = "acknowledged";
  let top = 110;
  first.getBoundingClientRect = () => rect(top, 80);
  row.prepend(first);
  messageElements.set("optimistic", first);
  const outside = document.createElement("div");
  scroller.before(outside);
  outside.dataset.messageId = "outside";
  outside.getBoundingClientRect = () => rect(100, 80);
  messageElements.set("outside", outside);
  anchor.messageKeys = messages("outside", "acknowledged", "visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("older", "outside", "acknowledged", "visible");
  anchor.capture(scroller, false);
  expect(anchor.messageKey).toBe("acknowledged");
  scroller.scrollTop = 200;
  top = 150;
  anchor.update(instance, measuredRows);
  expect(scroller.scrollTop).toBe(240);
});

it.each<[string, string[], string[], boolean, number?, number?, boolean?]>([
  ["start boundary", ["visible"], ["older", "visible"], true, 0, 50],
  ["end boundary", ["visible"], ["older", "visible"], true, 1100, 130],
  ["stable bubble", ["visible"], ["older", "visible"], true, 200, 90],
  ["removed bubble", ["visible"], ["older", "visible"], true, 200, 90, true],
  ["startup", [], ["visible"], false],
  ["append", ["visible"], ["visible", "new"], false],
  ["replacement", ["visible"], ["replacement"], false],
  ["trimming", ["removed", "visible"], ["visible"], false],
])(
  "settles %s without a scroll write",
  (_name, previous, next, restoring, offset = 200, top = 90, removed = false) => {
    const { scroller, bubble, instance, anchor } = fixture();
    anchor.messageKeys = messages(...previous);
    anchor.capture(scroller, false);
    anchor.messageKeys = messages(...next);
    anchor.capture(scroller, false);
    scroller.scrollTop = offset;
    bubble.getBoundingClientRect = () => rect(top, 180);
    expect(anchor.update(instance, measuredRows)).toBe(restoring);
    if (removed) {
      bubble.remove();
    }
    expect(anchor.update(instance, measuredRows)).toBe(restoring);
    expect(anchor.messageKey).toBeNull();
    expect(scroller.scrollTop).toBe(offset);
    expect(anchor.update(instance, measuredRows)).toBe(false);
  },
);

it("retires a reader anchor when an explicit scroll command replaces it", () => {
  const { scroller, instance, anchor } = fixture();
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("older", "visible");
  anchor.capture(scroller, false);
  expect(anchor.messageKey).toBe("visible");

  anchor.messageKeys = messages("older", "visible", "sent");
  anchor.capture(scroller, true, true);
  expect(anchor.messageKey).toBeNull();
  expect(anchor.update(instance, measuredRows)).toBe(false);
});

it("keeps the original reader target when another projection commits before restoration", () => {
  const { scroller, bubble, instance, anchor, measureRows } = fixture();
  let contentTop = 290;
  bubble.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
  anchor.messageKeys = messages("visible");
  anchor.capture(scroller, false);
  scroller.scrollTop = 200;
  anchor.messageKeys = messages("visible", "peer-one");
  anchor.capture(scroller, false, true);
  anchor.update(instance, measuredRows);
  expect(measureRows).not.toHaveBeenCalled();
  contentTop += 30;
  anchor.messageKeys = messages("older", "visible", "peer-one", "peer-two");
  anchor.capture(scroller, false, true);
  anchor.update(instance, unmeasuredRows);
  contentTop += 30;
  anchor.messageKeys = messages("older", "visible", "peer-one", "peer-two", "peer-three");
  anchor.capture(scroller, false, true);
  anchor.update(instance, unmeasuredRows);
  expect(scroller.scrollTop).toBe(260);
  expect(bubble.getBoundingClientRect().top).toBe(90);
  expect(measureRows).toHaveBeenCalledTimes(2);
});

it("restores the saved search position after the empty viewport resets its offset", () => {
  const { scroller, bubble, instance, anchor } = fixture();
  scroller.scrollTop = 200;
  bubble.getBoundingClientRect = () => rect(290 - scroller.scrollTop, 180);
  anchor.commitRows(new Map([["visible", "row"]]));
  anchor.project(
    messages(),
    { messages: [], showToolCalls: false, search: { query: "missing", empty: true } },
    scroller,
    false,
  );
  anchor.project(messages("visible"), undefined, null, false);
  anchor.commitSearchReturn(vi.fn());

  // Replacing the search results resets the viewport before the saved row is restored.
  scroller.scrollTop = 0;
  anchor.moveWithReader(-200);
  anchor.update(instance, measuredRows);
  expect(scroller.scrollTop).toBe(200);
  expect(bubble.getBoundingClientRect().top).toBe(90);
});

const wheelOrderings = ["event-first", "capture-first", "move-first", "idle-first"] as const;
it.each(wheelOrderings)("keeps wheel movement (%s)", (order) => {
  const syncFirst = order !== "event-first";
  if (syncFirst) {
    vi.useFakeTimers();
  }
  const { scroller, bubble, anchor } = fixture(2000);
  let headerGrowth = 0;
  bubble.getBoundingClientRect = () => rect(290 + headerGrowth - scroller.scrollTop, 180);
  const owner = {
    state: new TranscriptOffsetState(),
    getScrollElement: () => scroller,
    prependAnchor: anchor,
    endAnchor: new TranscriptEndAnchor(() => {}),
    canFollowEnd: () => true,
    isProgrammaticScroll: () => false,
    isMaintenanceScroll: () => false,
    cancelScroll: () => anchor.clear(),
    onLayoutCorrection: vi.fn(),
    invalidate: vi.fn(),
    onOffset: vi.fn(() => false),
    onReaderScroll: vi.fn(),
    onComposerLayout: vi.fn(),
  };
  const instance = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 1,
    estimateSize: () => 2000,
    initialOffset: 200,
    getScrollElement: () => scroller,
    observeElementRect: (_, callback) => {
      callback({ width: 800, height: 500 });
    },
    observeElementOffset: (virtualizer, callback) =>
      observeTranscriptOffset(owner, virtualizer, callback),
    scrollToFn: (offset) => {
      scroller.scrollTop = offset;
    },
  });
  const { _didMount: mountVirtualizer, _willUpdate: updateVirtualizer } = instance;
  const dispose = mountVirtualizer();
  updateVirtualizer();
  scroller.dispatchEvent(new Event("scroll"));
  try {
    if (syncFirst && order !== "idle-first") {
      vi.advanceTimersByTime(1_000);
      expect(instance.isScrolling).toBe(false);
    }
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: syncFirst ? -24 : -40 }));
    if (order === "move-first") {
      scroller.scrollTop = 176;
    }
    anchor.messageKeys = messages("visible");
    anchor.capture(scroller, false, true);
    anchor.update(instance, measuredRows);
    if (syncFirst) {
      // Committed position reconciliation can read the viewport before its scroll event.
      scroller.scrollTop = 176;
      if (order === "idle-first") {
        expect(instance.isScrolling).toBe(true);
        vi.advanceTimersByTime(1_000);
        expect(instance.isScrolling).toBe(false);
      } else {
        owner.state.syncNativeOffset?.();
      }
    } else {
      headerGrowth = 30;
      scroller.scrollTop = 160;
      scroller.dispatchEvent(new Event("scroll"));
    }
    anchor.update(instance, measuredRows);
    expect(scroller.scrollTop).toBe(syncFirst ? 176 : 190);
    expect(bubble.getBoundingClientRect().top).toBe(syncFirst ? 114 : 130);
  } finally {
    dispose();
    if (syncFirst) {
      vi.useRealTimers();
    }
  }
});

it("measures a retired prefix before restoring an unmeasured retained reader", () => {
  const { scroller, bubble, virtualizer, instance, anchor, measureRows } = fixture(4000);
  let contentTop = 290;
  bubble.getBoundingClientRect = () => rect(contentTop - scroller.scrollTop, 180);
  scroller.scrollTop = 200;
  anchor.messageKeys = messages("retired", "visible");
  anchor.capture(scroller, false);
  anchor.messageKeys = messages("visible", "newer");
  expect(anchor.hasPrepend).toBe(false);
  anchor.capture(scroller, false, true);
  // A cached virtual rebase can move the retained bubble before native row delivery.
  contentTop += 973;
  const ready = vi.fn(unmeasuredRows);
  expect(anchor.update(instance, ready)).toBe(true);
  expect(measureRows).toHaveBeenCalledTimes(1);
  expect(ready).not.toHaveBeenCalled();
  expect(bubble.getBoundingClientRect().top).toBe(90);
  expect(scroller.scrollTop).toBe(1173);
  expect(anchor.update(instance, ready)).toBe(true);
  expect(anchor.messageKey).toBeNull();
  expect(anchor.update(instance, measuredRows)).toBe(false);
  expect(virtualizer.scrollToOffset).toHaveBeenCalledTimes(1);
});

it("restores the same message offset after its cached window and row geometry change", () => {
  const { scroller, bubble, messageElements, instance, measureRows } = fixture(2400);
  let contentTop = 275;
  let viewportTop = 100;
  scroller.getBoundingClientRect = () => rect(viewportTop, 500);
  bubble.getBoundingClientRect = () =>
    rect(viewportTop - 100 + contentTop - scroller.scrollTop, 180);
  scroller.scrollTop = 200;
  const original = new TranscriptPrependAnchor(messageElements, vi.fn(), measureRows);
  original.messageKeys = messages("visible");
  const bookmark = original.bookmark(scroller)!;
  expect(bookmark.offset).toBe(-25);
  // A fresh owner sees a relocated viewport and different preceding height.
  viewportTop = 240;
  contentTop = 900;
  scroller.scrollTop = 420;
  const restored = new TranscriptPrependAnchor(messageElements, vi.fn(), measureRows);
  restored.messageKeys = messages("visible");
  restored.restoreBookmark(bookmark);
  expect(restored.update(instance, unmeasuredRows)).toBe(false);
  expect(restored.messageKey).toBe("visible");
  expect(scroller.scrollTop).toBe(420);
  expect(restored.update(instance, measuredRows)).toBe(true);
  expect(restored.update(instance, measuredRows)).toBe(true);
  expect(restored.messageKey).toBeNull();
  expect(measureRows).not.toHaveBeenCalled();
  expect(scroller.scrollTop).toBe(825);
  expect(bubble.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBe(-25);
});
