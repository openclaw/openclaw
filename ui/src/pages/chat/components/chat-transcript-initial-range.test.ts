import { defaultRangeExtractor, Virtualizer } from "@tanstack/virtual-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { TranscriptInitialRange } from "./chat-transcript-initial-range.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { extractTranscriptRange } from "./chat-transcript-range.ts";

afterEach(() => vi.unstubAllGlobals());

function mockAnimationFrames() {
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return {
    pending: () => frames.size,
    paint: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(16 * nextFrame));
    },
  };
}

type RangeVirtualizer = Virtualizer<HTMLDivElement, HTMLElement>;

function rangeVirtualizer(
  estimate: number,
  options: Pick<RangeVirtualizer["options"], "count"> & Partial<RangeVirtualizer["options"]>,
) {
  return new Virtualizer<HTMLDivElement, HTMLElement>({
    getScrollElement: () => null,
    estimateSize: () => estimate,
    scrollToFn: () => {},
    observeElementRect: () => () => {},
    observeElementOffset: () => () => {},
    ...options,
  });
}

function initialRange(
  virtualizer: RangeVirtualizer,
  measured: () => boolean,
  presented = () => true,
) {
  return new TranscriptInitialRange(
    0,
    () => virtualizer,
    defaultRangeExtractor,
    () => {},
    () => 0,
    presented,
    queueMicrotask,
    () => false,
    measured,
  );
}

const ROW = 40;
const VIEWPORT = 400;

function mountedRange(options: { focusedRow?: string } = {}) {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => void vi.restoreAllMocks());
  const animation = mockAnimationFrames();
  const rows = Array.from({ length: 400 }, (_, index) => ({
    kind: "item" as const,
    key: String(index),
    item: index,
  }));
  const invalidate = vi.fn();
  const virtualizer = rangeVirtualizer(ROW, {
    count: rows.length,
    initialRect: { width: 800, height: VIEWPORT },
    initialOffset: 200 * ROW,
    getItemKey: String,
  });
  const range = new TranscriptInitialRange(
    0,
    () => virtualizer,
    (window, indexes) => extractTranscriptRange(window, indexes, [options.focusedRow ?? null]),
    invalidate,
    () => 0,
    () => true,
    queueMicrotask,
    () => false,
    () => true,
  );
  onTestFinished(() => range.disconnect());
  range.updateRows(rows);
  range.acceptRows(rows);
  virtualizer.setOptions({
    ...virtualizer.options,
    rangeExtractor: (window) => range.extract(window),
  });
  range.finish();
  virtualizer.scrollOffset = virtualizer.options.initialOffset as number;
  const mounted = () => virtualizer.getVirtualItems().map((row) => row.index);
  return {
    range,
    mounted,
    scrollTo: (offset: number) => {
      now += 16;
      range.recordReaderMovement(offset - virtualizer.scrollOffset!);
      virtualizer.scrollOffset = offset;
      mounted();
    },
    paint: () => {
      range.didCommit();
      animation.paint();
      return mounted();
    },
  };
}

const edges = (indexes: readonly number[]) => [indexes[0], indexes.at(-1)];

it("mounts rows around the viewport in steps, toward the reader's direction first", () => {
  const { mounted, paint, scrollTo } = mountedRange();
  scrollTo(199 * ROW);
  const [first, last] = edges(mounted());
  expect(edges(paint())).toEqual([first! - 8, last]);

  for (let step = 0; step < 6; step++) {
    const before = mounted().length;
    expect(paint().length - before).toBeLessThanOrEqual(8);
  }
  const [top, bottom] = edges(mounted());
  expect(first! - top!).toBe(VIEWPORT / ROW);
  expect(bottom! - last!).toBe(VIEWPORT / ROW);
});

it("keeps mounted rows in one run while scrolling and starts over after a jump", () => {
  const { mounted, paint, scrollTo } = mountedRange();
  scrollTo(199 * ROW);
  for (let step = 0; step < 6; step++) {
    paint();
  }
  const before = mounted();
  scrollTo(195 * ROW);
  const after = mounted();
  expect(after).toEqual(after.map((_, index) => after[0]! + index));
  expect(after[0]).toBe(before[0]);
  expect(after.length).toBeLessThanOrEqual(before.length);

  scrollTo(20 * ROW);
  expect(mounted()[0]).toBeGreaterThanOrEqual(19);
  expect(mounted().at(-1)).toBeLessThan(40);
});

