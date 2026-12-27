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
  const textElements = new Map<string, HTMLElement>();
  const rowIndexes = new Map(rows.map((_, index) => [String(index), index]));
  const position = new TranscriptReadingPosition({
    virtualizer,
    layout: new TranscriptLayoutOwner(() => {}),
    offsetState: new TranscriptOffsetState(),
    renderer: {
      columnElement: column,
      queueAfterCommit: (effect) => presented() && queued.push(effect),
    },
    messageElements: { elements, textElements, workingIndicators: new Set() },
    initialRange: {
      pending: false,
      rowIndexes,
    },
    searchReturn: { firstMessageKey: undefined },
    headerHeight: 0,
    scrollElement: viewport,
    contentElement: content,
    followsEnd: false,
  });
  position.capture();
  const distanceFromEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  return {
    viewport,
    rows,
    position,
    virtualizer,
    rowIndexes,
    queued,
    elements,
    textElements,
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

it("does not follow a lower row when scrolling up ahead of the painted range", () => {
  const { viewport, rows, position } = readingPosition(800);
  const parked = rows.slice(0, 4);
  for (const row of parked) {
    row.style.opacity = "0";
  }
  viewport.scrollTop = 200;
  position.onScroll();
  for (const row of parked) {
    row.style.opacity = "";
  }
  position.reconcile();
  rows[3]!.style.height = "240px";
  position.reconcile();
  expect(viewport.scrollTop).toBe(200);
});

it("keeps the visible reading anchor while earlier rows are still settling", () => {
  const { viewport, rows, position, virtualizer } = readingPosition(800);
  for (const row of rows.slice(0, 4)) {
    row.style.opacity = "0";
  }
  viewport.scrollTop = 200;
  virtualizer.scrollOffset = viewport.scrollTop;
  position.onScroll();
  const reader = rows[4]!;
  const top = reader.getBoundingClientRect().top;

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
  virtualizer.getVirtualItems();
  virtualizer.resizeItem(1, 160);
  position.syncVirtual();
  const forecast = rows[2]!;
  forecast.style.opacity = "";
  forecast.dataset.preparedRow = "true";
  position.reconcile();
  forecast.style.position = "relative";
  forecast.style.top = "40px";
  position.reconcile();

  expect(reader.getBoundingClientRect().top).toBe(top);
});

it("keeps the last painted position until an upward jump has a visible destination", () => {
  const { viewport, rows, position } = readingPosition(800);
  const reader = rows[7]!;
  const top = reader.getBoundingClientRect().top;
  for (const row of rows.slice(0, 7)) {
    row.style.opacity = "0";
  }

  viewport.scrollTop = 360;
  position.onScroll();
  rows[0]!.style.height = "0";
  rows[1]!.style.height = "0";
  position.reconcile();

  expect(reader.getBoundingClientRect().top).toBe(top + 440);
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

it("ignores a resize when the painted range is below the reader", () => {
  const { viewport, rows, position } = readingPosition(800);
  for (const row of rows.slice(0, 6)) {
    row.style.opacity = "0";
  }
  viewport.scrollTop = 200;
  position.onScroll();

  rows[6]!.style.height = "160px";
  position.reconcile();

  expect(viewport.scrollTop).toBe(200);
});

it("preserves a visible image while content above it grows and its clipped caption moves", () => {
  const { viewport, rows, position } = readingPosition(80);
  rows[0]!.style.opacity = rows[1]!.style.opacity = "0";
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

  expect(viewport.scrollTop).toBe(110);
  expect(image.getBoundingClientRect().top).toBe(top);
});

it("keeps a painted forecast row in place when it joins the measured transcript", () => {
  const { viewport, rows, position } = readingPosition(80);
  const row = rows[2]!;
  for (const candidate of rows) {
    if (candidate !== row) {
      candidate.style.opacity = "0";
    }
  }
  row.dataset.preparedRow = "true";
  row.style.position = "relative";
  row.style.top = "30px";
  position.capture();
  const top = row.getBoundingClientRect().top;

  delete row.dataset.preparedRow;
  row.style.top = "";
  position.reconcile();

  expect(viewport.scrollTop).toBe(50);
  expect(row.getBoundingClientRect().top).toBe(top);
});

it("keeps visible measured content still when a forecast row is repositioned", () => {
  const { viewport, rows, position } = readingPosition(80);
  rows[0]!.style.opacity = rows[1]!.style.opacity = "0";
  const forecast = rows[2]!;
  forecast.dataset.preparedRow = "true";
  forecast.style.position = "relative";
  forecast.style.top = "30px";
  const measured = rows[3]!;
  position.capture();
  const top = measured.getBoundingClientRect().top;

  forecast.style.top = "";
  position.reconcile();

  expect(viewport.scrollTop).toBe(80);
  expect(measured.getBoundingClientRect().top).toBe(top);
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

it("keeps the answer text line still across stream-working to final msg handoff in a multi-bubble run", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:turn-1";
  position["host"].virtualizer.elementsCache.set("agent-run:turn-1", runRow);
  rowIndexes.set("agent-run:turn-1", 4);

  const earlierBubble = runRow.appendChild(document.createElement("div"));
  earlierBubble.dataset.messageId = "msg:id:step-1";
  earlierBubble.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:60px">Earlier commentary step</p></div>';
  elements.set("msg:id:step-1", earlierBubble);
  textElements.set("msg:id:step-1", earlierBubble.firstElementChild as HTMLElement);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "180px";
  activity.textContent = "Expanded tool activity";

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-1"]';
  streamBubble.dataset.messageText =
    "Final answer opening paragraph\nFinal answer second paragraph";
  const streamReasoning = streamBubble.appendChild(document.createElement("div"));
  streamReasoning.className = "chat-reasoning";
  streamReasoning.style.height = "100px";
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const p1 = streamText.appendChild(document.createElement("p"));
  p1.style.cssText = "margin:0;height:140px";
  p1.textContent = "Final answer opening paragraph";
  const p2 = streamText.appendChild(document.createElement("p"));
  p2.style.cssText = "margin:0;height:200px";
  p2.textContent = "Final answer second paragraph";
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  const edge = viewport.getBoundingClientRect().top;
  viewport.scrollTop = Math.round(p2.getBoundingClientRect().top - edge - 100);
  position.capture();
  const beforeTop = p2.getBoundingClientRect().top;

  // Finalize: activity collapses (180 -> 20px), stream-working unmounts,
  // and both a newly committed commentary bubble and the matching final bubble mount.
  activity.style.height = "20px";
  streamBubble.remove();
  elements.delete('stream-working:["agent:main:main","run-1"]');
  textElements.delete('stream-working:["agent:main:main","run-1"]');

  const newCommentary = runRow.appendChild(document.createElement("div"));
  newCommentary.dataset.messageId = "msg:id:step-2";
  newCommentary.dataset.messageText = "Tool verification note";
  newCommentary.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:40px">Tool verification note</p></div>';
  elements.set("msg:id:step-2", newCommentary);
  textElements.set("msg:id:step-2", newCommentary.firstElementChild as HTMLElement);

  const finalBubble = runRow.appendChild(document.createElement("div"));
  finalBubble.dataset.messageId = "msg:id:final-answer";
  finalBubble.dataset.messageText =
    "Final answer opening paragraph\nFinal answer second paragraph\nConclusion";
  const finalReasoning = finalBubble.appendChild(document.createElement("div"));
  finalReasoning.className = "chat-reasoning";
  finalReasoning.style.height = "20px";
  const finalText = finalBubble.appendChild(document.createElement("div"));
  finalText.className = "chat-text";
  const fp1 = finalText.appendChild(document.createElement("p"));
  fp1.style.cssText = "margin:0;height:140px";
  fp1.textContent = "Final answer opening paragraph";
  const fp2 = finalText.appendChild(document.createElement("p"));
  fp2.style.cssText = "margin:0;height:200px";
  fp2.textContent = "Final answer second paragraph";
  elements.set("msg:id:final-answer", finalBubble);
  textElements.set("msg:id:final-answer", finalText);

  position.reconcile();
  expect(fp2.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("resolves two newly added bubbles with overlapping opening text unambiguously and falls back when ambiguous", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:overlap";
  position["host"].virtualizer.elementsCache.set("agent-run:overlap", runRow);
  rowIndexes.set("agent-run:overlap", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-overlap"]';
  streamBubble.dataset.messageText = "Here are the results for step one.";
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const streamP = streamText.appendChild(document.createElement("p"));
  streamP.style.cssText = "margin:0;height:140px";
  streamP.textContent = "Here are the results for step one.";
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  const edge = viewport.getBoundingClientRect().top;
  viewport.scrollTop = Math.round(streamP.getBoundingClientRect().top - edge - 80);
  position.capture();
  const beforeTop = streamP.getBoundingClientRect().top;

  activity.style.height = "20px";
  streamBubble.remove();
  elements.delete('stream-working:["agent:main:main","run-overlap"]');
  textElements.delete('stream-working:["agent:main:main","run-overlap"]');

  // First new saved bubble is the true match; second shares the opening "Here are the results".
  const firstSaved = runRow.appendChild(document.createElement("div"));
  firstSaved.dataset.messageId = "msg:id:first-saved";
  firstSaved.dataset.messageText = "Here are the results for step one. All checks passed.";
  const firstText = firstSaved.appendChild(document.createElement("div"));
  firstText.className = "chat-text";
  const firstP = firstText.appendChild(document.createElement("p"));
  firstP.style.cssText = "margin:0;height:140px";
  firstP.textContent = "Here are the results for step one. All checks passed.";
  elements.set("msg:id:first-saved", firstSaved);
  textElements.set("msg:id:first-saved", firstText);

  const secondSaved = runRow.appendChild(document.createElement("div"));
  secondSaved.dataset.messageId = "msg:id:second-saved";
  secondSaved.dataset.messageText = "Here are the results for step two.";
  const secondText = secondSaved.appendChild(document.createElement("div"));
  secondText.className = "chat-text";
  const secondP = secondText.appendChild(document.createElement("p"));
  secondP.style.cssText = "margin:0;height:140px";
  secondP.textContent = "Here are the results for step two.";
  elements.set("msg:id:second-saved", secondSaved);
  textElements.set("msg:id:second-saved", secondText);

  position.reconcile();
  expect(firstP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);

  // Ambiguous case: retired live bubble only had "Here are the results", which matches both new saved bubbles.
  firstSaved.remove();
  secondSaved.remove();
  elements.clear();
  textElements.clear();
  activity.style.height = "160px";

  const ambigStream = runRow.appendChild(document.createElement("div"));
  ambigStream.dataset.messageId = 'stream-working:["agent:main:main","run-ambig"]';
  ambigStream.dataset.messageText = "Here are the results";
  const ambigText = ambigStream.appendChild(document.createElement("div"));
  ambigText.className = "chat-text";
  const ambigP = ambigText.appendChild(document.createElement("p"));
  ambigP.style.cssText = "margin:0;height:140px";
  ambigP.textContent = "Here are the results";
  elements.set(ambigStream.dataset.messageId, ambigStream);
  textElements.set(ambigStream.dataset.messageId, ambigText);

  viewport.scrollTop = Math.round(ambigP.getBoundingClientRect().top - edge - 80);
  position.capture();
  const scrollBeforeAmbig = viewport.scrollTop;

  // Change activity height so ambigOne.top shifts -120 px relative to row.top:
  // selecting ambigOne would move scrollTop by -120 px, whereas the row positional fallback keeps scrollBeforeAmbig.
  activity.style.height = "40px";
  ambigStream.remove();
  elements.delete('stream-working:["agent:main:main","run-ambig"]');
  textElements.delete('stream-working:["agent:main:main","run-ambig"]');

  const ambigOne = runRow.appendChild(document.createElement("div"));
  ambigOne.dataset.messageId = "msg:id:ambig-1";
  ambigOne.dataset.messageText = "Here are the results for alpha.";
  ambigOne.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:140px">Here are the results for alpha.</p></div>';
  elements.set("msg:id:ambig-1", ambigOne);
  textElements.set("msg:id:ambig-1", ambigOne.firstElementChild as HTMLElement);

  const ambigTwo = runRow.appendChild(document.createElement("div"));
  ambigTwo.dataset.messageId = "msg:id:ambig-2";
  ambigTwo.dataset.messageText = "Here are the results for beta.";
  ambigTwo.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:140px">Here are the results for beta.</p></div>';
  elements.set("msg:id:ambig-2", ambigTwo);
  textElements.set("msg:id:ambig-2", ambigTwo.firstElementChild as HTMLElement);

  position.reconcile();
  // Kept positional fallback (row.top + rowOffset) rather than jumping to ambigOne (-120 px) or ambigTwo.
  expect(viewport.scrollTop).toBe(scrollBeforeAmbig);
});

it("anchors the later text range when a single saved reply combines earlier and anchored live segments while activity collapses and reflows", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:combined";
  position["host"].virtualizer.elementsCache.set("agent-run:combined", runRow);
  rowIndexes.set("agent-run:combined", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const segA = runRow.appendChild(document.createElement("div"));
  segA.dataset.messageId = "stream-seg:agent:main:main:0";
  segA.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:60px">First live segment A</p></div>';
  elements.set(segA.dataset.messageId, segA);
  textElements.set(segA.dataset.messageId, segA.firstElementChild as HTMLElement);

  const segB = runRow.appendChild(document.createElement("div"));
  segB.dataset.messageId = 'stream-working:["agent:main:main","run-combined"]';
  const segBText = segB.appendChild(document.createElement("div"));
  segBText.className = "chat-text";
  const segB1 = segBText.appendChild(document.createElement("p"));
  segB1.style.cssText = "margin:0;height:60px";
  segB1.textContent = "Opening paragraph of B.";
  const segB2 = segBText.appendChild(document.createElement("p"));
  segB2.style.cssText = "margin:0;height:180px";
  segB2.innerHTML = "<strong>Build passed</strong> — Second paragraph of B.";
  elements.set(segB.dataset.messageId, segB);
  textElements.set(segB.dataset.messageId, segBText);

  const edge = viewport.getBoundingClientRect().top;
  viewport.scrollTop = Math.round(segB2.getBoundingClientRect().top - edge - 80);
  position.capture();
  const beforeB2Top = segB2.getBoundingClientRect().top;

  // Collapse activity (-140 px), merge A + B1 into a taller wrapping paragraph (+36 px reflow),
  // and keep B2 as the second paragraph in the combined saved bubble.
  activity.style.height = "20px";
  segA.remove();
  segB.remove();
  elements.clear();
  textElements.clear();

  const combined = runRow.appendChild(document.createElement("div"));
  combined.dataset.messageId = "msg:id:combined";
  const combinedText = combined.appendChild(document.createElement("div"));
  combinedText.className = "chat-text";
  const combinedAB1 = combinedText.appendChild(document.createElement("p"));
  combinedAB1.style.cssText = "margin:0;height:156px";
  combinedAB1.textContent = "First live segment A Opening paragraph of B.";
  const combinedB2 = combinedText.appendChild(document.createElement("p"));
  combinedB2.style.cssText = "margin:0;height:180px";
  combinedB2.innerHTML = "<strong>Build passed</strong> — Second paragraph of B.";
  elements.set("msg:id:combined", combined);
  textElements.set("msg:id:combined", combinedText);

  position.reconcile();
  // Anchored B2 paragraph must stay at the exact same viewport top despite -140 px collapse and +36 px reflow.
  expect(combinedB2.getBoundingClientRect().top).toBeCloseTo(beforeB2Top, 0);
});

it("does not scan reply text nodes during live-follow capture", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:follow-no-scan";
  position["host"].virtualizer.elementsCache.set("agent-run:follow-no-scan", runRow);
  rowIndexes.set("agent-run:follow-no-scan", 4);

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-follow"]';
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const paragraph = streamText.appendChild(document.createElement("p"));
  paragraph.style.cssText = "margin:0;height:200px";
  paragraph.textContent = "Growing streamed reply paragraph";
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  const walkerCalls = vi.spyOn(document, "createTreeWalker");
  const nodeValueReads = vi.spyOn(Node.prototype, "nodeValue", "get");
  Object.defineProperty(position["host"], "followsEnd", { configurable: true, value: true });
  viewport.scrollTop = Math.round(
    paragraph.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 80,
  );
  position.capture();
  expect(walkerCalls).not.toHaveBeenCalled();
  expect(nodeValueReads).not.toHaveBeenCalled();

  // In the same fixture, owning the reader scans the anchored live paragraph.
  Object.defineProperty(position["host"], "followsEnd", { configurable: true, value: false });
  position.capture();
  expect(walkerCalls).toHaveBeenCalled();
  expect(nodeValueReads).toHaveBeenCalled();
});

it("preserves exact box-top position when line-height creates a large glyph inset", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:line-height";
  position["host"].virtualizer.elementsCache.set("agent-run:line-height", runRow);
  rowIndexes.set("agent-run:line-height", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-lh"]';
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const liveP = streamText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;font-size:14px;line-height:48px";
  liveP.textContent = "Spaced heading line";
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  viewport.scrollTop = Math.round(
    liveP.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 80,
  );
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  activity.style.height = "20px";
  streamBubble.remove();
  elements.clear();
  textElements.clear();

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:lh-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;font-size:14px;line-height:48px";
  savedP.textContent = "Spaced heading line";
  elements.set("msg:id:lh-saved", savedBubble);
  textElements.set("msg:id:lh-saved", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("rejects repeated occurrences across all newly saved bubbles instead of anchoring to commentary", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.dataset.virtualRowKey = "agent-run:repeat-across";
  position["host"].virtualizer.elementsCache.set("agent-run:repeat-across", runRow);
  rowIndexes.set("agent-run:repeat-across", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-repeat"]';
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const liveP = streamText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;height:140px";
  liveP.textContent = "Check passed";
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  viewport.scrollTop = Math.round(
    liveP.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 80,
  );
  position.capture();
  const scrollBefore = viewport.scrollTop;

  // Shift commentary bubble -120 px higher via activity collapse;
  // commentary contains "Check passed" once, saved answer contains it twice -> total 3 matches (ambiguous!).
  activity.style.height = "40px";
  streamBubble.remove();
  elements.clear();
  textElements.clear();

  const commentary = runRow.appendChild(document.createElement("div"));
  commentary.dataset.messageId = "msg:id:commentary";
  commentary.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:60px">Check passed</p></div>';
  elements.set("msg:id:commentary", commentary);
  textElements.set("msg:id:commentary", commentary.firstElementChild as HTMLElement);

  const savedAnswer = runRow.appendChild(document.createElement("div"));
  savedAnswer.dataset.messageId = "msg:id:answer-repeated";
  savedAnswer.innerHTML =
    '<div class="chat-text"><p style="margin:0;height:60px">Check passed</p><p style="margin:0;height:60px">Check passed</p></div>';
  elements.set("msg:id:answer-repeated", savedAnswer);
  textElements.set("msg:id:answer-repeated", savedAnswer.firstElementChild as HTMLElement);

  position.reconcile();
  // Must retain positional fallback (scrollBefore) rather than jumping -120 px to commentary.
  expect(viewport.scrollTop).toBe(scrollBefore);
});

it("skips ephemeral reasoning bubbles when recording nextKey", () => {
  const { viewport, rows, position, elements } = readingPosition(0);
  const runRow = rows[3]!;
  runRow.style.height = "auto";

  const anchored = runRow.appendChild(document.createElement("div"));
  anchored.dataset.messageId = "msg:id:anchored";
  anchored.style.height = "160px";
  elements.set("msg:id:anchored", anchored);

  const reasoning = runRow.appendChild(document.createElement("div"));
  reasoning.dataset.messageId = "reasoning:run-1:item-1";
  reasoning.style.height = "120px";
  elements.set("reasoning:run-1:item-1", reasoning);

  const stableNext = runRow.appendChild(document.createElement("div"));
  stableNext.dataset.messageId = "msg:id:stable-next";
  stableNext.style.height = "160px";
  elements.set("msg:id:stable-next", stableNext);

  viewport.scrollTop = Math.round(
    anchored.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeNextTop = stableNext.getBoundingClientRect().top;

  // Both the anchored bubble and the ephemeral reasoning bubble retire;
  // row grows above stableNext.
  anchored.remove();
  elements.delete("msg:id:anchored");
  reasoning.remove();
  elements.delete("reasoning:run-1:item-1");
  rows[0]!.style.height = "300px";

  position.reconcile();
  expect(stableNext.getBoundingClientRect().top).toBeCloseTo(beforeNextTop, 0);
});

it("keeps a remapped saved paragraph steady when a late diagram grows above it inside the saved bubble", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-late:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveLead = liveText.appendChild(document.createElement("p"));
  liveLead.style.margin = "0";
  liveLead.style.height = "90px";
  liveLead.textContent = "Diagram summary lead paragraph.";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.margin = "0";
  liveTarget.style.height = "160px";
  liveTarget.textContent =
    "Verification steps stay anchored even after Mermaid finishes rendering.";
  elements.set("stream-working:run-late:item-1", liveBubble);
  textElements.set("stream-working:run-late:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Finalization replaces the live bubble with a saved bubble containing a diagram placeholder above the target paragraph.
  liveBubble.remove();
  elements.delete("stream-working:run-late:item-1");
  textElements.delete("stream-working:run-late:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:late-diagram";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedDiagram = savedText.appendChild(document.createElement("div"));
  savedDiagram.className = "markdown-mermaid";
  savedDiagram.style.height = "40px";
  const savedTarget = savedText.appendChild(document.createElement("p"));
  savedTarget.style.margin = "0";
  savedTarget.style.height = "160px";
  savedTarget.textContent =
    "Verification steps stay anchored even after Mermaid finishes rendering.";
  elements.set("msg:id:late-diagram", savedBubble);
  textElements.set("msg:id:late-diagram", savedText);

  position.reconcile();
  expect(savedTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);

  // Late diagram inside the saved bubble expands by +120px above the remapped paragraph.
  savedDiagram.style.height = "160px";
  position.reconcile();
  expect(savedTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("ignores hidden text such as an inactive Raw JSON viewport when matching a saved bubble", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-json:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTree = liveText.appendChild(document.createElement("p"));
  liveTree.style.margin = "0";
  liveTree.style.height = "160px";
  liveTree.textContent = "serviceStatus: healthy";
  elements.set("stream-working:run-json:item-1", liveBubble);
  textElements.set("stream-working:run-json:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTree.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTree.getBoundingClientRect().top;

  // Finalization collapses activity and renders both a visible Tree view and a display:none Raw JSON copy.
  liveBubble.remove();
  elements.delete("stream-working:run-json:item-1");
  textElements.delete("stream-working:run-json:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:json-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedTree = savedText.appendChild(document.createElement("div"));
  savedTree.style.height = "160px";
  savedTree.textContent = "serviceStatus: healthy";
  const hiddenRaw = savedText.appendChild(document.createElement("pre"));
  hiddenRaw.style.display = "none";
  hiddenRaw.textContent = '{"serviceStatus": "healthy"} serviceStatus: healthy';
  elements.set("msg:id:json-saved", savedBubble);
  textElements.set("msg:id:json-saved", savedText);

  position.reconcile();
  expect(savedTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("ignores lines clipped below a collapsed code preview when matching a saved bubble", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-clip:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.margin = "0";
  liveTarget.style.height = "140px";
  liveTarget.textContent = "export const deployTarget = 'production-canary';";
  elements.set("stream-working:run-clip:item-1", liveBubble);
  textElements.set("stream-working:run-clip:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Finalization collapses activity and renders a collapsed code preview whose clipped lines repeat the reading text.
  liveBubble.remove();
  elements.delete("stream-working:run-clip:item-1");
  textElements.delete("stream-working:run-clip:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:clipped-code-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const collapsedCode = savedText.appendChild(document.createElement("div"));
  collapsedCode.style.cssText = "max-height:80px;overflow:hidden;line-height:20px";
  for (let i = 1; i <= 8; i++) {
    const line = collapsedCode.appendChild(document.createElement("div"));
    line.textContent = `const fillerLine${i} = ${i};`;
  }
  const clippedDuplicate = collapsedCode.appendChild(document.createElement("div"));
  clippedDuplicate.textContent = "export const deployTarget = 'production-canary';";

  const visibleTarget = savedText.appendChild(document.createElement("p"));
  visibleTarget.style.margin = "0";
  visibleTarget.style.height = "140px";
  visibleTarget.textContent = "export const deployTarget = 'production-canary';";

  elements.set("msg:id:clipped-code-saved", savedBubble);
  textElements.set("msg:id:clipped-code-saved", savedText);

  position.reconcile();
  expect(visibleTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("excludes a duplicate phrase straddling the clipping edge of a collapsed code preview", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-straddle:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.margin = "0";
  liveTarget.style.height = "140px";
  liveTarget.textContent = "alpha edge line beta clipped line";
  elements.set("stream-working:run-straddle:item-1", liveBubble);
  textElements.set("stream-working:run-straddle:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Finalization collapses activity and renders a collapsed code block where the duplicate phrase starts on visible line 7 and finishes on clipped line 8.
  liveBubble.remove();
  elements.delete("stream-working:run-straddle:item-1");
  textElements.delete("stream-working:run-straddle:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:straddle-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const collapsedCode = savedText.appendChild(document.createElement("div"));
  collapsedCode.style.cssText = "max-height:140px;overflow:hidden;line-height:20px";
  for (let i = 1; i <= 6; i++) {
    const line = collapsedCode.appendChild(document.createElement("div"));
    line.textContent = `const line${i} = ${i};`;
  }
  const line7 = collapsedCode.appendChild(document.createElement("div"));
  line7.textContent = "alpha edge line ";
  const line8 = collapsedCode.appendChild(document.createElement("div"));
  line8.textContent = "beta clipped line";

  const visibleTarget = savedText.appendChild(document.createElement("p"));
  visibleTarget.style.margin = "0";
  visibleTarget.style.height = "140px";
  visibleTarget.textContent = "alpha edge line beta clipped line";

  elements.set("msg:id:straddle-saved", savedBubble);
  textElements.set("msg:id:straddle-saved", savedText);

  position.reconcile();
  expect(visibleTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("resolves a retired live anchor when a long completed turn splits the saved answer into an earlier fragment row", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const lastFragmentRow = rows[2]!;
  lastFragmentRow.style.height = "auto";
  lastFragmentRow.textContent = "";
  lastFragmentRow.dataset.virtualRowKey = "agent-run:split-turn";
  position["host"].virtualizer.elementsCache.set("agent-run:split-turn", lastFragmentRow);
  rowIndexes.set("agent-run:split-turn", 2);

  const activity = lastFragmentRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = lastFragmentRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:split-turn:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.margin = "0";
  liveTarget.style.height = "140px";
  liveTarget.textContent = "Earlier fragment saved answer stays anchored after turn split.";
  elements.set("stream-working:split-turn:item-1", liveBubble);
  textElements.set("stream-working:split-turn:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Finalization splits the turn: earlier fragment gets ":part:group:..." and holds the saved answer while the base key stays on the last fragment.
  liveBubble.remove();
  elements.delete("stream-working:split-turn:item-1");
  textElements.delete("stream-working:split-turn:item-1");
  activity.style.height = "20px";

  const earlierFragmentRow = rows[1]!;
  earlierFragmentRow.style.height = "auto";
  earlierFragmentRow.textContent = "";
  earlierFragmentRow.dataset.virtualRowKey = "agent-run:split-turn:part:group:msg-1";
  position["host"].virtualizer.elementsCache.set(
    "agent-run:split-turn:part:group:msg-1",
    earlierFragmentRow,
  );
  rowIndexes.set("agent-run:split-turn:part:group:msg-1", 1);

  const savedBubble = earlierFragmentRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:split-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedTarget = savedText.appendChild(document.createElement("p"));
  savedTarget.style.margin = "0";
  savedTarget.style.height = "140px";
  savedTarget.textContent = "Earlier fragment saved answer stays anchored after turn split.";
  elements.set("msg:id:split-saved", savedBubble);
  textElements.set("msg:id:split-saved", savedText);

  position.reconcile();
  expect(savedTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("stops scanning text nodes early during live capture once the bounded prefix is collected", () => {
  const { viewport, rows, position, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:bounded-capture";
  position["host"].virtualizer.elementsCache.set("agent-run:bounded-capture", runRow);
  rowIndexes.set("agent-run:bounded-capture", 4);

  const streamBubble = runRow.appendChild(document.createElement("div"));
  streamBubble.dataset.messageId = 'stream-working:["agent:main:main","run-bounded"]';
  const streamText = streamBubble.appendChild(document.createElement("div"));
  streamText.className = "chat-text";
  const hugeParagraph = streamText.appendChild(document.createElement("p"));
  hugeParagraph.style.cssText = "margin:0;min-height:200px";
  // 250 direct Text nodes x ~100 chars = ~25,000 chars on the captured <p> itself (no child elements).
  for (let i = 0; i < 250; i++) {
    hugeParagraph.append(
      document.createTextNode(`chunk-${String(i).padStart(3, "0")}-${"x".repeat(90)} `),
    );
  }
  elements.set(streamBubble.dataset.messageId, streamBubble);
  textElements.set(streamBubble.dataset.messageId, streamText);

  viewport.scrollTop = Math.round(
    hugeParagraph.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 40,
  );
  const nextNodeCalls = vi.spyOn(TreeWalker.prototype, "nextNode");
  position.capture();
  // 240 chars fits in the first 3 direct text nodes, so it must stop far short of visiting all 250 nodes.
  expect(nextNodeCalls.mock.calls.length).toBeGreaterThan(0);
  expect(nextNodeCalls.mock.calls.length).toBeLessThan(15);
});

it("keeps the visible reading line steady when finalization prepends text and rewraps earlier lines of the same paragraph", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-rewrap:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveParagraph = liveText.appendChild(document.createElement("p"));
  liveParagraph.style.cssText = "margin:0;width:240px;font-size:14px;line-height:24px";
  const leadWords =
    "Initial opening sentence that wraps across several lines before reaching the anchored reading marker in this paragraph. ";
  const readingMarker = "UNIQUE_MID_PARAGRAPH_READING_LINE stays pinned when earlier words rewrap.";
  const tailWords =
    " Trailing context fills additional lines below so the viewport remains scrollable through handoff.";
  liveParagraph.textContent = `${leadWords}${readingMarker}${tailWords}`;
  elements.set("stream-working:run-rewrap:item-1", liveBubble);
  textElements.set("stream-working:run-rewrap:item-1", liveText);

  const measureMarkerTop = (paragraph: HTMLElement) => {
    const textNode = paragraph.firstChild as Text;
    const idx = (textNode.nodeValue ?? "").indexOf("UNIQUE_MID_PARAGRAPH_READING_LINE");
    const r = document.createRange();
    r.setStart(textNode, idx);
    r.setEnd(textNode, idx + "UNIQUE_MID_PARAGRAPH_READING_LINE".length);
    return r.getBoundingClientRect().top;
  };

  // Scroll midway into the paragraph so the reading marker sits at the top edge of the viewport.
  const initialMarkerTop = measureMarkerTop(liveParagraph);
  viewport.scrollTop = Math.round(initialMarkerTop - viewport.getBoundingClientRect().top);
  position.capture();
  const beforeMarkerTop = measureMarkerTop(liveParagraph);

  // Finalization collapses activity AND prepends extra words into the same paragraph, rewrapping earlier lines.
  liveBubble.remove();
  elements.delete("stream-working:run-rewrap:item-1");
  textElements.delete("stream-working:run-rewrap:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:rewrap-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedParagraph = savedText.appendChild(document.createElement("p"));
  savedParagraph.style.cssText = "margin:0;width:240px;font-size:14px;line-height:24px";
  const mergedPrefix =
    "Merged earlier segment prepended to the start of the saved paragraph causing multiple extra wrapped lines above the reading marker. ";
  savedParagraph.textContent = `${mergedPrefix}${leadWords}${readingMarker}${tailWords}`;
  elements.set("msg:id:rewrap-saved", savedBubble);
  textElements.set("msg:id:rewrap-saved", savedText);

  position.reconcile();
  expect(measureMarkerTop(savedParagraph)).toBeCloseTo(beforeMarkerTop, 0);
});

it("excludes a duplicate located outside an unwrapped overflow-x:auto code block viewport", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-horiz:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.margin = "0";
  liveTarget.style.height = "140px";
  liveTarget.textContent = "HORIZONTAL_SCROLLPORT_MARKER";
  elements.set("stream-working:run-horiz:item-1", liveBubble);
  textElements.set("stream-working:run-horiz:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Finalization collapses activity and renders an unwrapped overflow-x:auto code block with a duplicate far to the right.
  liveBubble.remove();
  elements.delete("stream-working:run-horiz:item-1");
  textElements.delete("stream-working:run-horiz:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:horiz-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const codeViewport = savedText.appendChild(document.createElement("div"));
  codeViewport.className = "code-block-viewport";
  codeViewport.style.cssText = "width:260px;overflow-x:auto;white-space:pre";
  codeViewport.textContent = `${"const pad = 1; ".repeat(40)}HORIZONTAL_SCROLLPORT_MARKER`;

  const visibleTarget = savedText.appendChild(document.createElement("p"));
  visibleTarget.style.margin = "0";
  visibleTarget.style.height = "140px";
  visibleTarget.textContent = "HORIZONTAL_SCROLLPORT_MARKER";

  elements.set("msg:id:horiz-saved", savedBubble);
  textElements.set("msg:id:horiz-saved", savedText);

  position.reconcile();
  expect(visibleTarget.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("keeps a visible line near the bottom of a collapsed plain-text code preview anchored on save", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const codeSource = [
    "line 1: init bootstrap context",
    "line 2: load routing table",
    "line 3: warm session snapshot",
    "line 4: validate gateway token",
    "line 5: hydrate transcript rows",
    "line 6: UNIQUE_COLLAPSED_CODE_LINE_SIX",
    "line 7: UNIQUE_COLLAPSED_CODE_LINE_SEVEN",
    ...Array.from(
      { length: 14 },
      (_, i) => `line ${i + 8}: clipped source trailing payload ${"z".repeat(32)}`,
    ),
  ].join("\n");

  const makeCodeBubble = (key: string) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const preview = text.appendChild(document.createElement("pre"));
    preview.style.cssText =
      "margin:0;max-height:140px;overflow:hidden;line-height:20px;font-size:13px;white-space:pre";
    const code = preview.appendChild(document.createElement("code"));
    code.textContent = codeSource;
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:220px";
    trailing.textContent = "Trailing explanation below the collapsed code preview.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, code };
  };

  const measureLineTop = (code: HTMLElement, needle: string) => {
    const textNode = code.firstChild as Text;
    const idx = (textNode.nodeValue ?? "").indexOf(needle);
    const r = document.createRange();
    r.setStart(textNode, idx);
    r.setEnd(textNode, idx + needle.length);
    return r.getBoundingClientRect().top;
  };

  const live = makeCodeBubble("stream-working:run-code-edge:item-1");
  // Scroll so line 6 sits at the reading edge (line 7 is visible just below, lines 8-21 are clipped > 240 chars).
  viewport.scrollTop = Math.round(
    measureLineTop(live.code, "UNIQUE_COLLAPSED_CODE_LINE_SIX") -
      viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeLineTop = measureLineTop(live.code, "UNIQUE_COLLAPSED_CODE_LINE_SIX");

  // Finalization collapses activity above the code block and replaces stream-working with saved msg.
  live.bubble.remove();
  elements.delete("stream-working:run-code-edge:item-1");
  textElements.delete("stream-working:run-code-edge:item-1");
  activity.style.height = "20px";

  const saved = makeCodeBubble("msg:id:code-edge-saved");
  position.reconcile();
  expect(measureLineTop(saved.code, "UNIQUE_COLLAPSED_CODE_LINE_SIX")).toBeCloseTo(
    beforeLineTop,
    0,
  );
});

it("remaps a retired live anchor to an unmounted earlier split-turn fragment before range extraction", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:long-split";
  position["host"].virtualizer.elementsCache.set("agent-run:long-split", liveRow);
  rowIndexes.set("agent-run:long-split", 4);

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:long-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.cssText = "margin:0;height:140px";
  liveTarget.textContent = "See the guide for R&D details after long turn split.";
  elements.set("stream-working:long-split:item-1", liveBubble);
  textElements.set("stream-working:long-split:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();

  // Finalization splits the turn across two projected rows; the earlier fragment at index 0 has raw Markdown link syntax and is NOT mounted in DOM or virtual range [3..4].
  const earlierKey = "agent-run:long-split:part:group:msg-earlier";
  const nextKeys = [earlierKey, "row-1", "row-2", "row-3", "agent-run:long-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: earlierKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:earlier-fragment",
                message: {
                  role: "assistant",
                  content:
                    "See [the guide](https://example.com) for R&amp;D details after long turn split.",
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:long-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:later-fragment",
                message: { role: "assistant", content: "Trailing final summary in last fragment." },
              },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  // Range extraction MUST include index 0 (the unmounted earlier fragment) so the virtualizer mounts it!
  expect(extracted).toContain(0);
});

it("captures and restores the visible suffix of a horizontally scrolled live code line on save", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const makeScrolledCodeBubble = (key: string, scrollLeft: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:280px;overflow-x:auto;white-space:pre;line-height:28px;font-size:13px";
    const code = scroller.appendChild(document.createElement("code"));
    // Syntax-highlighted token <span>s where two lines share an ambiguous leading "123" token followed by a unique token on each line.
    for (let i = 1; i <= 6; i++) {
      const lineSpan = code.appendChild(document.createElement("span"));
      lineSpan.style.display = "block";
      const prefix = lineSpan.appendChild(document.createElement("span"));
      prefix.textContent = `${"const leftClipped = 9876543210; ".repeat(14)}`;
      const sharedNum = lineSpan.appendChild(document.createElement("span"));
      sharedNum.textContent = "123";
      const op = lineSpan.appendChild(document.createElement("span"));
      op.textContent = " + ";
      const uniqueTok = lineSpan.appendChild(document.createElement("span"));
      uniqueTok.textContent = `UNIQUE_TOKEN_LINE_${i}`;
    }
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:220px";
    trailing.textContent = "Trailing prose below horizontally scrolled code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    scroller.scrollLeft = scrollLeft;
    return { bubble, scroller, code };
  };

  const live = makeScrolledCodeBubble("stream-working:run-hscroll:item-1", 4000);
  const scrolledLeft = live.scroller.scrollLeft;
  expect(scrolledLeft).toBeGreaterThan(200);

  viewport.scrollTop = Math.round(
    live.scroller.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = live.scroller.getBoundingClientRect().top;

  // Finalization collapses activity above the code block and replaces stream-working with saved msg.
  live.bubble.remove();
  elements.delete("stream-working:run-hscroll:item-1");
  textElements.delete("stream-working:run-hscroll:item-1");
  activity.style.height = "20px";

  // Fresh saved code viewport mounts at its native scrollLeft === 0 (NOT pre-scrolled).
  const saved = makeScrolledCodeBubble("msg:id:hscroll-saved", 0);
  expect(saved.scroller.scrollLeft).toBe(0);
  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeCloseTo(scrolledLeft, 0);
  expect(saved.scroller.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("retains all matching split-turn fragments in extractRange so DOM visibility resolves clipped ambiguity", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:ambig-split";
  position["host"].virtualizer.elementsCache.set("agent-run:ambig-split", liveRow);
  rowIndexes.set("agent-run:ambig-split", 4);

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:ambig-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveTarget = liveText.appendChild(document.createElement("p"));
  liveTarget.style.cssText = "margin:0;height:160px";
  liveTarget.textContent = "See the guide for R&D details.";
  elements.set("stream-working:ambig-split:item-1", liveBubble);
  textElements.set("stream-working:ambig-split:item-1", liveText);

  viewport.scrollTop = Math.round(
    liveTarget.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = liveTarget.getBoundingClientRect().top;

  // Earlier unmounted fragment (index 0) has the visible paragraph; later fragment (index 4) has the same phrase clipped below a collapsed code preview.
  const earlierKey = "agent-run:ambig-split:part:group:msg-earlier";
  const nextKeys = [earlierKey, "row-1", "row-2", "row-3", "agent-run:ambig-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: earlierKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:earlier-visible",
                message: {
                  role: "assistant",
                  content: "See [the guide](https://example.com) for R&amp;D details.",
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:ambig-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:later-clipped",
                message: {
                  role: "assistant",
                  content:
                    "```text\nline1\nline2\nline3\nline4\nline5\nline6\nline7\nSee the guide for R&D details.\n```",
                },
              },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  // Both candidate fragments (0 and 4) must be retained so DOM visibility can eliminate the clipped duplicate!
  expect(extracted).toContain(0);
  expect(extracted).toContain(4);

  // Mount both candidate fragments and verify DOM visibility picks the earlier visible paragraph cleanly.
  liveBubble.remove();
  elements.delete("stream-working:ambig-split:item-1");
  textElements.delete("stream-working:ambig-split:item-1");

  const earlierRow = rows[1]!;
  earlierRow.style.height = "auto";
  earlierRow.textContent = "";
  earlierRow.dataset.virtualRowKey = earlierKey;
  position["host"].virtualizer.elementsCache.set(earlierKey, earlierRow);
  rowIndexes.set(earlierKey, 0);
  const earlierBubble = earlierRow.appendChild(document.createElement("div"));
  earlierBubble.dataset.messageId = "msg:id:earlier-visible";
  const earlierText = earlierBubble.appendChild(document.createElement("div"));
  earlierText.className = "chat-text";
  const earlierP = earlierText.appendChild(document.createElement("p"));
  earlierP.style.cssText = "margin:0;height:160px";
  earlierP.textContent = "See the guide for R&D details.";
  elements.set("msg:id:earlier-visible", earlierBubble);
  textElements.set("msg:id:earlier-visible", earlierText);

  const laterBubble = liveRow.appendChild(document.createElement("div"));
  laterBubble.dataset.messageId = "msg:id:later-clipped";
  const laterText = laterBubble.appendChild(document.createElement("div"));
  laterText.className = "chat-text";
  const collapsed = laterText.appendChild(document.createElement("div"));
  collapsed.style.cssText = "max-height:80px;overflow:hidden;line-height:20px";
  for (let i = 1; i <= 6; i++) {
    const line = collapsed.appendChild(document.createElement("div"));
    line.textContent = `clipped filler ${i}`;
  }
  const clippedDup = collapsed.appendChild(document.createElement("div"));
  clippedDup.textContent = "See the guide for R&D details.";
  elements.set("msg:id:later-clipped", laterBubble);
  textElements.set("msg:id:later-clipped", laterText);

  position.reconcile();
  expect(earlierP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("anchors the top-third reading line when lines between viewport top and top-third rewrap on save", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "120px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:run-third:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;width:240px;font-size:14px;line-height:24px";
  const aboveThird =
    "Opening prose that sits near the top of the viewport above the top-third reading line before finalization rewraps it. ";
  const atThird = "TOP_THIRD_ANCHOR_MARKER stays pinned at the top-third reading coordinate.";
  const belowThird =
    " Trailing prose continues below the top-third reading line so the viewport stays scrollable.";
  liveP.textContent = `${aboveThird}${atThird}${belowThird}`;
  elements.set("stream-working:run-third:item-1", liveBubble);
  textElements.set("stream-working:run-third:item-1", liveText);

  const measureMarkerTop = (p: HTMLElement) => {
    const tn = p.firstChild as Text;
    const idx = (tn.nodeValue ?? "").indexOf("TOP_THIRD_ANCHOR_MARKER");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + "TOP_THIRD_ANCHOR_MARKER".length);
    return r.getBoundingClientRect().top;
  };

  // Position the paragraph so its start is visible near viewport top while TOP_THIRD_ANCHOR_MARKER sits at viewport.top + clientHeight / 3.
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureMarkerTop(liveP) - thirdY);
  position.capture();
  const beforeMarkerTop = measureMarkerTop(liveP);

  liveBubble.remove();
  elements.delete("stream-working:run-third:item-1");
  textElements.delete("stream-working:run-third:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:third-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;width:240px;font-size:14px;line-height:24px";
  const extraWrappedLead =
    "Extra merged words between the viewport top and the top-third reading line force additional wrapping above the marker. ";
  savedP.textContent = `${extraWrappedLead}${aboveThird}${atThird}${belowThird}`;
  elements.set("msg:id:third-saved", savedBubble);
  textElements.set("msg:id:third-saved", savedText);

  position.reconcile();
  expect(measureMarkerTop(savedP)).toBeCloseTo(beforeMarkerTop, 0);
});

it("widens capture from a visible repeated code token span to its containing code element", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const makeBlockTokenCodeBubble = (key: string) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:280px;overflow-x:auto;white-space:pre;line-height:28px;font-size:13px";
    const code = scroller.appendChild(document.createElement("code"));
    // Each line starts with a visible inline-block token "123" (so readingContent lands directly on <span>123</span>) followed by a distinguishing sibling token.
    for (let i = 1; i <= 6; i++) {
      const line = code.appendChild(document.createElement("div"));
      const repeated = line.appendChild(document.createElement("span"));
      repeated.style.display = "inline-block";
      repeated.textContent = "123";
      const op = line.appendChild(document.createElement("span"));
      op.textContent = " + ";
      const unique = line.appendChild(document.createElement("span"));
      unique.textContent = `DISTINGUISHING_SIBLING_${i}`;
    }
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:220px";
    trailing.textContent = "Trailing prose below token-span code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, scroller };
  };

  const live = makeBlockTokenCodeBubble("stream-working:run-tok:item-1");
  viewport.scrollTop = Math.round(
    live.scroller.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeTop = live.scroller.getBoundingClientRect().top;

  live.bubble.remove();
  elements.delete("stream-working:run-tok:item-1");
  textElements.delete("stream-working:run-tok:item-1");
  activity.style.height = "20px";

  const saved = makeBlockTokenCodeBubble("msg:id:tok-saved");
  position.reconcile();
  expect(saved.scroller.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});
