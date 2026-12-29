import { Virtualizer } from "@tanstack/virtual-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import { TranscriptOffsetState } from "./chat-transcript-offset-observer.ts";
import { TranscriptReadingPosition } from "./chat-transcript-reading-position.ts";

function readingPosition(offset: number, presented = () => true) {
  const viewport = document.body.appendChild(document.createElement("div"));
  viewport.style.cssText = "height:400px;width:400px;overflow:auto;overflow-anchor:none";
  onTestFinished(() => viewport.remove());
  const content = viewport.appendChild(document.createElement("div"));
  const column = content.appendChild(document.createElement("div"));
  const rows = Array.from({ length: 10 }, (_, index) => {
    const row = column.appendChild(document.createElement("div"));
    row.className = "chat-virtual-row";
    row.style.height = "120px";
    row.dataset.index = row.dataset.virtualRowKey = String(index);
    return row;
  });
  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: rows.length,
    estimateSize: () => 120,
    getItemKey: String,
    getScrollElement: () => viewport,
    initialRect: { width: 400, height: 400 },
    initialOffset: offset,
    scrollToFn: vi.fn(),
    observeElementRect: vi.fn(),
    observeElementOffset: vi.fn(),
  });
  virtualizer.scrollElement = viewport;
  rows.forEach((row, index) => {
    virtualizer.elementsCache.set(String(index), row);
    virtualizer.itemSizeCache.set(String(index), 120);
  });
  viewport.scrollTop = offset;
  const queued: (() => void)[] = [];
  const elements = new Map<string, HTMLElement>();
  const rowIndexes = new Map(rows.map((_, index) => [String(index), index]));
  const host = {
    virtualizer,
    layout: new TranscriptLayoutOwner(() => {}),
    offsetState: new TranscriptOffsetState(),
    renderer: {
      columnElement: column,
      layerElement: undefined,
      queueAfterCommit: (effect: () => void) => presented() && queued.push(effect),
    },
    messageElements: { elements, workingIndicators: new Set<HTMLElement>() },
    initialRange: {
      pending: false,
      rowIndexes,
    },
    searchReturn: { firstMessageKey: undefined },
    headerHeight: 0,
    measureMountedRows: () => {},
    scrollElement: viewport,
    contentElement: content,
    followsEnd: false,
    canFollowEnd: false,
  };
  const position = new TranscriptReadingPosition(host);
  position.capture();
  const distanceFromEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  return {
    host,
    viewport,
    rows,
    position,
    virtualizer,
    rowIndexes,
    queued,
    elements,
    distanceFromEnd,
  };
}

it("queues reconciliation again after a hidden pane dropped the last request", () => {
  let presented = false;
  const { position, queued } = readingPosition(200, () => presented);
  position.queueReconcile();
  presented = true;
  position.queueReconcile();
  expect(queued).toHaveLength(1);
});