it("mounts the destination of a jump beside a focused row left behind", () => {
  const { mounted, scrollTo } = mountedRange({ focusedRow: "200" });
  scrollTo(20 * ROW);
  expect(mounted()).toContain(200);
  expect(mounted()).toEqual(expect.arrayContaining([20, 25, 29]));
});

it("yields between destination-size corrections and waits for a stable end before scrolling", async () => {
  const animation = mockAnimationFrames();
  const virtualizer = rangeVirtualizer(100, {
    count: 1,
  });
  const events: string[] = [];
  let remainingCorrections = 2;
  let presented = true;
  const range = new TranscriptInitialRange(
    0,
    () => virtualizer,
    () => [],
    () => {},
    () => 0,
    () => presented,
    queueMicrotask,
    () => {
      events.push("measure");
      return remainingCorrections-- > 0;
    },
    () => true,
  );
  onTestFinished(() => range.disconnect());
  const settleCommits = async () => {
    for (let turn = 0; turn < 4; turn++) {
      await Promise.resolve();
    }
  };
  const paint = async () => {
    events.push("frame");
    animation.paint();
    await settleCommits();
  };

  range.prepareEnd(
    () => events.push("scroll"),
    () => true,
    false,
  );
  await settleCommits();
  expect(events).toEqual(["measure"]);
  await paint();
  expect(events).toEqual(["measure", "frame", "measure"]);
  presented = false;
  await paint();
  expect(events).toEqual(["measure", "frame", "measure", "frame"]);
  presented = true;
  range.didCommit();
  await paint();
  expect(events).toEqual(["measure", "frame", "measure", "frame", "frame", "measure", "scroll"]);
  range.finishEnd();
  expect(range.preparingEnd).toBe(false);
  expect(animation.pending()).toBe(0);
});

it("retains the measured destination until the Latest journey settles", async () => {
  const animation = mockAnimationFrames();
  const virtualizer = rangeVirtualizer(100, {
    count: 20,
    initialOffset: 0,
    initialRect: { width: 800, height: 300 },
  });
  const rows = Array.from({ length: 20 }, (_, index): TranscriptRow => ({
    kind: "content",
    key: `row-${index}`,
    content: null,
  }));
  const range = initialRange(virtualizer, () => true);
  onTestFinished(() => range.disconnect());
  range.updateRows(rows);
  range.acceptRows(rows);
  range.finish();
  virtualizer.getVirtualItems();
  const ready = vi.fn();
  range.prepareEnd(ready, () => true, false);
  await Promise.resolve();
  animation.paint();
  expect(ready).toHaveBeenCalledOnce();
  const start = { startIndex: 0, endIndex: 2, count: 20, overscan: 1 };
  expect(range.extract(start)).toContain(19);
  range.finishEnd();
  expect(range.extract(start)).not.toContain(19);
});

it.each([false, true])(
  "settles a measured end after three stable frames (cancelled: %s)",
  (cancelled) => {
    const animation = mockAnimationFrames();
    const paint = animation.paint;
    const element = document.createElement("div");
    let height = 1000;
    Object.defineProperties(element, {
      clientHeight: { value: 300 },
      scrollHeight: { get: () => height },
    });
    element.scrollTop = 700;
    const virtualizer = rangeVirtualizer(50, {
      count: 20,
      initialRect: { width: 800, height: 300 },
      getScrollElement: () => element,
    });
    virtualizer.scrollElement = element;
    let measured = false;
    let presented = true;
    const range = initialRange(
      virtualizer,
      () => measured,
      () => presented,
    );
    onTestFinished(() => range.disconnect());
    range.finishEndWhenSettled();
    paint();
    paint();
    paint();
    expect(range.preparingEnd).toBe(true);
    presented = false;
    paint();
    expect(animation.pending()).toBe(0);
    presented = true;
    range.didCommit();
    measured = true;
    paint();
    height += 1;
    element.scrollTop += 1;
    paint();
    element.scrollTop -= 9;
    paint();
    expect(range.preparingEnd).toBe(true);
    element.scrollTop += 1;
    paint();
    paint();
    expect(range.preparingEnd).toBe(true);
    if (cancelled) {
      range.recordReaderMovement(-20);
    }
    paint();
    expect(range.preparingEnd).toBe(false);
    expect(animation.pending()).toBe(0);
  },
);