it("keeps the range contiguous up to a visible reading row", () => {
  const { viewport, position, rowIndexes } = readingPosition(800);
  const destination = { startIndex: 1, endIndex: 4, count: 10, overscan: 1 };

  viewport.scrollTop = 650;
  expect(position.extractRange(destination, rowIndexes)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(position.extractRange({ ...destination, startIndex: 0, endIndex: 0 }, rowIndexes)).toEqual(
    [0, 1, 7],
  );

  viewport.scrollTop = 0;
  expect(position.extractRange(destination, rowIndexes)).toEqual([0, 1, 2, 3, 4, 5]);
});

it("anchors the painted destination before its row measurements arrive", () => {
  const { viewport, rows, position, virtualizer } = readingPosition(800);
  for (let index = 0; index < 6; index++) {
    virtualizer.itemSizeCache.delete(String(index));
  }

  viewport.scrollTop = 200;
  position.onScroll();
  const reader = rows[2]!;
  const top = reader.getBoundingClientRect().top;
  rows[0]!.style.height = "60px";
  position.reconcile();

  expect(reader.getBoundingClientRect().top).toBe(top);
});

it("preserves a visible image while content above it grows and its clipped caption moves", () => {
  const { viewport, rows, position } = readingPosition(240);
  const row = rows[2]!;
  row.style.overflow = "hidden";
  const image = row.appendChild(document.createElement("img"));
  image.style.cssText = "display:block;width:20px;height:260px";
  row.appendChild(document.createElement("p")).textContent = "Image caption";
  position.capture();
  const top = image.getBoundingClientRect().top;

  image.style.height = "300px";
  rows[1]!.style.height = "150px";
  position.reconcile();

  expect(viewport.scrollTop).toBe(270);
  expect(image.getBoundingClientRect().top).toBe(top);
});

it("keeps native zero when content above the reader grows at the transcript start", () => {
  const { viewport, rows, position } = readingPosition(0);
  rows[0]!.style.height = "165px";
  position.reconcile();
  expect(viewport.scrollTop).toBe(0);
});

it("does not replay a correction native zero clamped on the reader's next scroll", () => {
  const { viewport, rows, position } = readingPosition(0);
  rows[0]!.style.height = "70px";
  position.reconcile();
  viewport.scrollTop = 30;
  position.onScroll();
  expect(viewport.scrollTop).toBe(30);
});

it.each(["resize clamp", "native return"] as const)(
  "keeps a near-end reader through a %s",
  (movement) => {
    const { viewport, rows, position, distanceFromEnd } = readingPosition(796);
    const reader = rows[8]!;
    const top = reader.getBoundingClientRect().top;
    if (movement === "resize clamp") {
      rows[0]!.style.height = "80px";
      position.reconcile();
      expect(distanceFromEnd()).toBe(4);
      expect(reader.getBoundingClientRect().top).toBe(top);
    } else {
      viewport.scrollTop = 800;
      position.reconcile();
      expect(distanceFromEnd()).toBe(0);
      expect(reader.getBoundingClientRect().top).toBe(top - 4);
    }
  },
);

it.each(["immediate", "touch release"] as const)(
  "preserves the reading line when a shrinking range clamps the scroll offset (%s)",
  (timing) => {
    const { viewport, rows, position, virtualizer } = readingPosition(796);
    const content = rows[0]!.parentElement!.parentElement!;
    content.style.cssText = "height:1200px;contain:size layout";
    const reader = rows[8]!;
    const top = reader.getBoundingClientRect().top;
    virtualizer.getVirtualItems();
    rows[6]!.style.height = "40px";
    if (timing === "touch release") {
      position["host"].offsetState.touching = true;
      virtualizer.resizeItem(6, 40);
    }
    position.reconcile();
    if (timing === "touch release") {
      expect(viewport.scrollTop).toBe(796);
      position["host"].offsetState.touching = false;
      position.settle();
    }
    expect(reader.getBoundingClientRect().top).toBe(top);
  },
);

it("keeps the revealed message when its programmatic scroll is acknowledged before a resize", () => {
  const { viewport, rows, position, elements } = readingPosition(200);
  const bubble = rows[4]!.appendChild(document.createElement("div"));
  bubble.dataset.messageId = "original";
  bubble.style.height = "20px";
  elements.set("original", bubble);
  const top = bubble.getBoundingClientRect().top;
  position.pinMessage("original", "4", top - viewport.getBoundingClientRect().top);
  position.reconcile();
  position["host"].offsetState.maintenanceScrollOffset = viewport.scrollTop;

  position.onScroll();
  rows[3]!.style.height = "180px";
  position.reconcile();

  expect(bubble.getBoundingClientRect().top).toBe(top);
});

it("restores a search return at its viewport point after the filtered viewport clamps", () => {
  const { viewport, rows, position, elements } = readingPosition(200);
  const bubble = rows[3]!.appendChild(document.createElement("div"));
  bubble.dataset.messageId = "kept";
  elements.set("kept", bubble);
  bubble.style.height = "20px";
  const edge = viewport.getBoundingClientRect().top;
  position.pinMessage("kept", "3", bubble.getBoundingClientRect().top - edge);
  viewport.scrollTop = 0;
  position.reconcile();
  expect(viewport.scrollTop).toBe(200);
  expect(bubble.getBoundingClientRect().top - edge).toBe(160);
});

it("keeps the reader when history lands above it during an overscroll bounce that drops writes", () => {
  const { viewport, rows, position } = readingPosition(0);
  const reader = rows[0]!;
  const top = reader.getBoundingClientRect().top;
  const content = reader.parentElement!.parentElement!;
  content.style.transform = "translateY(40px)";
  Object.defineProperties(viewport, {
    scrollTop: { configurable: true, get: () => -40, set: () => {} },
    scrollTo: { configurable: true, value: () => {} },
  });
  position.onScroll();
  reader.before(Object.assign(document.createElement("div"), { style: "height:100px" }));
  position.reconcile();
  expect(reader.getBoundingClientRect().top).toBe(top + 40);
  content.style.transform = "";
  Reflect.deleteProperty(viewport, "scrollTop");
  Reflect.deleteProperty(viewport, "scrollTo");
  position.onScroll();
  expect(reader.getBoundingClientRect().top).toBe(top);
});

it("holds a shrink above the reader during a top bounce that drops writes", () => {
  const { viewport, rows, position } = readingPosition(0);
  rows[0]!.style.height = "80px";
  position.capture();
  rows[0]!.parentElement!.parentElement!.style.transform = "translateY(40px)";
  Object.defineProperties(viewport, {
    scrollTop: { configurable: true, get: () => -40, set: () => {} },
    scrollTo: { configurable: true, value: () => {} },
  });
  position.onScroll();
  const reader = rows[1]!;
  const top = reader.getBoundingClientRect().top;
  rows[0]!.style.height = "25px";
  position.reconcile();
  expect(reader.getBoundingClientRect().top).toBe(top);
  position.settle();
  expect(reader.getBoundingClientRect().top).toBe(top);
  position.reset();
});

it("retires a held correction after its row unmounts", () => {
  const { rows, position } = readingPosition(200);
  const { layout, offsetState, virtualizer } = position["host"];
  offsetState.touching = true;
  rows[0]!.parentElement!.style.paddingTop = "45px";
  position.reconcile();
  expect(layout.rowShift).toBe(45);
  rows[2]!.remove();
  offsetState.touching = false;
  position.reset();
  expect(layout.rowShift).toBe(0);
  expect(virtualizer.options.scrollMargin).toBe(0);
});

it("keeps a reader scroll that lands between a correction and the next reconcile", async () => {
  const { viewport, rows, position } = readingPosition(200);
  rows[0]!.style.height = "160.375px";
  position.reconcile();
  const reader = rows[3]!;
  viewport.scrollTop -= 24;
  const scrolled = viewport.scrollTop;
  const top = reader.getBoundingClientRect().top;
  position.reconcile();
  await new Promise(requestAnimationFrame);
  position.reconcile();
  expect(viewport.scrollTop).toBe(scrolled);
  expect(reader.getBoundingClientRect().top).toBe(top);
});

it.each([
  ["touch", 40],
  ["Home", 0],
] as const)("settles a correction held at the start after %s", (input, settled) => {
  const { viewport, rows, position } = readingPosition(200);
  const column = rows[0]!.parentElement!;
  const state = position["host"].offsetState;
  state.touching = input === "touch";
  state.nativeInputActive = input === "Home";
  state.inputTargetsStart = input === "Home";
  rows[0]!.style.height = "160px";
  position.reconcile();
  expect(viewport.scrollTop).toBe(200);
  expect(column.style.marginTop).toBe("-40px");
  viewport.scrollTop = 0;
  position.onScroll();
  expect(column.style.marginTop).toBe(input === "Home" ? "" : "-40px");
  state.touching = state.nativeInputActive = false;
  position.settle();
  expect(viewport.scrollTop).toBe(settled);
  expect(column.style.marginTop).toBe("");
});

it("folds a held shrink as soon as the reader scrolls into the start", () => {
  const { viewport, rows, position } = readingPosition(200);
  const column = rows[0]!.parentElement!;
  position["host"].offsetState.nativeInputActive = true;
  rows[0]!.style.height = "40px";
  position.reconcile();
  expect(column.style.marginTop).toBe("80px");
  viewport.scrollTop = 40;
  position.onScroll();
  expect(viewport.scrollTop).toBe(0);
  expect(column.style.marginTop).toBe("");
});

it("grows the scroll range before compensating growth above a reader at the end", () => {
  const { viewport, rows, position } = readingPosition(0);
  const content = rows[0]!.parentElement!.parentElement!;
  content.style.cssText = "height:1200px;contain:size layout";
  viewport.scrollTop = 800;
  position.capture();
  const reader = rows[8]!;
  const top = reader.getBoundingClientRect().top;
  rows[0]!.style.height = "160px";
  position.reconcile();
  expect(viewport.scrollTop).toBe(840);
  expect(reader.getBoundingClientRect().top).toBe(top);
});

it("renders around the remapped message when a prepend absorbs the tall top row", () => {
  const { rows, position, rowIndexes } = readingPosition(0);
  const first = rows[0]!;
  first.style.height = "1600px";
  const bubble = first.appendChild(document.createElement("div"));
  bubble.dataset.messageId = "reader";
  bubble.style.height = "100%";
  position.capture();

  const keys = [
    ...Array.from({ length: 50 }, (_, i) => "old-" + i),
    "merged",
    ...rows.slice(1).map((row) => row.dataset.virtualRowKey!),
  ];
  position.remap(new Map([["reader", "merged"]]), keys);
  rowIndexes.clear();
  keys.forEach((key, index) => rowIndexes.set(key, index));
  const range = { startIndex: 0, endIndex: 2, count: keys.length, overscan: 1 };
  const rendered = position.extractRange(range, rowIndexes);
  expect(rendered).toContain(50);
  expect(rendered[0]).toBe(49);
});

it("skips DOM anchor scans only while following end and anchors on no-movement handoff", () => {
  const { host, viewport, rows, position } = readingPosition(800);
  const row = rows[5]!;
  row.style.height = "auto";
  const image = row.appendChild(document.createElement("img"));
  image.style.cssText = "display:block;width:20px;height:40px";
  const target = row.appendChild(document.createElement("p"));
  target.style.cssText = "margin:0;height:24px";
  target.textContent = "Reading line";
  viewport.scrollTop = row.offsetTop;
  host.followsEnd = true;

  const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect");
  onTestFinished(() => rectSpy.mockRestore());
  position.reconcile();
  position.onScroll();
  expect(rectSpy).not.toHaveBeenCalled();

  host.followsEnd = false;
  host.initialRange.pending = true;
  position.reconcile();
  expect(rectSpy).toHaveBeenCalled();

  host.initialRange.pending = false;
  host.followsEnd = true;
  position.reconcile();
  host.followsEnd = false;
  position.ensureAnchor();
  const beforeTop = target.getBoundingClientRect().top;
  image.style.height = "160px";
  position.reconcile();
  expect(target.getBoundingClientRect().top).toBe(beforeTop);
});

it("retargets a smooth quoted-message jump on native scroll after end-follow cleared the anchor", () => {
  const { host, viewport, rows, position, virtualizer, elements } = readingPosition(800);
  const bubble = rows[3]!.appendChild(document.createElement("div"));
  bubble.dataset.messageId = "quoted-target";
  bubble.style.height = "80px";
  elements.set("quoted-target", bubble);

  host.followsEnd = true;
  position.reconcile();

  const scrollToOffset = vi.spyOn(virtualizer, "scrollToOffset");
  onTestFinished(() => scrollToOffset.mockRestore());

  host.followsEnd = false;
  host.offsetState.scrollCommand = {
    behavior: "smooth",
    target: "message-offset",
    anchor: { messageKey: "quoted-target", rowKey: "3", top: 120 },
    offset: 240,
  };
  rows[0]!.style.height = "300px";
  viewport.scrollTop = 500;
  position.onScroll();

  expect(scrollToOffset).toHaveBeenCalledWith(420, { behavior: "instant" });
});
