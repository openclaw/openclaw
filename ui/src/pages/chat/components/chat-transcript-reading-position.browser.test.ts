import { Virtualizer } from "@tanstack/virtual-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseMarkdownJson } from "../../../components/markdown-json.ts";
import { toSanitizedJsonHtml, toSanitizedMarkdownHtml } from "../../../components/markdown.ts";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import {
  observeTranscriptOffset,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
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
      layerElement: undefined,
      queueAfterCommit: (effect) => presented() && queued.push(effect),
    },
    messageElements: { elements, textElements, workingIndicators: new Set() },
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

  const makeScrolledCodeBubble = (key: string, scrollLeft: number, prependExtraLines = 0) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:280px;overflow-x:auto;white-space:pre;line-height:28px;font-size:13px";
    const code = scroller.appendChild(document.createElement("code"));
    for (let e = 1; e <= prependExtraLines; e++) {
      const extraLine = code.appendChild(document.createElement("span"));
      extraLine.style.display = "block";
      extraLine.textContent = `${"const insertedAbove = 0; ".repeat(18)}EXTRA_ABOVE_${e}`;
    }
    const tokenSpans = new Map<number, HTMLElement>();
    // Syntax-highlighted token <span>s where lines share an ambiguous leading "123" token followed by a unique token on each line.
    for (let i = 1; i <= 6; i++) {
      const lineSpan = code.appendChild(document.createElement("span"));
      lineSpan.style.display = "block";
      const prefix = lineSpan.appendChild(document.createElement("span"));
      prefix.textContent = "const leftClipped = 9876543210; ".repeat(14);
      const sharedNum = lineSpan.appendChild(document.createElement("span"));
      sharedNum.textContent = "123";
      const op = lineSpan.appendChild(document.createElement("span"));
      op.textContent = " + ";
      const uniqueTok = lineSpan.appendChild(document.createElement("span"));
      uniqueTok.textContent = `UNIQUE_TOKEN_LINE_${i}`;
      tokenSpans.set(i, uniqueTok);
    }
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:220px";
    trailing.textContent = "Trailing prose below horizontally scrolled code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    scroller.scrollLeft = scrollLeft;
    return { bubble, scroller, code, tokenSpans };
  };

  const live = makeScrolledCodeBubble("stream-working:run-hscroll:item-1", 4000, 0);
  const scrolledLeft = live.scroller.scrollLeft;
  expect(scrolledLeft).toBeGreaterThan(200);

  viewport.scrollTop = Math.round(
    live.scroller.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  // Reading line at top + clientHeight / 3 (~133px) crosses line 5 (4*28=112..140); assert that exact token span!
  const targetLineIndex = 5;
  const beforeTokenTop = live.tokenSpans.get(targetLineIndex)!.getBoundingClientRect().top;

  // Finalization collapses activity AND prepends 2 extra code lines inside the saved code block, shifting line 5 relative to the scroller.
  live.bubble.remove();
  elements.delete("stream-working:run-hscroll:item-1");
  textElements.delete("stream-working:run-hscroll:item-1");
  activity.style.height = "20px";

  // Fresh saved code viewport mounts at its native scrollLeft === 0 (NOT pre-scrolled).
  const saved = makeScrolledCodeBubble("msg:id:hscroll-saved", 0, 2);
  expect(saved.scroller.scrollLeft).toBe(0);
  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeCloseTo(scrolledLeft, 0);
  const savedTokenRect = saved.tokenSpans.get(targetLineIndex)!.getBoundingClientRect();
  const savedViewportRect = saved.scroller.getBoundingClientRect();
  expect(savedTokenRect.top).toBeCloseTo(beforeTokenTop, 0);
  expect(savedTokenRect.left).toBeGreaterThanOrEqual(savedViewportRect.left - 1);
  expect(savedTokenRect.right).toBeLessThanOrEqual(savedViewportRect.right + 1);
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

  const makeBlockTokenCodeBubble = (key: string, extraLeadingLines: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:280px;overflow-x:auto;white-space:pre;line-height:28px;font-size:13px";
    const code = scroller.appendChild(document.createElement("code"));
    for (let e = 0; e < extraLeadingLines; e++) {
      const extra = code.appendChild(document.createElement("div"));
      const repeated = extra.appendChild(document.createElement("span"));
      repeated.style.display = "inline-block";
      repeated.textContent = "123";
      const op = extra.appendChild(document.createElement("span"));
      op.textContent = " + ";
      const extraName = extra.appendChild(document.createElement("span"));
      extraName.textContent = `EXTRA_LEADING_LINE_${e}`;
    }
    let firstDistinguishingLine: HTMLElement | null = null;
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
      if (i === 1) {
        firstDistinguishingLine = line;
      }
    }
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:220px";
    trailing.textContent = "Trailing prose below token-span code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, scroller, firstDistinguishingLine: firstDistinguishingLine! };
  };

  const live = makeBlockTokenCodeBubble("stream-working:run-tok:item-1", 0);
  viewport.scrollTop = Math.round(
    live.firstDistinguishingLine.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
  );
  position.capture();
  const beforeMarkerTop = live.firstDistinguishingLine.getBoundingClientRect().top;

  live.bubble.remove();
  elements.delete("stream-working:run-tok:item-1");
  textElements.delete("stream-working:run-tok:item-1");
  activity.style.height = "20px";

  // Insert 2 extra lines above DISTINGUISHING_SIBLING_1 in the saved code block so a code-box fallback fails.
  const saved = makeBlockTokenCodeBubble("msg:id:tok-saved", 2);
  position.reconcile();
  expect(saved.firstDistinguishingLine.getBoundingClientRect().top).toBeCloseTo(beforeMarkerTop, 0);
  expect(saved.scroller.getBoundingClientRect().top).toBeLessThan(beforeMarkerTop - 40);
});

it("anchors the plain top-third line of a mixed Markdown paragraph when an inline span sits on a later line", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "120px";

  const plainAtThird = "PLAIN_TOP_THIRD_MARKER stays anchored even when a bold link sits below.";
  const makeMixedParagraph = (key: string, extraAbove: string, widthPx: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const p = text.appendChild(document.createElement("p"));
    p.style.cssText = `margin:0;width:${widthPx}px;font-size:14px;line-height:24px`;
    p.append(
      document.createTextNode(
        `${extraAbove}Opening plain prose above the top-third line before reaching ${plainAtThird} Additional plain prose continues across several wrapped lines before the inline formatting begins `,
      ),
    );
    const laterStrong = p.appendChild(document.createElement("strong"));
    laterStrong.textContent = "Formatted span on a later line";
    p.append(
      document.createTextNode(
        " trailing context fills additional lines below so the viewport remains scrollable.",
      ),
    );
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, p };
  };

  const measurePlainTop = (p: HTMLElement) => {
    const tn = p.firstChild as Text;
    const idx = (tn.nodeValue ?? "").indexOf("PLAIN_TOP_THIRD_MARKER");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + "PLAIN_TOP_THIRD_MARKER".length);
    return r.getBoundingClientRect().top;
  };

  const live = makeMixedParagraph("stream-working:run-mixed:item-1", "", 240);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measurePlainTop(live.p) - thirdY);
  position.capture();
  const beforePlainTop = measurePlainTop(live.p);

  live.bubble.remove();
  elements.delete("stream-working:run-mixed:item-1");
  textElements.delete("stream-working:run-mixed:item-1");
  activity.style.height = "20px";

  // Finalization prepends text above the plain line and rewraps the paragraph so the later <strong> shifts further down.
  const saved = makeMixedParagraph(
    "msg:id:mixed-saved",
    "Prepended lead words rewrapping above the reading line. ",
    190,
  );
  position.reconcile();
  expect(measurePlainTop(saved.p)).toBeCloseTo(beforePlainTop, 0);
});

it("discovers and restores a collapsed provisional bare-JSON MessageJson tree summary on save", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-node > summary { display: block; line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:json-split";
  position["host"].virtualizer.elementsCache.set("agent-run:json-split", liveRow);
  rowIndexes.set("agent-run:json-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const bareJson = '{"name":"test","items":[1,true,null]}';
  const parsedJson = parseMarkdownJson(bareJson)!;
  const renderedHtml = toSanitizedJsonHtml(parsedJson, {
    codeBlockInteraction: "interactive",
  });

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-seg:json-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = renderedHtml;
  const liveDetails = liveText.querySelector<HTMLDetailsElement>(".code-block-json-node")!;
  liveDetails.open = false;
  const liveSummary = liveDetails.querySelector<HTMLElement>("summary")!;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "Trailing prose below JSON tree.";
  elements.set("stream-seg:json-split:item-1", liveBubble);
  textElements.set("stream-seg:json-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeSummaryTop = liveSummary.getBoundingClientRect().top;

  const earlierKey = "agent-run:json-split:part:group:msg-json";
  const nextKeys = [earlierKey, "row-1", "row-2", "row-3", "agent-run:json-split"];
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
                key: "msg:id:json-earlier",
                message: {
                  role: "assistant",
                  content: bareJson,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:json-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:json-later",
                message: { role: "assistant", content: "Done inspecting payload." },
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
  expect(extracted).toContain(0);

  // Mount the saved interactive JSON tree inside the DISTINCT extracted fragment row (rows[0]),
  // starting with its default open=true state (CSS hides "Object (2 keys)").
  liveBubble.remove();
  elements.delete("stream-seg:json-split:item-1");
  textElements.delete("stream-seg:json-split:item-1");
  activity.style.height = "20px";

  const fragmentRow = rows[0]!;
  fragmentRow.style.height = "auto";
  fragmentRow.textContent = "";
  fragmentRow.dataset.virtualRowKey = earlierKey;
  position["host"].virtualizer.elementsCache.set(earlierKey, fragmentRow);
  rowIndexes.set(earlierKey, 0);

  const savedSpacer = fragmentRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "160px";
  const savedBubble = fragmentRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:json-earlier";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = renderedHtml;
  const savedDetails = savedText.querySelector<HTMLDetailsElement>(".code-block-json-node")!;
  expect(savedDetails.open).toBe(true);
  const savedTrailing = savedText.appendChild(document.createElement("p"));
  savedTrailing.style.cssText = "margin:0;height:240px";
  savedTrailing.textContent = "Trailing prose below JSON tree.";
  elements.set("msg:id:json-earlier", savedBubble);
  textElements.set("msg:id:json-earlier", savedText);

  position.reconcile();
  expect(savedDetails.open).toBe(false);
  const savedSummary = savedDetails.querySelector<HTMLElement>("summary")!;
  expect(savedSummary.getBoundingClientRect().top).toBeCloseTo(beforeSummaryTop, 0);
});

it("keeps ambiguous short labels across 3+ split-turn fragments out of extractRange and skips committing a mounted duplicate", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-node > summary { display: block; line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[6]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:json-many";
  position["host"].virtualizer.elementsCache.set("agent-run:json-many", liveRow);
  rowIndexes.set("agent-run:json-many", 6);

  const jsonMarkdown = '```json\n{"a":1,"b":2}\n```';
  const renderedHtml = toSanitizedMarkdownHtml(jsonMarkdown, {
    codeBlockInteraction: "interactive",
  });

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-many:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = renderedHtml;
  const liveDetails = liveText.querySelector<HTMLDetailsElement>(".code-block-json-node")!;
  liveDetails.open = false;
  const liveSummary = liveDetails.querySelector<HTMLElement>("summary")!;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "Trailing prose below ambiguous JSON tree.";
  elements.set("stream-working:json-many:item-1", liveBubble);
  textElements.set("stream-working:json-many:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();

  const fragKeys = [
    "agent-run:json-many:part:group:f0",
    "agent-run:json-many:part:group:f1",
    "agent-run:json-many:part:group:f2",
    "agent-run:json-many:part:group:f3",
    "agent-run:json-many:part:group:f4",
  ];
  const nextKeys = [...fragKeys, "row-5", "agent-run:json-many"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...fragKeys.map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:json-many-${index}`,
                message: { role: "assistant", content: jsonMarkdown },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: "agent-run:json-many",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:json-many-last",
                message: { role: "assistant", content: "Final summary." },
              },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 5, endIndex: 6, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  // Bounded to at most 4 candidate rows at a time (indices 0..3) alongside the visible range.
  expect(extracted).toEqual([0, 1, 2, 3, 5, 6]);

  // Mount the first bounded batch of duplicates; reconcile must detect >1 visible match,
  // mark the turn ambiguous, clear candidates, and NOT collapse any JSON tree.
  liveBubble.remove();
  elements.delete("stream-working:json-many:item-1");
  textElements.delete("stream-working:json-many:item-1");

  const mountedDetails: HTMLDetailsElement[] = [];
  for (let i = 0; i < 4; i++) {
    const slotRow = rows[i]!;
    slotRow.style.height = "auto";
    slotRow.textContent = "";
    slotRow.dataset.virtualRowKey = fragKeys[i]!;
    position["host"].virtualizer.elementsCache.set(fragKeys[i]!, slotRow);
    rowIndexes.set(fragKeys[i]!, i);
    const dupBubble = slotRow.appendChild(document.createElement("div"));
    dupBubble.dataset.messageId = `msg:id:json-many-${i}`;
    const dupText = dupBubble.appendChild(document.createElement("div"));
    dupText.className = "chat-text";
    dupText.innerHTML = renderedHtml;
    const dupDetails = dupText.querySelector<HTMLDetailsElement>(".code-block-json-node")!;
    expect(dupDetails.open).toBe(true);
    mountedDetails.push(dupDetails);
    elements.set(`msg:id:json-many-${i}`, dupBubble);
    textElements.set(`msg:id:json-many-${i}`, dupText);
  }

  position.reconcile();
  for (const details of mountedDetails) {
    expect(details.open).toBe(true);
  }
  expect(
    position.extractRange(
      { startIndex: 5, endIndex: 6, overscan: 0, count: nextKeys.length },
      nextIndexes,
    ),
  ).toEqual([5, 6]);
});

it("preserves the signed negative scrollLeft of right-to-left unwrapped code on save", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const makeRtlCodeBubble = (key: string, extraLeadingLines: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.dir = "rtl";
    scroller.style.cssText =
      "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
    const pre = scroller.appendChild(document.createElement("pre"));
    pre.style.cssText = "margin:0;white-space:pre";
    const code = pre.appendChild(document.createElement("code"));
    const lines = [
      ...Array.from(
        { length: extraLeadingLines },
        (_, i) => `extra_rtl_line_${i} ${".".repeat(80)}`,
      ),
      `RTL_UNIQUE_LEFT_MARKER_777 ${"x".repeat(90)} 123`,
      `RTL_OTHER_LINE_888 ${"y".repeat(90)} 123`,
    ];
    code.textContent = lines.join("\n");
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:240px";
    trailing.textContent = "Trailing prose below RTL code block.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, scroller, code };
  };

  const live = makeRtlCodeBubble("stream-working:run-rtl:item-1", 0);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(live.scroller.getBoundingClientRect().top - thirdY);
  // Scroll in RTL away from start so scrollLeft is negative.
  live.scroller.scrollLeft = -(live.scroller.scrollWidth - live.scroller.clientWidth);
  expect(live.scroller.scrollLeft).toBeLessThan(0);
  const beforeScrollLeft = live.scroller.scrollLeft;

  const measureMarkerTop = (code: HTMLElement) => {
    const tn = code.firstChild as Text;
    const idx = (tn.nodeValue ?? "").indexOf("RTL_UNIQUE_LEFT_MARKER_777");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + "RTL_UNIQUE_LEFT_MARKER_777".length);
    return r.getBoundingClientRect().top;
  };

  position.capture();
  const beforeTop = measureMarkerTop(live.code);

  live.bubble.remove();
  elements.delete("stream-working:run-rtl:item-1");
  textElements.delete("stream-working:run-rtl:item-1");
  activity.style.height = "20px";

  // Fresh saved RTL code viewport mounts at scrollLeft === 0 with 2 extra lines above the marker.
  const saved = makeRtlCodeBubble("msg:id:rtl-saved", 2);
  expect(saved.scroller.scrollLeft).toBe(0);

  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeLessThan(0);
  expect(saved.scroller.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureMarkerTop(saved.code)).toBeCloseTo(beforeTop, 0);
});

it("bounds per-scroll text traversal deep inside a 500-token highlighted code block", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[1]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const bubble = runRow.appendChild(document.createElement("div"));
  bubble.dataset.messageId = "stream-working:run-deep:item-1";
  const text = bubble.appendChild(document.createElement("div"));
  text.className = "chat-text";
  const pre = text.appendChild(document.createElement("pre"));
  pre.style.cssText = "margin:0;font-family:monospace;font-size:13px;line-height:20px";
  const code = pre.appendChild(document.createElement("code"));
  let targetSpan: HTMLElement | null = null;
  for (let i = 0; i < 500; i++) {
    const lineSpan = code.appendChild(document.createElement("span"));
    lineSpan.style.display = "block";
    lineSpan.textContent = `token_${i} = value_${i};`;
    if (i === 400) {
      targetSpan = lineSpan;
    }
  }
  elements.set("stream-working:run-deep:item-1", bubble);
  textElements.set("stream-working:run-deep:item-1", text);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(targetSpan!.getBoundingClientRect().top - thirdY);

  const nextNodeSpy = vi.spyOn(TreeWalker.prototype, "nextNode");
  const textContentSpy = vi.spyOn(Node.prototype, "textContent", "get");
  nextNodeSpy.mockClear();
  textContentSpy.mockClear();
  onTestFinished(() => {
    nextNodeSpy.mockRestore();
    textContentSpy.mockRestore();
  });

  position.capture();
  expect(textContentSpy).not.toHaveBeenCalled();
  expect(nextNodeSpy.mock.calls.length).toBeGreaterThan(0);
  expect(nextNodeSpy.mock.calls.length).toBeLessThan(25);
});

it("excludes clipped code lines below line 7 before rejecting an ambiguous split turn", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:clipped-split";
  position["host"].virtualizer.elementsCache.set("agent-run:clipped-split", liveRow);
  rowIndexes.set("agent-run:clipped-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "UNIQUE_VISIBLE_ANSWER_LINE_42";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:clipped-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const leadP = liveText.appendChild(document.createElement("p"));
  leadP.style.cssText = "margin:0;height:80px";
  leadP.textContent = "Lead context above the visible answer.";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "Trailing prose below answer.";
  elements.set("stream-working:clipped-split:item-1", liveBubble);
  textElements.set("stream-working:clipped-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const makeLongCodeWithClippedCopy = (tag: string) =>
    [
      "```ts",
      ...Array.from(
        { length: 9 },
        (_, i) => `const visible_or_header_line_${tag}_${i + 1} = ${i};`,
      ),
      `const hidden_${tag} = "${targetPhrase}";`,
      `const tail_line_${tag} = true;`,
      "```",
    ].join("\n");

  const answerKey = "agent-run:clipped-split:part:group:answer";
  const clippedKey1 = "agent-run:clipped-split:part:group:clipped1";
  const clippedKey2 = "agent-run:clipped-split:part:group:clipped2";
  const nextKeys = [answerKey, clippedKey1, clippedKey2, "row-3", "agent-run:clipped-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:clipped-answer",
                message: {
                  role: "assistant",
                  content: `Lead context above the visible answer.\n\n${targetPhrase}`,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: clippedKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:clipped-code-1",
                message: { role: "assistant", content: makeLongCodeWithClippedCopy("a") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: clippedKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:clipped-code-2",
                message: { role: "assistant", content: makeLongCodeWithClippedCopy("b") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:clipped-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:clipped-final",
                message: { role: "assistant", content: "Done." },
              },
            ],
          },
        ],
      },
    },
  ];

  // Only the visible answer fragment matches (lines 8+ in both collapsed code blocks are excluded).
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:clipped-split:item-1");
  textElements.delete("stream-working:clipped-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:clipped-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedLead = savedText.appendChild(document.createElement("p"));
  savedLead.style.cssText = "margin:0;height:200px";
  savedLead.textContent = "Lead context above the visible answer.";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetPhrase;
  elements.set("msg:id:clipped-answer", savedBubble);
  textElements.set("msg:id:clipped-answer", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("excludes hidden JSON copies in inactive Raw viewports and closed branches before rejecting a split turn", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:hidden-json-split";
  position["host"].virtualizer.elementsCache.set("agent-run:hidden-json-split", liveRow);
  rowIndexes.set("agent-run:hidden-json-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "VISIBLE_JSON_PHRASE_88";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:hidden-json-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const leadP = liveText.appendChild(document.createElement("p"));
  leadP.style.cssText = "margin:0;height:80px";
  leadP.textContent = "Lead context above visible answer.";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "Trailing prose below visible answer.";
  elements.set("stream-working:hidden-json-split:item-1", liveBubble);
  textElements.set("stream-working:hidden-json-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // Depth >= 2 branches start closed in MessageJson, and Raw viewport is hidden by CSS.
  const deepClosedJson = (tag: string) =>
    JSON.stringify({
      outer: {
        inner: {
          deep: `${targetPhrase}_${tag}`,
        },
      },
    });

  const answerKey = "agent-run:hidden-json-split:part:group:answer";
  const hiddenJsonKey1 = "agent-run:hidden-json-split:part:group:json1";
  const hiddenJsonKey2 = "agent-run:hidden-json-split:part:group:json2";
  const nextKeys = [
    answerKey,
    hiddenJsonKey1,
    hiddenJsonKey2,
    "row-3",
    "agent-run:hidden-json-split",
  ];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:hidden-json-answer",
                message: {
                  role: "assistant",
                  content: `Lead context above visible answer.\n\n${targetPhrase}`,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: hiddenJsonKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:hidden-json-1",
                message: { role: "assistant", content: deepClosedJson("a") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: hiddenJsonKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:hidden-json-2",
                message: { role: "assistant", content: deepClosedJson("b") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:hidden-json-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:hidden-json-final",
                message: { role: "assistant", content: "Done." },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:hidden-json-split:item-1");
  textElements.delete("stream-working:hidden-json-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:hidden-json-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedLead = savedText.appendChild(document.createElement("p"));
  savedLead.style.cssText = "margin:0;height:200px";
  savedLead.textContent = "Lead context above visible answer.";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetPhrase;
  elements.set("msg:id:hidden-json-answer", savedBubble);
  textElements.set("msg:id:hidden-json-answer", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("refreshes the reading anchor after horizontal-only code scrolling without moving the outer transcript", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const virtualizer = position["host"].virtualizer;
  const endAnchor = new TranscriptEndAnchor((effect) => effect());
  const stopObserving = observeTranscriptOffset(
    {
      state: position["host"].offsetState,
      getScrollElement: () => viewport,
      hasPrepend: () => false,
      readerMoved: () => {},
      releaseAnchor: () => position.release(),
      motionSettled: () => position.settle(),
      endAnchor,
      canFollowEnd: () => false,
      isProgrammaticScroll: () => false,
      cancelScroll: () => {},
      onLayoutCorrection: () => {},
      invalidate: () => {},
      onOffset: () => {},
      onReaderScroll: () => {},
      onComposerLayout: () => {},
      onNestedScroll: (target) => position.refreshNestedScroll(target),
    },
    virtualizer,
    () => {},
  );
  onTestFinished(stopObserving);

  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const makeCodeBubble = (key: string, extraLeadingLines: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
    const pre = scroller.appendChild(document.createElement("pre"));
    pre.style.cssText = "margin:0;white-space:pre";
    const code = pre.appendChild(document.createElement("code"));
    const pad = " ".repeat(90);
    const lines = [
      ...Array.from({ length: extraLeadingLines }, (_, i) => `extra_line_${i}${pad}000`),
      `123${pad}HORIZ_ONLY_DRAG_TARGET_999`,
      `123${pad}HORIZ_OTHER_LINE_888`,
    ];
    code.textContent = lines.join("\n");
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:240px";
    trailing.textContent = "Trailing prose below horizontal code block.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, scroller, code };
  };

  const live = makeCodeBubble("stream-working:run-horiz:item-1", 0);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  // 1. Scroll vertically first while horizontal scrollLeft === 0 and let capture settle.
  viewport.scrollTop = Math.round(live.scroller.getBoundingClientRect().top - thirdY);
  expect(live.scroller.scrollLeft).toBe(0);
  position.capture();

  // 2. Drag ONLY the nested code block's horizontal scrollbar without moving viewport.scrollTop
  //    and without calling position.capture() manually.
  const draggedOffset = live.scroller.scrollWidth - live.scroller.clientWidth;
  expect(draggedOffset).toBeGreaterThan(100);
  live.scroller.scrollLeft = draggedOffset;
  live.scroller.dispatchEvent(new Event("scroll"));

  const measureMarkerTop = (code: HTMLElement) => {
    const tn = code.firstChild as Text;
    const idx = (tn.nodeValue ?? "").indexOf("HORIZ_ONLY_DRAG_TARGET_999");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + "HORIZ_ONLY_DRAG_TARGET_999".length);
    return r.getBoundingClientRect().top;
  };
  const beforeTop = measureMarkerTop(live.code);

  // 3. Finalize into a fresh saved code viewport starting at scrollLeft === 0.
  live.bubble.remove();
  elements.delete("stream-working:run-horiz:item-1");
  textElements.delete("stream-working:run-horiz:item-1");
  activity.style.height = "20px";

  const saved = makeCodeBubble("msg:id:horiz-saved", 2);
  expect(saved.scroller.scrollLeft).toBe(0);

  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeCloseTo(draggedOffset, 0);
  expect(measureMarkerTop(saved.code)).toBeCloseTo(beforeTop, 0);
});

it("anchors an active streaming bare-JSON reply when finalization switches from Markdown text to MessageJson tree", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:bare-json-stream";
  position["host"].virtualizer.elementsCache.set("agent-run:bare-json-stream", liveRow);
  rowIndexes.set("agent-run:bare-json-stream", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const compactJson = '{"name":"streaming-payload","items":[1,true,null]}';

  // During isStreaming: true, bare JSON renders through Markdown as literal compact text.
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:bare-json-stream:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = compactJson;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:bare-json-stream:item-1", liveBubble);
  textElements.set("stream-working:bare-json-stream:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const earlierKey = "agent-run:bare-json-stream:part:group:saved-json";
  const nextKeys = [earlierKey, "row-1", "row-2", "row-3", "agent-run:bare-json-stream"];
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
                key: "msg:id:bare-json-saved",
                message: { role: "assistant", content: compactJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:bare-json-stream",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:bare-json-tail",
                message: { role: "assistant", content: "Completed." },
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
  expect(extracted).toContain(0);

  // Finalization switches renderer to MessageJson (formatted tree + hidden Raw viewport).
  liveBubble.remove();
  elements.delete("stream-working:bare-json-stream:item-1");
  textElements.delete("stream-working:bare-json-stream:item-1");
  activity.style.height = "20px";

  const fragmentRow = rows[0]!;
  fragmentRow.style.height = "auto";
  fragmentRow.textContent = "";
  fragmentRow.dataset.virtualRowKey = earlierKey;
  position["host"].virtualizer.elementsCache.set(earlierKey, fragmentRow);
  rowIndexes.set(earlierKey, 0);

  const savedSpacer = fragmentRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "180px";
  const savedBubble = fragmentRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:bare-json-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const parsed = parseMarkdownJson(compactJson)!;
  savedText.innerHTML = toSanitizedJsonHtml(parsed, { codeBlockInteraction: "interactive" });
  const savedTrailing = savedText.appendChild(document.createElement("p"));
  savedTrailing.style.cssText = "margin:0;height:240px";
  savedTrailing.textContent = "Trailing space.";
  elements.set("msg:id:bare-json-saved", savedBubble);
  textElements.set("msg:id:bare-json-saved", savedText);

  position.reconcile();
  const savedTree = savedText.querySelector<HTMLElement>(".code-block-json-tree")!;
  expect(savedTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("excludes Markdown toolbar labels such as Tree from split-turn discovery and mounted resolution", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:toolbar-tree";
  position["host"].virtualizer.elementsCache.set("agent-run:toolbar-tree", liveRow);
  rowIndexes.set("agent-run:toolbar-tree", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:toolbar-tree:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const leadP = liveText.appendChild(document.createElement("p"));
  leadP.style.cssText = "margin:0;height:80px";
  leadP.textContent = "Lead context above the answer.";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = "Tree";
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:toolbar-tree:item-1", liveBubble);
  textElements.set("stream-working:toolbar-tree:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const jsonMarkdown = '```json\n{"alpha":1,"beta":2}\n```';
  const answerKey = "agent-run:toolbar-tree:part:group:answer";
  const jsonKey1 = "agent-run:toolbar-tree:part:group:json1";
  const jsonKey2 = "agent-run:toolbar-tree:part:group:json2";
  const nextKeys = [answerKey, jsonKey1, jsonKey2, "row-3", "agent-run:toolbar-tree"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:toolbar-answer",
                message: { role: "assistant", content: "Lead context above the answer.\n\nTree" },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: jsonKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:toolbar-json-1",
                message: { role: "assistant", content: jsonMarkdown },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: jsonKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:toolbar-json-2",
                message: { role: "assistant", content: jsonMarkdown },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:toolbar-tree",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:toolbar-final",
                message: { role: "assistant", content: "Done." },
              },
            ],
          },
        ],
      },
    },
  ];

  // Interactive JSON blocks render a "Tree" mode button; toolbar labels must not compete with the sole answer fragment.
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:toolbar-tree:item-1");
  textElements.delete("stream-working:toolbar-tree:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  // Mount BOTH a JSON bubble (with a "Tree" toolbar button) AND the real "Tree" answer bubble;
  // only the answer bubble may match!
  const toolbarBubble = liveRow.appendChild(document.createElement("div"));
  toolbarBubble.dataset.messageId = "msg:id:toolbar-json-1";
  const toolbarText = toolbarBubble.appendChild(document.createElement("div"));
  toolbarText.className = "chat-text";
  toolbarText.innerHTML = toSanitizedMarkdownHtml(jsonMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:toolbar-json-1", toolbarBubble);
  textElements.set("msg:id:toolbar-json-1", toolbarText);

  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:toolbar-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedLead = savedText.appendChild(document.createElement("p"));
  savedLead.style.cssText = "margin:0;height:200px";
  savedLead.textContent = "Lead context above the answer.";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = "Tree";
  elements.set("msg:id:toolbar-answer", savedBubble);
  textElements.set("msg:id:toolbar-answer", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves whitespace inside JSON string values so A B does not collide with AB on save", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const spacedJson = '{"name":"A B"}';
  const unspacedJson = '{"name":"AB"}';

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-space:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = spacedJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-space:item-1", liveBubble);
  textElements.set("stream-working:json-space:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:json-space:item-1");
  textElements.delete("stream-working:json-space:item-1");
  activity.style.height = "20px";

  // Mount BOTH competing saved MessageJson bubbles ("AB" first, then "A B").
  const wrongBubble = runRow.appendChild(document.createElement("div"));
  wrongBubble.dataset.messageId = "msg:id:json-ab";
  const wrongText = wrongBubble.appendChild(document.createElement("div"));
  wrongText.className = "chat-text";
  wrongText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(unspacedJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-ab", wrongBubble);
  textElements.set("msg:id:json-ab", wrongText);

  const rightBubble = runRow.appendChild(document.createElement("div"));
  rightBubble.dataset.messageId = "msg:id:json-a-b";
  const rightText = rightBubble.appendChild(document.createElement("div"));
  rightText.className = "chat-text";
  rightText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(spacedJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-a-b", rightBubble);
  textElements.set("msg:id:json-a-b", rightText);

  position.reconcile();
  const rightTree = rightText.querySelector<HTMLElement>(".code-block-json-tree")!;
  expect(rightTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("anchors nested bare-JSON source text to its visible collapsed summary when MessageJson collapses depth >= 2 on save", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-node > summary { display: block; line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const nestedJson = JSON.stringify({
    outer: {
      inner: {
        nestedKey: "NESTED_VALUE_42",
      },
    },
  });

  // Live streaming bare JSON renders compact plain text (depth >= 2 is visible as source text).
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-nested:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.dataset.readingJsonSource = "true";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;width:220px;word-break:break-all;line-height:24px";
  liveP.textContent = nestedJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-nested:item-1", liveBubble);
  textElements.set("stream-working:json-nested:item-1", liveText);

  // Scroll so the reading line sits on "NESTED_VALUE_42" inside the live bare JSON.
  const tn = liveP.firstChild as Text;
  const idx = (tn.nodeValue ?? "").indexOf("NESTED_VALUE_42");
  const r = document.createRange();
  r.setStart(tn, idx);
  r.setEnd(tn, idx + "NESTED_VALUE_42".length);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(r.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = r.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:json-nested:item-1");
  textElements.delete("stream-working:json-nested:item-1");
  activity.style.height = "20px";

  // Saved MessageJson renders depth >= 2 ("inner") collapsed by default.
  const savedBubble = runRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:json-nested-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(nestedJson)!, {
    codeBlockInteraction: "interactive",
  });
  const closedDetails = Array.from(
    savedText.querySelectorAll<HTMLDetailsElement>(".code-block-json-node"),
  ).find((d) => !d.open)!;
  expect(closedDetails).toBeDefined();
  elements.set("msg:id:json-nested-saved", savedBubble);
  textElements.set("msg:id:json-nested-saved", savedText);

  position.reconcile();
  const closedSummary = closedDetails.querySelector<HTMLElement>("summary")!;
  expect(closedSummary.getBoundingClientRect().top).toBeCloseTo(beforeTop, 1);
});

it("captures visible Hebrew RTL glyphs scrolled into the middle and restores signed negative scrollLeft on save", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const virtualizer = position["host"].virtualizer;
  const endAnchor = new TranscriptEndAnchor((effect) => effect());
  const stopObserving = observeTranscriptOffset(
    {
      state: position["host"].offsetState,
      getScrollElement: () => viewport,
      hasPrepend: () => false,
      readerMoved: () => {},
      releaseAnchor: () => position.release(),
      motionSettled: () => position.settle(),
      endAnchor,
      canFollowEnd: () => false,
      isProgrammaticScroll: () => false,
      cancelScroll: () => {},
      onLayoutCorrection: () => {},
      invalidate: () => {},
      onOffset: () => {},
      onReaderScroll: () => {},
      onComposerLayout: () => {},
      onNestedScroll: (target) => position.refreshNestedScroll(target),
    },
    virtualizer,
    () => {},
  );
  onTestFinished(stopObserving);

  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const hebrewMiddleMarker = "סמן_אמצעי_עברי_ייחודי";
  const makeHebrewRtlBubble = (key: string, extraLeadingLines: number) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.dir = "rtl";
    scroller.style.cssText =
      "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
    const pre = scroller.appendChild(document.createElement("pre"));
    pre.style.cssText = "margin:0;white-space:pre";
    const code = pre.appendChild(document.createElement("code"));
    const padRight = "שלום עולם בדיקה ארוכה מאוד של טקסט עברי לפני האמצע ".repeat(4);
    const padLeft = " המשך טקסט עברי ארוך מאוד אחרי הסמן האמצעי לבדיקת גלילה".repeat(4);
    const lines = [
      ...Array.from(
        { length: extraLeadingLines },
        (_, i) => `${padRight}שורה_נוספת_${i}${padLeft}`,
      ),
      `${padRight}${hebrewMiddleMarker}${padLeft}`,
      `${padRight}שורה_אחרת_לגמרי${padLeft}`,
    ];
    code.textContent = lines.join("\n");
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:240px";
    trailing.textContent = "Trailing prose below Hebrew RTL code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, scroller, code };
  };

  const live = makeHebrewRtlBubble("stream-working:run-hebrew:item-1", 0);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  // 1. Settle vertical scroll first at scrollLeft === 0.
  viewport.scrollTop = Math.round(live.scroller.getBoundingClientRect().top - thirdY);
  position.capture();

  // 2. Scroll horizontally into the middle of the Hebrew line (negative scrollLeft) WITHOUT moving outer viewport.
  const midScrollLeft = -Math.round((live.scroller.scrollWidth - live.scroller.clientWidth) / 2);
  expect(midScrollLeft).toBeLessThan(-100);
  live.scroller.scrollLeft = midScrollLeft;
  live.scroller.dispatchEvent(new Event("scroll"));

  const measureHebrewTop = (code: HTMLElement) => {
    const tn = code.firstChild as Text;
    const idx = (tn.nodeValue ?? "").indexOf(hebrewMiddleMarker);
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + hebrewMiddleMarker.length);
    return r.getBoundingClientRect().top;
  };
  const beforeTop = measureHebrewTop(live.code);

  live.bubble.remove();
  elements.delete("stream-working:run-hebrew:item-1");
  textElements.delete("stream-working:run-hebrew:item-1");
  activity.style.height = "20px";

  const saved = makeHebrewRtlBubble("msg:id:hebrew-saved", 2);
  expect(saved.scroller.scrollLeft).toBe(0);

  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeLessThan(0);
  expect(saved.scroller.scrollLeft).toBeCloseTo(midScrollLeft, 0);
  expect(measureHebrewTop(saved.code)).toBeCloseTo(beforeTop, 0);
});

it("preserves runs of spaces inside JSON string values so A  B does not collide with A B on save", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const doubleSpaceJson = '{"name": "A  B"}';
  const singleSpaceJson = '{"name": "A B"}';

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-dblspace:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  liveP.textContent = doubleSpaceJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-dblspace:item-1", liveBubble);
  textElements.set("stream-working:json-dblspace:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:json-dblspace:item-1");
  textElements.delete("stream-working:json-dblspace:item-1");
  activity.style.height = "20px";

  // Mount BOTH competing saved MessageJson bubbles ("A B" first, then "A  B").
  const wrongBubble = runRow.appendChild(document.createElement("div"));
  wrongBubble.dataset.messageId = "msg:id:json-single-space";
  const wrongText = wrongBubble.appendChild(document.createElement("div"));
  wrongText.className = "chat-text";
  wrongText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(singleSpaceJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-single-space", wrongBubble);
  textElements.set("msg:id:json-single-space", wrongText);

  const rightBubble = runRow.appendChild(document.createElement("div"));
  rightBubble.dataset.messageId = "msg:id:json-double-space";
  const rightText = rightBubble.appendChild(document.createElement("div"));
  rightText.className = "chat-text";
  rightText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(doubleSpaceJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-double-space", rightBubble);
  textElements.set("msg:id:json-double-space", rightText);

  position.reconcile();
  const rightTree = rightText.querySelector<HTMLElement>(".code-block-json-tree")!;
  expect(rightTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("keeps horizontally clipped code copies out of split-turn ambiguity", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:horiz-clip-split";
  position["host"].virtualizer.elementsCache.set("agent-run:horiz-clip-split", liveRow);
  rowIndexes.set("agent-run:horiz-clip-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "PROSE_ONLY_VISIBLE_TARGET_77";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:horiz-clip-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const leadP = liveText.appendChild(document.createElement("p"));
  leadP.style.cssText = "margin:0;height:80px";
  leadP.textContent = "Lead context above prose answer.";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:horiz-clip-split:item-1", liveBubble);
  textElements.set("stream-working:horiz-clip-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // Narrow pane (400 px, ~45 cols visible): copy at column 65 is horizontally clipped and excluded.
  const longPrefix = "x".repeat(65);
  const makeHorizontallyClippedCode = (tag: string) =>
    ["```text", `${longPrefix}_${tag}_${targetPhrase}`, "```"].join("\n");

  const answerKey = "agent-run:horiz-clip-split:part:group:answer";
  const codeKey1 = "agent-run:horiz-clip-split:part:group:code1";
  const codeKey2 = "agent-run:horiz-clip-split:part:group:code2";
  const nextKeys = [answerKey, codeKey1, codeKey2, "row-3", "agent-run:horiz-clip-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-clip-answer",
                message: {
                  role: "assistant",
                  content: `Lead context above prose answer.\n\n${targetPhrase}`,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-clip-code-1",
                message: { role: "assistant", content: makeHorizontallyClippedCode("a") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-clip-code-2",
                message: { role: "assistant", content: makeHorizontallyClippedCode("b") },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:horiz-clip-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-clip-final",
                message: { role: "assistant", content: "Done." },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:horiz-clip-split:item-1");
  textElements.delete("stream-working:horiz-clip-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:horiz-clip-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedLead = savedText.appendChild(document.createElement("p"));
  savedLead.style.cssText = "margin:0;height:200px";
  savedLead.textContent = "Lead context above prose answer.";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetPhrase;
  elements.set("msg:id:horiz-clip-answer", savedBubble);
  textElements.set("msg:id:horiz-clip-answer", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers an unwrapped code answer past column 80 in a wide pane", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "1000px";
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:wide-code-split";
  position["host"].virtualizer.elementsCache.set("agent-run:wide-code-split", liveRow);
  rowIndexes.set("agent-run:wide-code-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const wideCodeLine = `${"a".repeat(86)}WIDE_COL90_MARKER`;
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wide-code-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const livePre = liveText.appendChild(document.createElement("pre"));
  livePre.style.cssText = "margin:0;font-family:monospace;font-size:13px;line-height:24px";
  const liveCode = livePre.appendChild(document.createElement("code"));
  liveCode.textContent = wideCodeLine;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:wide-code-split:item-1", liveBubble);
  textElements.set("stream-working:wide-code-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(livePre.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = livePre.getBoundingClientRect().top;

  const codeKey = "agent-run:wide-code-split:part:group:code";
  const nextKeys = [codeKey, "row-1", "row-2", "row-3", "agent-run:wide-code-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: codeKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide-code-answer",
                message: { role: "assistant", content: `\`\`\`text\n${wideCodeLine}\n\`\`\`` },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:wide-code-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide-code-tail",
                message: { role: "assistant", content: "Done." },
              },
            ],
          },
        ],
      },
    },
  ];

  // In a 1000 px wide pane (~120 cols visible), column 90 fits and MUST NOT be dropped!
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:wide-code-split:item-1");
  textElements.delete("stream-working:wide-code-split:item-1");
  activity.style.height = "20px";

  const codeRow = rows[0]!;
  codeRow.style.height = "auto";
  codeRow.textContent = "";
  codeRow.dataset.virtualRowKey = codeKey;
  position["host"].virtualizer.elementsCache.set(codeKey, codeRow);
  rowIndexes.set(codeKey, 0);

  const savedSpacer = codeRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = codeRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:wide-code-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedPre = savedText.appendChild(document.createElement("pre"));
  savedPre.style.cssText = "margin:0;font-family:monospace;font-size:13px;line-height:24px";
  const savedCode = savedPre.appendChild(document.createElement("code"));
  savedCode.textContent = wideCodeLine;
  elements.set("msg:id:wide-code-answer", savedBubble);
  textElements.set("msg:id:wide-code-answer", savedText);

  position.reconcile();
  expect(savedPre.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("matches single-space JSON literals exactly so A B does not collide with saved A  B", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const singleSpaceJson = '{"name": "A B"}';
  const doubleSpaceJson = '{"name": "A  B"}';

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-singlespace:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  liveP.textContent = singleSpaceJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-singlespace:item-1", liveBubble);
  textElements.set("stream-working:json-singlespace:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:json-singlespace:item-1");
  textElements.delete("stream-working:json-singlespace:item-1");
  activity.style.height = "20px";

  // Mount competing saved double-space JSON first, then the exact single-space JSON.
  const wrongBubble = runRow.appendChild(document.createElement("div"));
  wrongBubble.dataset.messageId = "msg:id:json-double-space-competing";
  const wrongText = wrongBubble.appendChild(document.createElement("div"));
  wrongText.className = "chat-text";
  wrongText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(doubleSpaceJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-double-space-competing", wrongBubble);
  textElements.set("msg:id:json-double-space-competing", wrongText);

  const rightBubble = runRow.appendChild(document.createElement("div"));
  rightBubble.dataset.messageId = "msg:id:json-single-space-exact";
  const rightText = rightBubble.appendChild(document.createElement("div"));
  rightText.className = "chat-text";
  rightText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(singleSpaceJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-single-space-exact", rightBubble);
  textElements.set("msg:id:json-single-space-exact", rightText);

  position.reconcile();
  const rightTree = rightText.querySelector<HTMLElement>(".code-block-json-tree")!;
  expect(rightTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("caps detached code clip to the 980px assistant column in a 1440px transcript", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "1440px";
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:wide1440-col-cap";
  position["host"].virtualizer.elementsCache.set("agent-run:wide1440-col-cap", liveRow);
  rowIndexes.set("agent-run:wide1440-col-cap", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "PROSE_TARGET_BEYOND_980PX_CODE_CAP";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wide1440-col-cap:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:wide1440-col-cap:item-1", liveBubble);
  textElements.set("stream-working:wide1440-col-cap:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // In a 1440px transcript, the assistant column caps at 980px (~119 cols), so column 135 is clipped.
  const beyond980Prefix = "z".repeat(135);
  const answerKey = "agent-run:wide1440-col-cap:part:group:answer";
  const codeKey1 = "agent-run:wide1440-col-cap:part:group:code1";
  const codeKey2 = "agent-run:wide1440-col-cap:part:group:code2";
  const nextKeys = [answerKey, codeKey1, codeKey2, "row-3", "agent-run:wide1440-col-cap"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide1440-prose",
                message: { role: "assistant", content: targetPhrase },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide1440-code1",
                message: {
                  role: "assistant",
                  content: `\`\`\`text\n${beyond980Prefix}_1_${targetPhrase}\n\`\`\``,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide1440-code2",
                message: {
                  role: "assistant",
                  content: `\`\`\`text\n${beyond980Prefix}_2_${targetPhrase}\n\`\`\``,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:wide1440-col-cap",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wide1440-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:wide1440-col-cap:item-1");
  textElements.delete("stream-working:wide1440-col-cap:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedSpacer = answerRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:wide1440-prose";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetPhrase;
  elements.set("msg:id:wide1440-prose", savedBubble);
  textElements.set("msg:id:wide1440-prose", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("clips split-turn detached code to the scrolled window when horizontalScrollLeft is non-zero", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:horiz-scrolled-split";
  position["host"].virtualizer.elementsCache.set("agent-run:horiz-scrolled-split", liveRow);
  rowIndexes.set("agent-run:horiz-scrolled-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetMarker = "SCROLLED_WINDOW_ONLY_88";
  const targetLine = `${"p".repeat(40)}${targetMarker}${"q".repeat(40)}`;
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:horiz-scrolled-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveScroller = liveText.appendChild(document.createElement("div"));
  liveScroller.className = "code-block-viewport";
  liveScroller.style.cssText =
    "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:24px";
  const livePre = liveScroller.appendChild(document.createElement("pre"));
  livePre.style.cssText = "margin:0;white-space:pre";
  const liveCode = livePre.appendChild(document.createElement("code"));
  liveCode.textContent = targetLine;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:horiz-scrolled-split:item-1", liveBubble);
  textElements.set("stream-working:horiz-scrolled-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveScroller.getBoundingClientRect().top - thirdY);
  // Scroll right to column ~38 (past col 0, well before col 120).
  liveScroller.scrollLeft = 290;
  position.capture();
  const beforeTop = liveScroller.getBoundingClientRect().top;

  const answerKey = "agent-run:horiz-scrolled-split:part:group:answer";
  const offLeftKey = "agent-run:horiz-scrolled-split:part:group:offleft";
  const offRightKey = "agent-run:horiz-scrolled-split:part:group:offright";
  const nextKeys = [answerKey, offLeftKey, offRightKey, "row-3", "agent-run:horiz-scrolled-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-scrolled-answer",
                message: { role: "assistant", content: `\`\`\`text\n${targetLine}\n\`\`\`` },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: offLeftKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-scrolled-offleft",
                message: {
                  role: "assistant",
                  // At col 0 — outside the scrolled [37..65] window!
                  content: `\`\`\`text\n${targetMarker}${"x".repeat(120)}\n\`\`\``,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: offRightKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-scrolled-offright",
                message: {
                  role: "assistant",
                  // At col 115 — outside the scrolled [37..65] window!
                  content: `\`\`\`text\n${"y".repeat(115)}${targetMarker}\n\`\`\``,
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:horiz-scrolled-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-scrolled-tail",
                message: { role: "assistant", content: "Done." },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:horiz-scrolled-split:item-1");
  textElements.delete("stream-working:horiz-scrolled-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedSpacer = answerRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:horiz-scrolled-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedScroller = savedText.appendChild(document.createElement("div"));
  savedScroller.className = "code-block-viewport";
  savedScroller.style.cssText =
    "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:24px";
  const savedPre = savedScroller.appendChild(document.createElement("pre"));
  savedPre.style.cssText = "margin:0;white-space:pre";
  const savedCode = savedPre.appendChild(document.createElement("code"));
  savedCode.textContent = targetLine;
  elements.set("msg:id:horiz-scrolled-answer", savedBubble);
  textElements.set("msg:id:horiz-scrolled-answer", savedText);

  expect(savedScroller.scrollLeft).toBe(0);
  position.reconcile();
  expect(savedScroller.scrollLeft).toBeCloseTo(290, 0);
  expect(savedScroller.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("expands tabs to tab stops when excluding horizontally clipped code copies in split-turn discovery", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:tab-clip-split";
  position["host"].virtualizer.elementsCache.set("agent-run:tab-clip-split", liveRow);
  rowIndexes.set("agent-run:tab-clip-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "TAB_VISIBLE_CODE_TARGET_91";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:tab-clip-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const livePre = liveText.appendChild(document.createElement("pre"));
  livePre.style.cssText = "margin:0;font-family:monospace;font-size:13px;line-height:24px";
  const liveCode = livePre.appendChild(document.createElement("code"));
  liveCode.textContent = targetPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:tab-clip-split:item-1", liveBubble);
  textElements.set("stream-working:tab-clip-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(livePre.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = livePre.getBoundingClientRect().top;

  // In a 400px narrow pane (~45 cols), 8 leading tabs expand to column 64 (outside scrollport).
  const tabClipped1 = `\`\`\`text\n${"\t".repeat(8)}copy1_${targetPhrase}\n\`\`\``;
  const tabClipped2 = `\`\`\`text\n${"\t".repeat(8)}copy2_${targetPhrase}\n\`\`\``;
  const answerKey = "agent-run:tab-clip-split:part:group:answer";
  const tabKey1 = "agent-run:tab-clip-split:part:group:tab1";
  const tabKey2 = "agent-run:tab-clip-split:part:group:tab2";
  const nextKeys = [answerKey, tabKey1, tabKey2, "row-3", "agent-run:tab-clip-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:tab-visible-answer",
                message: { role: "assistant", content: `\`\`\`text\n${targetPhrase}\n\`\`\`` },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: tabKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:tab-clipped-1",
                message: { role: "assistant", content: tabClipped1 },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: tabKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:tab-clipped-2",
                message: { role: "assistant", content: tabClipped2 },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:tab-clip-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:tab-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:tab-clip-split:item-1");
  textElements.delete("stream-working:tab-clip-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedSpacer = answerRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:tab-visible-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedPre = savedText.appendChild(document.createElement("pre"));
  savedPre.style.cssText = "margin:0;font-family:monospace;font-size:13px;line-height:24px";
  const savedCode = savedPre.appendChild(document.createElement("code"));
  savedCode.textContent = targetPhrase;
  elements.set("msg:id:tab-visible-answer", savedBubble);
  textElements.set("msg:id:tab-visible-answer", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedPre.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("keeps split-turn ambiguity when 1 prose and 2 genuinely visible fenced code fragments all match", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:prose-code-ambig";
  position["host"].virtualizer.elementsCache.set("agent-run:prose-code-ambig", liveRow);
  rowIndexes.set("agent-run:prose-code-ambig", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const sharedPhrase = "SHARED_VISIBLE_PROSE_AND_CODE";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:prose-code-ambig:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = sharedPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:prose-code-ambig:item-1", liveBubble);
  textElements.set("stream-working:prose-code-ambig:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const scrollBefore = viewport.scrollTop;

  const proseKey = "agent-run:prose-code-ambig:part:group:prose";
  const codeKey1 = "agent-run:prose-code-ambig:part:group:code1";
  const codeKey2 = "agent-run:prose-code-ambig:part:group:code2";
  const nextKeys = [proseKey, codeKey1, codeKey2, "row-3", "agent-run:prose-code-ambig"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: proseKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:pca-prose", message: { role: "assistant", content: sharedPhrase } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:pca-code1",
                message: { role: "assistant", content: `\`\`\`text\n${sharedPhrase}\n\`\`\`` },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: codeKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:pca-code2",
                message: { role: "assistant", content: `\`\`\`text\n${sharedPhrase}\n\`\`\`` },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:prose-code-ambig",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:pca-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  // All 3 fragments visibly show sharedPhrase: all 3 mount so reconcile sees >1 visible match and stays ambiguous.
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);
  expect(extracted).toContain(1);
  expect(extracted).toContain(2);

  liveBubble.remove();
  elements.delete("stream-working:prose-code-ambig:item-1");
  textElements.delete("stream-working:prose-code-ambig:item-1");
  const proseSpacer = liveRow.appendChild(document.createElement("div"));
  proseSpacer.style.height = "180px";
  const proseBubble = liveRow.appendChild(document.createElement("div"));
  proseBubble.dataset.messageId = "msg:id:pca-prose";
  const proseText = proseBubble.appendChild(document.createElement("div"));
  proseText.className = "chat-text";
  const proseP = proseText.appendChild(document.createElement("p"));
  proseP.style.cssText = "margin:0;line-height:24px";
  proseP.textContent = sharedPhrase;
  elements.set("msg:id:pca-prose", proseBubble);
  textElements.set("msg:id:pca-prose", proseText);

  const codeRow1 = rows[1]!;
  codeRow1.style.height = "120px";
  codeRow1.textContent = "";
  codeRow1.dataset.virtualRowKey = codeKey1;
  position["host"].virtualizer.elementsCache.set(codeKey1, codeRow1);
  rowIndexes.set(codeKey1, 1);
  const codeBubble1 = codeRow1.appendChild(document.createElement("div"));
  codeBubble1.dataset.messageId = "msg:id:pca-code1";
  const codeText1 = codeBubble1.appendChild(document.createElement("div"));
  codeText1.className = "chat-text";
  codeText1.innerHTML = toSanitizedMarkdownHtml("```txt\n" + sharedPhrase + "\n```", {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:pca-code1", codeBubble1);
  textElements.set("msg:id:pca-code1", codeText1);

  position.reconcile();
  expect(viewport.scrollTop).toBe(scrollBefore);
});

it("preserves double spaces in a wrapped JSON string suffix ending at the closing quote", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const longPrefix = "prefix_word ".repeat(24);
  const doubleSpaceJson = `{"note": "${longPrefix}A  B:"}`;
  const compactCompetingJson = `{"note": "${longPrefix}AB:"}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-wrap-suffix:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;width:220px;line-height:24px;white-space:pre-wrap";
  liveP.textContent = doubleSpaceJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-wrap-suffix:item-1", liveBubble);
  textElements.set("stream-working:json-wrap-suffix:item-1", liveText);

  // Align the wrapped closing line (`A  B:"}`) right at the top-third reading line.
  const tn = liveP.firstChild as Text;
  const suffixIdx = (tn.nodeValue ?? "").indexOf('A  B:"}');
  const suffixRange = document.createRange();
  suffixRange.setStart(tn, suffixIdx);
  suffixRange.setEnd(tn, suffixIdx + 7);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(suffixRange.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = suffixRange.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:json-wrap-suffix:item-1");
  textElements.delete("stream-working:json-wrap-suffix:item-1");
  activity.style.height = "20px";

  // Mount competing saved "AB:" tree first, then the exact "A  B:" tree.
  const wrongBubble = runRow.appendChild(document.createElement("div"));
  wrongBubble.dataset.messageId = "msg:id:json-wrap-ab";
  const wrongText = wrongBubble.appendChild(document.createElement("div"));
  wrongText.className = "chat-text";
  wrongText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(compactCompetingJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-wrap-ab", wrongBubble);
  textElements.set("msg:id:json-wrap-ab", wrongText);

  const rightBubble = runRow.appendChild(document.createElement("div"));
  rightBubble.dataset.messageId = "msg:id:json-wrap-a-dbl-b";
  const rightText = rightBubble.appendChild(document.createElement("div"));
  rightText.className = "chat-text";
  rightText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(doubleSpaceJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-wrap-a-dbl-b", rightBubble);
  textElements.set("msg:id:json-wrap-a-dbl-b", rightText);

  position.reconcile();
  const rightTree = rightText.querySelector<HTMLElement>(".code-block-json-tree")!;
  const rightWalker = document.createTreeWalker(rightTree, NodeFilter.SHOW_TEXT);
  let savedSuffixTop: number | null = null;
  for (let n = rightWalker.nextNode(); n; n = rightWalker.nextNode()) {
    const idx = (n.nodeValue ?? "").indexOf('A  B:"');
    if (idx >= 0) {
      const r = document.createRange();
      r.setStart(n, idx);
      r.setEnd(n, idx + 6);
      savedSuffixTop = r.getBoundingClientRect().top;
      break;
    }
  }
  expect(savedSuffixTop).not.toBeNull();
  expect(savedSuffixTop!).toBeCloseTo(beforeTop, 0);
});

it("jumps straight to the visible horizontal token without scanning 400+ clipped same-line tokens", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const buildCodeBubble = (key: string) => {
    const bubble = runRow.appendChild(document.createElement("div"));
    bubble.dataset.messageId = key;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    const scroller = text.appendChild(document.createElement("div"));
    scroller.className = "code-block-viewport";
    scroller.style.cssText =
      "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
    const pre = scroller.appendChild(document.createElement("pre"));
    pre.style.cssText = "margin:0;white-space:pre";
    const code = pre.appendChild(document.createElement("code"));
    for (let i = 0; i < 500; i++) {
      const span = code.appendChild(document.createElement("span"));
      span.textContent = `tok_${String(i).padStart(3, "0")} `;
    }
    const trailing = text.appendChild(document.createElement("p"));
    trailing.style.cssText = "margin:0;height:240px";
    trailing.textContent = "Trailing prose below 500-token single-line code.";
    elements.set(key, bubble);
    textElements.set(key, text);
    return { bubble, text, scroller, code };
  };

  const live = buildCodeBubble("stream-working:horiz-500-tokens:item-1");

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(live.scroller.getBoundingClientRect().top - thirdY);
  // Scroll horizontally past the first ~400 tokens on the single unwrapped line.
  const targetSpan = live.code.children[410] as HTMLElement;
  const expectedScrollLeft = Math.max(0, targetSpan.offsetLeft - 8);
  live.scroller.scrollLeft = expectedScrollLeft;
  const beforeTokenTop = targetSpan.getBoundingClientRect().top;

  const nextNodeSpy = vi.spyOn(TreeWalker.prototype, "nextNode");
  const textContentSpy = vi.spyOn(live.text, "textContent", "get");
  onTestFinished(() => {
    nextNodeSpy.mockRestore();
    textContentSpy.mockRestore();
  });

  nextNodeSpy.mockClear();
  position.capture();
  expect(nextNodeSpy.mock.calls.length).toBeLessThan(25);
  expect(textContentSpy).toHaveBeenCalledTimes(0);

  // Complete the saved handoff and verify token 410 stays anchored and scrollLeft is restored.
  live.bubble.remove();
  elements.delete("stream-working:horiz-500-tokens:item-1");
  textElements.delete("stream-working:horiz-500-tokens:item-1");
  activity.style.height = "20px";

  const saved = buildCodeBubble("msg:id:horiz-500-tokens-saved");
  expect(saved.scroller.scrollLeft).toBe(0);
  position.reconcile();
  expect(saved.scroller.scrollLeft).toBeCloseTo(expectedScrollLeft, 0);
  const savedTargetSpan = saved.code.children[410] as HTMLElement;
  expect(savedTargetSpan.getBoundingClientRect().top).toBeCloseTo(beforeTokenTop, 0);
});

it("preserves exact JSON literals in fenced Markdown blocks during split-turn discovery", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:fenced-json-split";
  position["host"].virtualizer.elementsCache.set("agent-run:fenced-json-split", liveRow);
  rowIndexes.set("agent-run:fenced-json-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const doubleSpaceLiteral = '{"name": "A  B"}';
  const singleSpaceLiteral = '{"name": "A B"}';

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:fenced-json-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  liveP.textContent = doubleSpaceLiteral;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:fenced-json-split:item-1", liveBubble);
  textElements.set("stream-working:fenced-json-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const exactKey = "agent-run:fenced-json-split:part:group:exact";
  const singleKey1 = "agent-run:fenced-json-split:part:group:sgl1";
  const singleKey2 = "agent-run:fenced-json-split:part:group:sgl2";
  const nextKeys = [exactKey, singleKey1, singleKey2, "row-3", "agent-run:fenced-json-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const makeFencedMd = (intro: string, json: string) => `${intro}\n\n\`\`\`json\n${json}\n\`\`\``;
  const projectedRows = [
    {
      kind: "item" as const,
      key: exactKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:fenced-json-exact",
                message: { role: "assistant", content: makeFencedMd("Exact:", doubleSpaceLiteral) },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: singleKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:fenced-json-sgl1",
                message: {
                  role: "assistant",
                  content: makeFencedMd("Other 1:", singleSpaceLiteral),
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: singleKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:fenced-json-sgl2",
                message: {
                  role: "assistant",
                  content: makeFencedMd("Other 2:", singleSpaceLiteral),
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:fenced-json-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:fenced-json-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  // Only exactKey has "A  B"; the two "A B" fenced JSON fragments must NOT cause ambiguity.
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:fenced-json-split:item-1");
  textElements.delete("stream-working:fenced-json-split:item-1");
  activity.style.height = "20px";

  const exactRow = rows[0]!;
  exactRow.style.height = "auto";
  exactRow.textContent = "";
  exactRow.dataset.virtualRowKey = exactKey;
  position["host"].virtualizer.elementsCache.set(exactKey, exactRow);
  rowIndexes.set(exactKey, 0);

  const savedSpacer = exactRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = exactRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:fenced-json-exact";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(makeFencedMd("Exact:", doubleSpaceLiteral), {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:fenced-json-exact", savedBubble);
  textElements.set("msg:id:fenced-json-exact", savedText);
  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  const savedTree = savedText.querySelector<HTMLElement>(".code-block-json-tree")!;
  expect(savedTree.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers an initially unmounted Hebrew RTL code fragment with negative horizontalScrollLeft", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:hebrew-split-rtl";
  position["host"].virtualizer.elementsCache.set("agent-run:hebrew-split-rtl", liveRow);
  rowIndexes.set("agent-run:hebrew-split-rtl", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const hebrewMarker = "סמן_פיצול_עברי_ייחודי_99";
  const padRight = "שלום עולם בדיקה ארוכה של טקסט עברי ".repeat(4);
  const padLeft = " המשך טקסט עברי ארוך אחרי הסמן".repeat(4);
  const hebrewLine = `${padRight}${hebrewMarker}${padLeft}`;

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:hebrew-split-rtl:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.dir = "rtl";
  const liveScroller = liveText.appendChild(document.createElement("div"));
  liveScroller.className = "code-block-viewport";
  liveScroller.dir = "rtl";
  liveScroller.style.cssText =
    "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
  const livePre = liveScroller.appendChild(document.createElement("pre"));
  livePre.style.cssText = "margin:0;white-space:pre";
  const liveCode = livePre.appendChild(document.createElement("code"));
  liveCode.textContent = hebrewLine;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "המשך טקסט מתחת לבלוק הקוד.";
  elements.set("stream-working:hebrew-split-rtl:item-1", liveBubble);
  textElements.set("stream-working:hebrew-split-rtl:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveScroller.getBoundingClientRect().top - thirdY);
  const midScrollLeft = -Math.round((liveScroller.scrollWidth - liveScroller.clientWidth) / 2);
  expect(midScrollLeft).toBeLessThan(-100);
  liveScroller.scrollLeft = midScrollLeft;
  position.capture();
  const beforeTop = liveScroller.getBoundingClientRect().top;

  const hebrewKey = "agent-run:hebrew-split-rtl:part:group:hebrew";
  const nextKeys = [hebrewKey, "row-1", "row-2", "row-3", "agent-run:hebrew-split-rtl"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const hebrewMarkdown = `כותרת בעברית\n\n\`\`\`text\n${hebrewLine}\n\`\`\``;
  const projectedRows = [
    {
      kind: "item" as const,
      key: hebrewKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:hebrew-split-saved",
                message: { role: "assistant", content: hebrewMarkdown },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:hebrew-split-rtl",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:hebrew-tail", message: { role: "assistant", content: "סיום." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:hebrew-split-rtl:item-1");
  textElements.delete("stream-working:hebrew-split-rtl:item-1");
  activity.style.height = "20px";

  const hebrewRow = rows[0]!;
  hebrewRow.style.height = "auto";
  hebrewRow.textContent = "";
  hebrewRow.dataset.virtualRowKey = hebrewKey;
  position["host"].virtualizer.elementsCache.set(hebrewKey, hebrewRow);
  rowIndexes.set(hebrewKey, 0);

  const savedSpacer = hebrewRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = hebrewRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:hebrew-split-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.dir = "rtl";
  const savedScroller = savedText.appendChild(document.createElement("div"));
  savedScroller.className = "code-block-viewport";
  savedScroller.dir = "rtl";
  savedScroller.style.cssText =
    "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
  const savedPre = savedScroller.appendChild(document.createElement("pre"));
  savedPre.style.cssText = "margin:0;white-space:pre";
  const savedCode = savedPre.appendChild(document.createElement("code"));
  savedCode.textContent = hebrewLine;
  elements.set("msg:id:hebrew-split-saved", savedBubble);
  textElements.set("msg:id:hebrew-split-saved", savedText);

  expect(savedScroller.scrollLeft).toBe(0);
  position.reconcile();
  expect(savedScroller.scrollLeft).toBeLessThan(0);
  expect(savedScroller.scrollLeft).toBeCloseTo(midScrollLeft, 0);
  expect(savedScroller.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("pre-filters non-matching fragments and stops layout work immediately after the 3rd match", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:bounded-remap";
  position["host"].virtualizer.elementsCache.set("agent-run:bounded-remap", liveRow);
  rowIndexes.set("agent-run:bounded-remap", 4);

  const phrase = "BOUNDED_DISCOVERY_NEEDLE_27";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:bounded-remap:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = phrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:bounded-remap:item-1", liveBubble);
  textElements.set("stream-working:bounded-remap:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();

  const fragments = [
    ...Array.from({ length: 20 }, (_, i) => ({
      key: `agent-run:bounded-remap:part:group:miss-${i}`,
      msgKey: `msg:id:miss-${i}`,
      content: `Unrelated tool output #${i} with different words.`,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      key: `agent-run:bounded-remap:part:group:hit-${i}`,
      msgKey: `msg:id:hit-${i}`,
      content: `Visible match #${i}: ${phrase}`,
    })),
  ];
  const nextKeys = [...fragments.map((f) => f.key), "agent-run:bounded-remap"];
  const projectedRows = [
    ...fragments.map((f) => ({
      kind: "item" as const,
      key: f.key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: f.msgKey, message: { role: "assistant", content: f.content } }],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: "agent-run:bounded-remap",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:bounded-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  const innerHtmlSetterSpy = vi.spyOn(Element.prototype, "innerHTML", "set");
  onTestFinished(() => innerHtmlSetterSpy.mockRestore());

  position.remap(new Map(), nextKeys, projectedRows);
  // Discovery is purely projection-based and performs zero offscreen innerHTML layout work.
  expect(innerHtmlSetterSpy).not.toHaveBeenCalled();
});

it("does not collapse spaces into AB when >16 inline spans separate the opening quote from A  B", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-many-spans:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;width:220px;line-height:24px;white-space:pre-wrap";
  liveP.append(document.createTextNode('{"note": "'));
  for (let i = 0; i < 20; i++) {
    const strong = liveP.appendChild(document.createElement("strong"));
    strong.textContent = `seg_${i} `;
  }
  const suffixText = document.createTextNode('A  B:"}');
  liveP.append(suffixText);
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:json-many-spans:item-1", liveBubble);
  textElements.set("stream-working:json-many-spans:item-1", liveText);

  const suffixRange = document.createRange();
  suffixRange.setStart(suffixText, 0);
  suffixRange.setEnd(suffixText, suffixText.length);
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(suffixRange.getBoundingClientRect().top - thirdY);
  position.capture();
  const scrollBefore = viewport.scrollTop;

  liveBubble.remove();
  elements.delete("stream-working:json-many-spans:item-1");
  textElements.delete("stream-working:json-many-spans:item-1");

  // Mount ONLY a competing saved "AB:" tree far below — unknown quote state must NOT match "AB:".
  const wrongSpacer = runRow.appendChild(document.createElement("div"));
  wrongSpacer.style.height = "200px";
  const wrongBubble = runRow.appendChild(document.createElement("div"));
  wrongBubble.dataset.messageId = "msg:id:json-many-spans-ab";
  const wrongText = wrongBubble.appendChild(document.createElement("div"));
  wrongText.className = "chat-text";
  wrongText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson('{"note": "prefix AB:"}')!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:json-many-spans-ab", wrongBubble);
  textElements.set("msg:id:json-many-spans-ab", wrongText);

  position.reconcile();
  expect(viewport.scrollTop).toBe(scrollBefore);
});

it("does not let closed JSON tree branches compete with an ordinary Markdown prose example", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:prose-vs-closed-json";
  position["host"].virtualizer.elementsCache.set("agent-run:prose-vs-closed-json", liveRow);
  rowIndexes.set("agent-run:prose-vs-closed-json", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const proseExample = 'Use "name": "A B" in your config.';
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:prose-vs-closed-json:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = proseExample;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:prose-vs-closed-json:item-1", liveBubble);
  textElements.set("stream-working:prose-vs-closed-json:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const proseKey = "agent-run:prose-vs-closed-json:part:group:prose";
  const closedKey1 = "agent-run:prose-vs-closed-json:part:group:closed1";
  const closedKey2 = "agent-run:prose-vs-closed-json:part:group:closed2";
  const nextKeys = [proseKey, closedKey1, closedKey2, "row-3", "agent-run:prose-vs-closed-json"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const closedBranchJson = JSON.stringify({ outer: { inner: { name: "A B" } } });
  const projectedRows = [
    {
      kind: "item" as const,
      key: proseKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:pvcj-prose", message: { role: "assistant", content: proseExample } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:pvcj-closed1",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:pvcj-closed2",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:prose-vs-closed-json",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:pvcj-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  // Closed JSON branches must NOT match an ordinary Markdown prose anchor.
  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:prose-vs-closed-json:item-1");
  textElements.delete("stream-working:prose-vs-closed-json:item-1");
  activity.style.height = "20px";

  const proseRow = rows[0]!;
  proseRow.style.height = "auto";
  proseRow.textContent = "";
  proseRow.dataset.virtualRowKey = proseKey;
  position["host"].virtualizer.elementsCache.set(proseKey, proseRow);
  rowIndexes.set(proseKey, 0);

  const savedSpacer = proseRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = proseRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:pvcj-prose";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = proseExample;
  elements.set("msg:id:pvcj-prose", savedBubble);
  textElements.set("msg:id:pvcj-prose", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("uses Markdown presentation for saved JSON messages with ordered images during split-turn discovery", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:json-with-image";
  position["host"].virtualizer.elementsCache.set("agent-run:json-with-image", liveRow);
  rowIndexes.set("agent-run:json-with-image", 4);

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:json-with-image:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson('{"a": 1, "b": 2}')!, {
    codeBlockInteraction: "interactive",
  });
  const liveDetails = liveText.querySelector<HTMLDetailsElement>("details.code-block-json-node")!;
  liveDetails.open = false;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:json-with-image:item-1", liveBubble);
  textElements.set("stream-working:json-with-image:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveDetails.getBoundingClientRect().top - thirdY);
  position.capture();

  const imageJsonKey = "agent-run:json-with-image:part:group:img";
  const nextKeys = [imageJsonKey, "row-1", "row-2", "row-3", "agent-run:json-with-image"];
  const projectedRows = [
    {
      kind: "item" as const,
      key: imageJsonKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:json-plus-image",
                message: {
                  role: "assistant",
                  content: [
                    { type: "text", text: '{"a": 1, "b": 2}' },
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "iVBORw0KGgo=",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:json-with-image",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:jwi-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  // Saved message has an ordered image so the real renderer mounts it as Markdown (NOT a JSON tree summary).
  const scrollBefore = viewport.scrollTop;
  position.remap(new Map(), nextKeys, projectedRows);
  liveBubble.remove();
  elements.delete("stream-working:json-with-image:item-1");
  textElements.delete("stream-working:json-with-image:item-1");

  const part0Row = rows[0]!;
  part0Row.style.height = "120px";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = imageJsonKey;
  position["host"].virtualizer.elementsCache.set(imageJsonKey, part0Row);
  rowIndexes.set(imageJsonKey, 0);
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.className = "chat-bubble chat-bubble--with-images";
  savedBubble.dataset.messageId = "msg:id:json-plus-image";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.margin = "0";
  savedP.textContent = '{"a": 1, "b": 2}';
  const savedImg = savedText.appendChild(document.createElement("div"));
  savedImg.className = "chat-message-images";
  elements.set("msg:id:json-plus-image", savedBubble);
  textElements.set("msg:id:json-plus-image", savedText);

  position.reconcile();
  expect(viewport.scrollTop).toBe(scrollBefore);
});

it("discovers an initially unmounted fragment whose word is split by inline Markdown emphasis", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:md-inline-word";
  position["host"].virtualizer.elementsCache.set("agent-run:md-inline-word", liveRow);
  rowIndexes.set("agent-run:md-inline-word", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:md-inline-word:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.innerHTML = "Check international routing.";
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:md-inline-word:item-1", liveBubble);
  textElements.set("stream-working:md-inline-word:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const targetKey = "agent-run:md-inline-word:part:group:target";
  const nextKeys = [targetKey, "row-1", "row-2", "row-3", "agent-run:md-inline-word"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: targetKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:md-inline-saved",
                message: { role: "assistant", content: "Check inter**national** routing." },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:md-inline-word",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:md-inline-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:md-inline-word:item-1");
  textElements.delete("stream-working:md-inline-word:item-1");
  activity.style.height = "20px";

  const targetRow = rows[0]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = targetKey;
  position["host"].virtualizer.elementsCache.set(targetKey, targetRow);
  rowIndexes.set(targetKey, 0);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:md-inline-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.style.lineHeight = "24px";
  savedText.innerHTML = toSanitizedMarkdownHtml("Check inter**national** routing.", {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:md-inline-saved", savedBubble);
  textElements.set("msg:id:md-inline-saved", savedText);

  position.reconcile();
  const savedP = savedText.querySelector<HTMLElement>("p")!;
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("does not remeasure split-turn fragments on unchanged transcript redraws", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:memo-remap";
  position["host"].virtualizer.elementsCache.set("agent-run:memo-remap", liveRow);
  rowIndexes.set("agent-run:memo-remap", 4);

  const needle = "CLIPPED_BELOW_LINE_SEVEN_MEMO_28";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:memo-remap:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = needle;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:memo-remap:item-1", liveBubble);
  textElements.set("stream-working:memo-remap:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();

  const clippedCode = [
    "```js",
    ...Array.from({ length: 10 }, (_, i) => (i === 9 ? `// ${needle}` : `const x${i} = ${i};`)),
    "```",
  ].join("\n");
  const fragments = Array.from({ length: 12 }, (_, i) => ({
    key: `agent-run:memo-remap:part:group:c-${i}`,
    msgKey: `msg:id:c-${i}`,
    content: clippedCode,
  }));
  const nextKeys = [...fragments.map((f) => f.key), "agent-run:memo-remap"];
  const projectedRows = [
    ...fragments.map((f) => ({
      kind: "item" as const,
      key: f.key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: f.msgKey, message: { role: "assistant", content: f.content } }],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: "agent-run:memo-remap",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:memo-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  const innerHtmlSetterSpy = vi.spyOn(Element.prototype, "innerHTML", "set");
  onTestFinished(() => innerHtmlSetterSpy.mockRestore());

  position.remap(new Map(), nextKeys, projectedRows);
  expect(innerHtmlSetterSpy.mock.calls.length).toBeLessThanOrEqual(8);

  innerHtmlSetterSpy.mockClear();
  // Unchanged redraw with the same projectedRows reference must perform 0 DOM measurements.
  position.remap(new Map(), nextKeys, projectedRows);
  expect(innerHtmlSetterSpy).toHaveBeenCalledTimes(0);
});

it("does not classify a Markdown paragraph starting with [Draft] as a JSON source", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:draft-bracket-prose";
  position["host"].virtualizer.elementsCache.set("agent-run:draft-bracket-prose", liveRow);
  rowIndexes.set("agent-run:draft-bracket-prose", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const draftProse = '[Draft]\n"name": "A B"';
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:draft-bracket-prose:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  liveP.textContent = draftProse;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:draft-bracket-prose:item-1", liveBubble);
  textElements.set("stream-working:draft-bracket-prose:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top + 24 - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const proseKey = "agent-run:draft-bracket-prose:part:group:prose";
  const closedKey1 = "agent-run:draft-bracket-prose:part:group:closed1";
  const closedKey2 = "agent-run:draft-bracket-prose:part:group:closed2";
  const nextKeys = [proseKey, closedKey1, closedKey2, "row-3", "agent-run:draft-bracket-prose"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const closedBranchJson = JSON.stringify({ outer: { inner: { name: "A B" } } });
  const projectedRows = [
    {
      kind: "item" as const,
      key: proseKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:draft-prose", message: { role: "assistant", content: draftProse } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:draft-closed1",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:draft-closed2",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:draft-bracket-prose",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:draft-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:draft-bracket-prose:item-1");
  textElements.delete("stream-working:draft-bracket-prose:item-1");
  activity.style.height = "20px";

  const proseRow = rows[0]!;
  proseRow.style.height = "auto";
  proseRow.textContent = "";
  proseRow.dataset.virtualRowKey = proseKey;
  position["host"].virtualizer.elementsCache.set(proseKey, proseRow);
  rowIndexes.set(proseKey, 0);

  const savedSpacer = proseRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = proseRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:draft-prose";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  savedP.textContent = draftProse;
  elements.set("msg:id:draft-prose", savedBubble);
  textElements.set("msg:id:draft-prose", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("enforces the quote-scan character budget inside a single long text node", () => {
  const { position, viewport, rows, elements, textElements } = readingPosition(0);
  const runRow = rows[2]!;
  runRow.style.height = "auto";
  runRow.textContent = "";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:single-node-budget:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const scroller = liveText.appendChild(document.createElement("div"));
  scroller.className = "code-block-viewport";
  scroller.style.cssText =
    "width:220px;overflow-x:auto;white-space:pre;font-family:monospace;font-size:13px;line-height:22px";
  const pre = scroller.appendChild(document.createElement("pre"));
  pre.style.cssText = "margin:0;white-space:pre";
  const code = pre.appendChild(document.createElement("code"));
  const longLine = `{"note":"${"x".repeat(5000)}A  B:"}`;
  code.textContent = longLine;
  const trailing = liveText.appendChild(document.createElement("p"));
  trailing.style.cssText = "margin:0;height:240px";
  trailing.textContent = "Trailing prose below 5000-char single text node.";
  elements.set("stream-working:single-node-budget:item-1", liveBubble);
  textElements.set("stream-working:single-node-budget:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(scroller.getBoundingClientRect().top - thirdY);
  scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;

  position.capture();
  expect(
    (position["anchor"] as { startsInsideJsonString?: unknown } | null)?.startsInsideJsonString,
  ).toBe("unknown");
});

it("clips wide interactive Markdown tables during split-turn discovery", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:wide-table-split";
  position["host"].virtualizer.elementsCache.set("agent-run:wide-table-split", liveRow);
  rowIndexes.set("agent-run:wide-table-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const targetPhrase = "TABLE_CLIPPED_CELL_TARGET_29";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wide-table-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:wide-table-split:item-1", liveBubble);
  textElements.set("stream-working:wide-table-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // 6-column interactive table where column 6 sits far beyond the 400px narrow viewport.
  const wideCol = "column_wide_content_12345";
  const wideTable = [
    "| C1 | C2 | C3 | C4 | C5 | C6 |",
    "| --- | --- | --- | --- | --- | --- |",
    `| ${wideCol} | ${wideCol} | ${wideCol} | ${wideCol} | ${wideCol} | ${targetPhrase} |`,
  ].join("\n");

  const answerKey = "agent-run:wide-table-split:part:group:answer";
  const tableKey1 = "agent-run:wide-table-split:part:group:table1";
  const tableKey2 = "agent-run:wide-table-split:part:group:table2";
  const nextKeys = [answerKey, tableKey1, tableKey2, "row-3", "agent-run:wide-table-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: answerKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wt-answer", message: { role: "assistant", content: targetPhrase } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: tableKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wt-table1", message: { role: "assistant", content: wideTable } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: tableKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wt-table2", message: { role: "assistant", content: wideTable } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:wide-table-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: "msg:id:wt-tail", message: { role: "assistant", content: "Done." } }],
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:wide-table-split:item-1");
  textElements.delete("stream-working:wide-table-split:item-1");
  activity.style.height = "20px";

  const answerRow = rows[0]!;
  answerRow.style.height = "auto";
  answerRow.textContent = "";
  answerRow.dataset.virtualRowKey = answerKey;
  position["host"].virtualizer.elementsCache.set(answerKey, answerRow);
  rowIndexes.set(answerKey, 0);

  const savedSpacer = answerRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = answerRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:wt-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetPhrase;
  elements.set("msg:id:wt-answer", savedBubble);
  textElements.set("msg:id:wt-answer", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers a short rendered Markdown line such as <= from &lt;=", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:short-entity-split";
  position["host"].virtualizer.elementsCache.set("agent-run:short-entity-split", liveRow);
  rowIndexes.set("agent-run:short-entity-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:short-entity-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = "<=";
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:short-entity-split:item-1", liveBubble);
  textElements.set("stream-working:short-entity-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const targetKey = "agent-run:short-entity-split:part:group:target";
  const nextKeys = [targetKey, "row-1", "row-2", "row-3", "agent-run:short-entity-split"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: targetKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:short-entity-saved",
                message: { role: "assistant", content: "&lt;=" },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:short-entity-split",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:short-entity-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:short-entity-split:item-1");
  textElements.delete("stream-working:short-entity-split:item-1");
  activity.style.height = "20px";

  const targetRow = rows[0]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = targetKey;
  position["host"].virtualizer.elementsCache.set(targetKey, targetRow);
  rowIndexes.set(targetKey, 0);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:short-entity-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.style.lineHeight = "24px";
  savedText.innerHTML = toSanitizedMarkdownHtml("&lt;=", { codeBlockInteraction: "interactive" });
  elements.set("msg:id:short-entity-saved", savedBubble);
  textElements.set("msg:id:short-entity-saved", savedText);

  position.reconcile();
  const savedP = savedText.querySelector<HTMLElement>("p")!;
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("treats an exhausted split-turn DOM measurement budget as incomplete instead of picking a partial early match", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:exhausted-budget";
  position["host"].virtualizer.elementsCache.set("agent-run:exhausted-budget", liveRow);
  rowIndexes.set("agent-run:exhausted-budget", 4);

  const needle = "BUDGET_EXHAUSTION_NEEDLE_29";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:exhausted-budget:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = needle;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:exhausted-budget:item-1", liveBubble);
  textElements.set("stream-working:exhausted-budget:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();

  const clippedCode = JSON.stringify({ outer: { inner: { hidden: needle } } });
  // 1 early visible match + 7 clipped code fragments (budget = 8) + 9th unchecked visible fragment.
  const fragments = [
    {
      key: "agent-run:exhausted-budget:part:group:early",
      msgKey: "msg:id:eb-early",
      content: needle,
    },
    ...Array.from({ length: 7 }, (_, i) => ({
      key: `agent-run:exhausted-budget:part:group:clip-${i}`,
      msgKey: `msg:id:eb-clip-${i}`,
      content: clippedCode,
    })),
    {
      key: "agent-run:exhausted-budget:part:group:late",
      msgKey: "msg:id:eb-late",
      content: needle,
    },
  ];
  const nextKeys = [...fragments.map((f) => f.key), "agent-run:exhausted-budget"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...fragments.map((f) => ({
      kind: "item" as const,
      key: f.key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: f.msgKey, message: { role: "assistant", content: f.content } }],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: "agent-run:exhausted-budget",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: "msg:id:eb-tail", message: { role: "assistant", content: "Done." } }],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 8, endIndex: 9, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  // Bounded to at most 4 candidate rows per batch (0..3) while remaining fragments wait in pending queue.
  expect(extracted).toEqual([0, 1, 2, 3, 8, 9]);
  expect(
    (position["anchor"] as { pendingCandidateRowKeys?: string[] } | null)?.pendingCandidateRowKeys
      ?.length,
  ).toBe(5);
});

it("does not authorize closed JSON branch matching for Markdown prose starting with [2026] Notes", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:year-bracket-prose";
  position["host"].virtualizer.elementsCache.set("agent-run:year-bracket-prose", liveRow);
  rowIndexes.set("agent-run:year-bracket-prose", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "140px";

  const yearProse = '[2026] Notes\n"name": "A B"';
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:year-bracket-prose:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  liveP.textContent = yearProse;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:year-bracket-prose:item-1", liveBubble);
  textElements.set("stream-working:year-bracket-prose:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top + 24 - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const proseKey = "agent-run:year-bracket-prose:part:group:prose";
  const closedKey1 = "agent-run:year-bracket-prose:part:group:closed1";
  const closedKey2 = "agent-run:year-bracket-prose:part:group:closed2";
  const nextKeys = [proseKey, closedKey1, closedKey2, "row-3", "agent-run:year-bracket-prose"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const closedBranchJson = JSON.stringify({ outer: { inner: { name: "A B" } } });
  const projectedRows = [
    {
      kind: "item" as const,
      key: proseKey,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:year-prose", message: { role: "assistant", content: yearProse } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey1,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:year-closed1",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: closedKey2,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:year-closed2",
                message: { role: "assistant", content: closedBranchJson },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:year-bracket-prose",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:year-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:year-bracket-prose:item-1");
  textElements.delete("stream-working:year-bracket-prose:item-1");
  activity.style.height = "20px";

  const proseRow = rows[0]!;
  proseRow.style.height = "auto";
  proseRow.textContent = "";
  proseRow.dataset.virtualRowKey = proseKey;
  position["host"].virtualizer.elementsCache.set(proseKey, proseRow);
  rowIndexes.set(proseKey, 0);

  const savedSpacer = proseRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = proseRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:year-prose";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px;white-space:pre-wrap";
  savedP.textContent = yearProse;
  elements.set("msg:id:year-prose", savedBubble);
  textElements.set("msg:id:year-prose", savedText);
  for (let i = 1; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("classifies streaming bare JSON from bubble data-message-text once at handoff without scanning live textContent", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:lazy-bare-json";
  position["host"].virtualizer.elementsCache.set("agent-run:lazy-bare-json", runRow);
  rowIndexes.set("agent-run:lazy-bare-json", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const nestedJson = JSON.stringify(
    {
      outer: {
        inner: {
          deepTarget: "lazy-bare-json-value",
        },
      },
    },
    null,
    2,
  );
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:lazy-bare-json:item-1";
  liveBubble.dataset.messageText = nestedJson;
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const pre = liveText.appendChild(document.createElement("pre"));
  pre.style.cssText = "margin:0;line-height:24px;white-space:pre";
  const code = pre.appendChild(document.createElement("code"));
  code.textContent = nestedJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:lazy-bare-json:item-1", liveBubble);
  textElements.set("stream-working:lazy-bare-json:item-1", liveText);

  let textContentReads = 0;
  const originalTextContent = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
  Object.defineProperty(liveText, "textContent", {
    configurable: true,
    get() {
      textContentReads += 1;
      return originalTextContent?.get?.call(this) ?? "";
    },
  });

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(pre.getBoundingClientRect().top + 72 - thirdY);
  position.capture();
  expect(textContentReads).toBe(0);
  const beforeTop = pre.getBoundingClientRect().top + 72;

  liveBubble.remove();
  elements.delete("stream-working:lazy-bare-json:item-1");
  textElements.delete("stream-working:lazy-bare-json:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:lazy-bare-json";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(nestedJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:lazy-bare-json", savedBubble);
  textElements.set("msg:id:lazy-bare-json", savedText);

  position.reconcile();
  const closedBranch = savedText.querySelector<HTMLElement>(
    "details.code-block-json-node:not([open]) > summary",
  );
  expect(closedBranch).not.toBeNull();
  expect(Math.abs(closedBranch!.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(4);
});

it("discovers a short rendered Markdown line with nonbreaking space such as A&nbsp;B", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:nbsp-line";
  position["host"].virtualizer.elementsCache.set("agent-run:nbsp-line", runRow);
  rowIndexes.set("agent-run:nbsp-line", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:nbsp-line:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = "A\u00a0B";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:nbsp-line:item-1", liveBubble);
  textElements.set("stream-working:nbsp-line:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const part0Key = "agent-run:nbsp-line:part:0";
  const nextKeys = [part0Key, "row-1", "row-2", "row-3", "agent-run:nbsp-line"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:nbsp-target", message: { role: "assistant", content: "A&nbsp;B" } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:nbsp-line",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:nbsp-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:nbsp-line:item-1");
  textElements.delete("stream-working:nbsp-line:item-1");
  activity.style.height = "20px";

  const part0Row = rows[0]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 0);

  const savedSpacer = part0Row.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:nbsp-target";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = "A\u00a0B";
  elements.set("msg:id:nbsp-target", savedBubble);
  textElements.set("msg:id:nbsp-target", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("reaches a unique late saved fragment after eight earlier fragments only match below collapsed code previews", () => {
  const phrase = "Late visible fragment answer beyond eight collapsed code blocks.";
  const collapsedCodeOnly = [
    "```ts",
    "const line1 = 1;",
    "const line2 = 2;",
    "const line3 = 3;",
    "const line4 = 4;",
    "const line5 = 5;",
    "const line6 = 6;",
    "const line7 = 7;",
    "const line8 = 8;",
    "const line9 = 9;",
    `// ${phrase}`,
    "```",
  ].join("\n");

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:collapsed-budget";
  position["host"].virtualizer.elementsCache.set("agent-run:collapsed-budget", runRow);
  rowIndexes.set("agent-run:collapsed-budget", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:collapsed-budget:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = phrase;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:collapsed-budget:item-1", liveBubble);
  textElements.set("stream-working:collapsed-budget:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const partKeys = Array.from(
    { length: 9 },
    (_, index) => `agent-run:collapsed-budget:part:${index}`,
  );
  const nextKeys = [...partKeys, "row-9", "agent-run:collapsed-budget"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...partKeys.slice(0, 8).map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:collapsed-decoy-${index}`,
                message: { role: "assistant", content: collapsedCodeOnly },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: partKeys[8]!,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:late-visible-answer",
                message: { role: "assistant", content: phrase },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:collapsed-budget",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:collapsed-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 9, endIndex: 10, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(8);

  liveBubble.remove();
  elements.delete("stream-working:collapsed-budget:item-1");
  textElements.delete("stream-working:collapsed-budget:item-1");
  activity.style.height = "20px";

  const targetRow = rows[0]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = partKeys[8]!;
  position["host"].virtualizer.elementsCache.set(partKeys[8]!, targetRow);
  rowIndexes.set(partKeys[8]!, 8);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:late-visible-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = phrase;
  elements.set("msg:id:late-visible-answer", savedBubble);
  textElements.set("msg:id:late-visible-answer", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("matches ordered-media bubble presentation and media slots during split-turn discovery", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-bubble--with-images { padding-inline: 40px; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 18px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:ordered-media-clip";
  position["host"].virtualizer.elementsCache.set("agent-run:ordered-media-clip", runRow);
  rowIndexes.set("agent-run:ordered-media-clip", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetMarker = "ORDERED_MEDIA_CLIP_TARGET";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:ordered-media-clip:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetMarker;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:ordered-media-clip:item-1", liveBubble);
  textElements.set("stream-working:ordered-media-clip:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // In a 320px pane, `.chat-bubble--with-images` adds 80px horizontal padding (240px inner width),
  // pushing a token at column 35 outside the code viewport, while a plain bubble (320px) would keep it visible.
  const paddedCode = "```txt\n" + "x".repeat(34) + targetMarker + "\n```";
  const orderedDecoyMessage = {
    role: "assistant",
    content: [
      { type: "text", text: "Before screenshot" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
      },
      { type: "text", text: paddedCode },
    ],
  };

  const part0Key = "agent-run:ordered-media-clip:part:0";
  const part1Key = "agent-run:ordered-media-clip:part:1";
  const part2Key = "agent-run:ordered-media-clip:part:2";
  const nextKeys = [part0Key, part1Key, part2Key, "row-3", "agent-run:ordered-media-clip"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: "msg:id:ordered-decoy-1", message: orderedDecoyMessage }],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [{ key: "msg:id:ordered-decoy-2", message: orderedDecoyMessage }],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part2Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:ordered-prose-winner",
                message: {
                  role: "assistant",
                  content: [
                    { type: "text", text: "Header" },
                    {
                      type: "image",
                      source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
                    },
                    { type: "text", text: targetMarker },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:ordered-media-clip",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:ordered-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(2);

  liveBubble.remove();
  elements.delete("stream-working:ordered-media-clip:item-1");
  textElements.delete("stream-working:ordered-media-clip:item-1");
  activity.style.height = "20px";

  const winnerRow = rows[2]!;
  winnerRow.style.height = "auto";
  winnerRow.textContent = "";
  winnerRow.dataset.virtualRowKey = part2Key;
  position["host"].virtualizer.elementsCache.set(part2Key, winnerRow);
  rowIndexes.set(part2Key, 2);

  const savedSpacer = winnerRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = winnerRow.appendChild(document.createElement("div"));
  savedBubble.className = "chat-bubble chat-bubble--with-images";
  savedBubble.dataset.messageId = "msg:id:ordered-prose-winner";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedHeader = savedText.appendChild(document.createElement("p"));
  savedHeader.textContent = "Header";
  const savedMedia = savedText.appendChild(document.createElement("div"));
  savedMedia.className = "chat-message-images";
  savedMedia.style.height = "40px";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = targetMarker;
  elements.set("msg:id:ordered-prose-winner", savedBubble);
  textElements.set("msg:id:ordered-prose-winner", savedText);
  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    if (!position["host"].virtualizer.elementsCache.has(k) && rows[i]) {
      rows[i]!.dataset.virtualRowKey = k;
      position["host"].virtualizer.elementsCache.set(k, rows[i]!);
    }
  }

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("uses outer chat-bubble width rather than inner code-viewport width during split-turn discovery", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-bubble { padding-inline: 24px; border: 2px solid transparent; box-sizing: border-box; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 18px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:outer-bubble-width";
  position["host"].virtualizer.elementsCache.set("agent-run:outer-bubble-width", runRow);
  rowIndexes.set("agent-run:outer-bubble-width", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  // 320px bubble minus 52px padding+border = 268px inner code viewport (~34 chars at 7.8px/char).
  // If inner viewport width (268px) were reused as outer bubble width, padding+border would apply twice
  // leaving only 216px (~27 chars), falsely clipping a 31-char line!
  const codeLine = "const edgeToken = 'FIT_268PX';";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.className = "chat-bubble";
  liveBubble.style.width = "320px";
  liveBubble.dataset.messageId = "stream-working:outer-bubble-width:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml("```js\n" + codeLine + "\n```", {
    codeBlockInteraction: "interactive",
  });
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:outer-bubble-width:item-1", liveBubble);
  textElements.set("stream-working:outer-bubble-width:item-1", liveText);

  const liveCode = liveText.querySelector<HTMLElement>("pre code")!;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveCode.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveCode.getBoundingClientRect().top;

  const part0Key = "agent-run:outer-bubble-width:part:0";
  const nextKeys = [part0Key, "row-1", "row-2", "row-3", "agent-run:outer-bubble-width"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:outer-bubble-code",
                message: { role: "assistant", content: "```js\n" + codeLine + "\n```" },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:outer-bubble-width",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:outer-bubble-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:outer-bubble-width:item-1");
  textElements.delete("stream-working:outer-bubble-width:item-1");
  activity.style.height = "20px";

  const part0Row = rows[0]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 0);

  const savedSpacer = part0Row.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.className = "chat-bubble";
  savedBubble.style.width = "320px";
  savedBubble.dataset.messageId = "msg:id:outer-bubble-code";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml("```js\n" + codeLine + "\n```", {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:outer-bubble-code", savedBubble);
  textElements.set("msg:id:outer-bubble-code", savedText);

  position.reconcile();
  const savedCode = savedText.querySelector<HTMLElement>("pre code")!;
  expect(savedCode.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves line 8 inside expanded plain-text and markdown fences during split-turn discovery", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:text-fence-line8";
  position["host"].virtualizer.elementsCache.set("agent-run:text-fence-line8", runRow);
  rowIndexes.set("agent-run:text-fence-line8", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const line8 = "LINE_EIGHT_IN_TEXT_FENCE";
  const textFence = [
    "```text",
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "line 5",
    "line 6",
    "line 7",
    line8,
    "```",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:text-fence-line8:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = line8;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:text-fence-line8:item-1", liveBubble);
  textElements.set("stream-working:text-fence-line8:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const part0Key = "agent-run:text-fence-line8:part:0";
  const nextKeys = [part0Key, "row-1", "row-2", "row-3", "agent-run:text-fence-line8"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:text-fence-target",
                message: { role: "assistant", content: textFence },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:text-fence-line8",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:text-fence-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:text-fence-line8:item-1");
  textElements.delete("stream-working:text-fence-line8:item-1");
  activity.style.height = "20px";

  const part0Row = rows[0]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 0);

  const savedSpacer = part0Row.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:text-fence-target";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(textFence, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:text-fence-target", savedBubble);
  textElements.set("msg:id:text-fence-target", savedText);

  position.reconcile();
  const savedCode = savedText.querySelector<HTMLElement>("pre code")!;
  expect(savedCode.textContent).toContain(line8);
  expect(savedCode.getBoundingClientRect().top).toBeLessThanOrEqual(beforeTop);
});

it("restricts collapsed JSON summary anchors to JSON disclosure summaries so quoting prose cannot compete", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:collapsed-summary-only";
  position["host"].virtualizer.elementsCache.set("agent-run:collapsed-summary-only", runRow);
  rowIndexes.set("agent-run:collapsed-summary-only", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const jsonPayload = '{"alpha": 1, "beta": 2}';
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:collapsed-summary-only:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(jsonPayload)!, {
    codeBlockInteraction: "interactive",
  });
  const liveDetails = liveText.querySelector<HTMLDetailsElement>("details.code-block-json-node")!;
  liveDetails.open = false;
  const liveSummary = liveDetails.querySelector<HTMLElement>(":scope > summary")!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:collapsed-summary-only:item-1", liveBubble);
  textElements.set("stream-working:collapsed-summary-only:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveSummary.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:collapsed-summary-only:item-1");
  textElements.delete("stream-working:collapsed-summary-only:item-1");
  activity.style.height = "20px";

  // Separate prose paragraph quoting the exact summary label "Object (2 keys)".
  const proseBubble = runRow.insertBefore(document.createElement("div"), trailing);
  proseBubble.dataset.messageId = "msg:id:quoting-prose";
  const proseText = proseBubble.appendChild(document.createElement("div"));
  proseText.className = "chat-text";
  const proseP = proseText.appendChild(document.createElement("p"));
  proseP.style.cssText = "margin:0;line-height:24px";
  proseP.textContent = "The tree shows Object (2 keys) when collapsed.";
  elements.set("msg:id:quoting-prose", proseBubble);
  textElements.set("msg:id:quoting-prose", proseText);

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:saved-json-tree";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(jsonPayload)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:saved-json-tree", savedBubble);
  textElements.set("msg:id:saved-json-tree", savedText);

  position.reconcile();
  const savedDetails = savedText.querySelector<HTMLDetailsElement>("details.code-block-json-node")!;
  const savedSummary = savedDetails.querySelector<HTMLElement>(":scope > summary")!;
  expect(savedDetails.open).toBe(false);
  expect(savedSummary.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers a unique late saved fragment past eight earlier horizontally-clipped code decoys", () => {
  const phrase = "LATE_VISIBLE_PAST_EIGHT_HORIZONTAL_DECOYS";
  const clippedDecoy = "```js\n" + "x".repeat(120) + phrase + "\n```";

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:horiz-budget";
  position["host"].virtualizer.elementsCache.set("agent-run:horiz-budget", runRow);
  rowIndexes.set("agent-run:horiz-budget", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:horiz-budget:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = phrase;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:horiz-budget:item-1", liveBubble);
  textElements.set("stream-working:horiz-budget:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const partKeys = Array.from({ length: 9 }, (_, index) => `agent-run:horiz-budget:part:${index}`);
  const nextKeys = [...partKeys, "row-9", "agent-run:horiz-budget"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...partKeys.slice(0, 8).map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:horiz-decoy-${index}`,
                message: { role: "assistant", content: clippedDecoy },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: partKeys[8]!,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:horiz-late-winner",
                message: { role: "assistant", content: phrase },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:horiz-budget",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:horiz-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 9, endIndex: 10, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(8);

  liveBubble.remove();
  elements.delete("stream-working:horiz-budget:item-1");
  textElements.delete("stream-working:horiz-budget:item-1");
  activity.style.height = "20px";

  const targetRow = rows[3]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = partKeys[8]!;
  position["host"].virtualizer.elementsCache.set(partKeys[8]!, targetRow);
  rowIndexes.set(partKeys[8]!, 8);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:horiz-late-winner";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = phrase;
  elements.set("msg:id:horiz-late-winner", savedBubble);
  textElements.set("msg:id:horiz-late-winner", savedText);

  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 18px; }
  `;
  onTestFinished(() => style.remove());

  for (const batch of [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7],
  ]) {
    for (const [slotIdx, decoyIdx] of batch.entries()) {
      const decoyRow = rows[slotIdx]!;
      decoyRow.style.height = "auto";
      decoyRow.textContent = "";
      decoyRow.dataset.virtualRowKey = partKeys[decoyIdx]!;
      position["host"].virtualizer.elementsCache.set(partKeys[decoyIdx]!, decoyRow);
      rowIndexes.set(partKeys[decoyIdx]!, decoyIdx);
      const decoyBubble = decoyRow.appendChild(document.createElement("div"));
      decoyBubble.dataset.messageId = `msg:id:horiz-decoy-${decoyIdx}`;
      const decoyText = decoyBubble.appendChild(document.createElement("div"));
      decoyText.className = "chat-text";
      decoyText.innerHTML = toSanitizedMarkdownHtml(clippedDecoy, {
        codeBlockInteraction: "interactive",
      });
      elements.set(`msg:id:horiz-decoy-${decoyIdx}`, decoyBubble);
      textElements.set(`msg:id:horiz-decoy-${decoyIdx}`, decoyText);
    }
    position.reconcile();
  }
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("honors configured --chat-message-max-width above 980px during saved-row discovery", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 18px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "1400px";
  viewport.style.setProperty("--chat-message-max-width", "1280px");

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wide1280-config";
  position["host"].virtualizer.elementsCache.set("agent-run:wide1280-config", runRow);
  rowIndexes.set("agent-run:wide1280-config", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  // 140 chars at ~7.8px/char = ~1092px: extends past 980px, fits cleanly inside configured 1280px!
  const wideCodeLine = "const payload = '" + "a".repeat(110) + "WIDE_1280_VISIBLE';";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.className = "chat-bubble";
  liveBubble.style.width = "1280px";
  liveBubble.dataset.messageId = "stream-working:wide1280-config:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml("```js\n" + wideCodeLine + "\n```", {
    codeBlockInteraction: "interactive",
  });
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:wide1280-config:item-1", liveBubble);
  textElements.set("stream-working:wide1280-config:item-1", liveText);

  const liveCode = liveText.querySelector<HTMLElement>("pre code")!;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveCode.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveCode.getBoundingClientRect().top;

  const part0Key = "agent-run:wide1280-config:part:0";
  const nextKeys = [part0Key, "row-1", "row-2", "row-3", "agent-run:wide1280-config"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide1280-answer",
                message: { role: "assistant", content: "```js\n" + wideCodeLine + "\n```" },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:wide1280-config",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wide1280-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:wide1280-config:item-1");
  textElements.delete("stream-working:wide1280-config:item-1");
  activity.style.height = "20px";

  const part0Row = rows[0]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 0);

  const savedSpacer = part0Row.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.className = "chat-bubble";
  savedBubble.style.width = "1280px";
  savedBubble.dataset.messageId = "msg:id:wide1280-answer";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml("```js\n" + wideCodeLine + "\n```", {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:wide1280-answer", savedBubble);
  textElements.set("msg:id:wide1280-answer", savedText);

  position.reconcile();
  const savedCode = savedText.querySelector<HTMLElement>("pre code")!;
  expect(savedCode.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers a unique late saved paragraph past eight earlier clipped wide-table decoys", () => {
  const phrase = "LATE_VISIBLE_PAST_EIGHT_WIDE_TABLE_DECOYS";
  const wideTableDecoy = [
    "| ColumnOneWideHeader | ColumnTwoWideHeader | ColumnThreeWideHeader | ColumnFourWideHeader | ColumnFiveWideHeader | TrailingClippedCell |",
    "| --- | --- | --- | --- | --- | --- |",
    `| alpha-value-0001 | bravo-value-0002 | charlie-value-0003 | delta-value-0004 | echo-value-0005 | ${phrase} |`,
  ].join("\n");

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:table-budget";
  position["host"].virtualizer.elementsCache.set("agent-run:table-budget", runRow);
  rowIndexes.set("agent-run:table-budget", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:table-budget:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = phrase;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:table-budget:item-1", liveBubble);
  textElements.set("stream-working:table-budget:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const partKeys = Array.from({ length: 9 }, (_, index) => `agent-run:table-budget:part:${index}`);
  const nextKeys = [...partKeys, "row-9", "agent-run:table-budget"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...partKeys.slice(0, 8).map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:table-decoy-${index}`,
                message: { role: "assistant", content: wideTableDecoy },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: partKeys[8]!,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:table-late-winner",
                message: { role: "assistant", content: phrase },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:table-budget",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:table-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 9, endIndex: 10, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(8);

  liveBubble.remove();
  elements.delete("stream-working:table-budget:item-1");
  textElements.delete("stream-working:table-budget:item-1");
  activity.style.height = "20px";

  const targetRow = rows[3]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = partKeys[8]!;
  position["host"].virtualizer.elementsCache.set(partKeys[8]!, targetRow);
  rowIndexes.set(partKeys[8]!, 8);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:table-late-winner";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = phrase;
  elements.set("msg:id:table-late-winner", savedBubble);
  textElements.set("msg:id:table-late-winner", savedText);

  const tableStyle = document.head.appendChild(document.createElement("style"));
  tableStyle.textContent = `
    .chat-text .markdown-table__viewport { max-width: 100%; overflow-x: auto; }
    .chat-text .markdown-table table { width: max-content; }
  `;
  onTestFinished(() => tableStyle.remove());

  for (const batch of [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7],
  ]) {
    for (const [slotIdx, decoyIdx] of batch.entries()) {
      const decoyRow = rows[slotIdx]!;
      decoyRow.style.height = "auto";
      decoyRow.textContent = "";
      decoyRow.dataset.virtualRowKey = partKeys[decoyIdx]!;
      position["host"].virtualizer.elementsCache.set(partKeys[decoyIdx]!, decoyRow);
      rowIndexes.set(partKeys[decoyIdx]!, decoyIdx);
      const decoyBubble = decoyRow.appendChild(document.createElement("div"));
      decoyBubble.dataset.messageId = `msg:id:table-decoy-${decoyIdx}`;
      const decoyText = decoyBubble.appendChild(document.createElement("div"));
      decoyText.className = "chat-text";
      decoyText.innerHTML = toSanitizedMarkdownHtml(wideTableDecoy, {
        tableInteractions: "enabled",
      });
      elements.set(`msg:id:table-decoy-${decoyIdx}`, decoyBubble);
      textElements.set(`msg:id:table-decoy-${decoyIdx}`, decoyText);
    }
    position.reconcile();
  }
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("discovers a unique late saved paragraph past eight earlier 320px five-column tables whose wide headers clip the fourth cell", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .markdown-table__viewport { max-width: 100%; overflow-x: auto; }
    .chat-text .markdown-table table { width: max-content; }
  `;
  onTestFinished(() => style.remove());

  const phrase = "LATE_PARAGRAPH_PAST_WIDE_HEADER_TABLES";
  const wideHeaderTable = [
    "| FirstVeryWideTableHeaderColumn | SecondVeryWideTableHeaderColumn | ThirdVeryWideTableHeaderColumn | Col4 | Col5 |",
    "| --- | --- | --- | --- | --- |",
    `| a | b | c | ${phrase} | e |`,
  ].join("\n");

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wide-header-tables";
  position["host"].virtualizer.elementsCache.set("agent-run:wide-header-tables", runRow);
  rowIndexes.set("agent-run:wide-header-tables", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wide-header-tables:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = phrase;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:wide-header-tables:item-1", liveBubble);
  textElements.set("stream-working:wide-header-tables:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const partKeys = Array.from(
    { length: 9 },
    (_, index) => `agent-run:wide-header-tables:part:${index}`,
  );
  const nextKeys = [...partKeys, "row-9", "agent-run:wide-header-tables"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...partKeys.slice(0, 8).map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:wide-header-decoy-${index}`,
                message: { role: "assistant", content: wideHeaderTable },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: partKeys[8]!,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:wide-header-winner",
                message: { role: "assistant", content: phrase },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:wide-header-tables",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:wide-header-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);
  const extracted = position.extractRange(
    { startIndex: 9, endIndex: 10, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(8);

  liveBubble.remove();
  elements.delete("stream-working:wide-header-tables:item-1");
  textElements.delete("stream-working:wide-header-tables:item-1");
  activity.style.height = "20px";

  const targetRow = rows[3]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = partKeys[8]!;
  position["host"].virtualizer.elementsCache.set(partKeys[8]!, targetRow);
  rowIndexes.set(partKeys[8]!, 8);

  const savedSpacer = targetRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:wide-header-winner";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = phrase;
  elements.set("msg:id:wide-header-winner", savedBubble);
  textElements.set("msg:id:wide-header-winner", savedText);

  for (const batch of [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7],
  ]) {
    for (const [slotIdx, decoyIdx] of batch.entries()) {
      const decoyRow = rows[slotIdx]!;
      decoyRow.style.height = "auto";
      decoyRow.textContent = "";
      decoyRow.dataset.virtualRowKey = partKeys[decoyIdx]!;
      position["host"].virtualizer.elementsCache.set(partKeys[decoyIdx]!, decoyRow);
      rowIndexes.set(partKeys[decoyIdx]!, decoyIdx);
      const decoyBubble = decoyRow.appendChild(document.createElement("div"));
      decoyBubble.dataset.messageId = `msg:id:wide-header-decoy-${decoyIdx}`;
      const decoyText = decoyBubble.appendChild(document.createElement("div"));
      decoyText.className = "chat-text";
      decoyText.innerHTML = toSanitizedMarkdownHtml(wideHeaderTable, {
        tableInteractions: "enabled",
      });
      elements.set(`msg:id:wide-header-decoy-${decoyIdx}`, decoyBubble);
      textElements.set(`msg:id:wide-header-decoy-${decoyIdx}`, decoyText);
    }
    position.reconcile();
  }
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("pages through bounded candidate batches to find a visible match in the first cell of a ninth five-column table after eight clipped tables", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .markdown-table__viewport { max-width: 100%; overflow-x: auto; }
    .chat-text .markdown-table table { width: max-content; }
  `;
  onTestFinished(() => style.remove());

  const phrase = "FIRST_CELL_NINTH_TABLE_VISIBLE";
  const clippedTable = [
    "| FirstVeryWideTableHeaderColumn | SecondVeryWideTableHeaderColumn | ThirdVeryWideTableHeaderColumn | Col4 | Col5 |",
    "| --- | --- | --- | --- | --- |",
    `| a | b | c | ${phrase} | e |`,
  ].join("\n");
  const visibleFirstCellTable = [
    "| Col1 | Col2 | Col3 | Col4 | Col5 |",
    "| --- | --- | --- | --- | --- |",
    `| ${phrase} | b | c | d | e |`,
  ].join("\n");

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:paged-tables";
  position["host"].virtualizer.elementsCache.set("agent-run:paged-tables", runRow);
  rowIndexes.set("agent-run:paged-tables", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:paged-tables:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(visibleFirstCellTable, {
    tableInteractions: "enabled",
  });
  const liveCell = liveText.querySelector<HTMLElement>("td")!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:paged-tables:item-1", liveBubble);
  textElements.set("stream-working:paged-tables:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveCell.getBoundingClientRect().top + 4 - thirdY);
  position.capture();
  const beforeTop = liveCell.getBoundingClientRect().top;

  const partKeys = Array.from({ length: 9 }, (_, index) => `agent-run:paged-tables:part:${index}`);
  const nextKeys = [...partKeys, "row-9", "agent-run:paged-tables"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    ...partKeys.slice(0, 8).map((key, index) => ({
      kind: "item" as const,
      key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: `msg:id:paged-decoy-${index}`,
                message: { role: "assistant", content: clippedTable },
              },
            ],
          },
        ],
      },
    })),
    {
      kind: "item" as const,
      key: partKeys[8]!,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:paged-winner",
                message: { role: "assistant", content: visibleFirstCellTable },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:paged-tables",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:paged-tail", message: { role: "assistant", content: "Done." } },
            ],
          },
        ],
      },
    },
  ];

  position.remap(new Map(), nextKeys, projectedRows);

  liveBubble.remove();
  elements.delete("stream-working:paged-tables:item-1");
  textElements.delete("stream-working:paged-tables:item-1");
  activity.style.height = "20px";

  const mountBatch = (indices: number[]) => {
    for (const [slotIdx, fragIdx] of indices.entries()) {
      const slotRow = rows[slotIdx]!;
      slotRow.style.height = "auto";
      slotRow.textContent = "";
      const key = partKeys[fragIdx]!;
      slotRow.dataset.virtualRowKey = key;
      position["host"].virtualizer.elementsCache.set(key, slotRow);
      rowIndexes.set(key, fragIdx);
      const bubble = slotRow.appendChild(document.createElement("div"));
      const msgKey = fragIdx === 8 ? "msg:id:paged-winner" : `msg:id:paged-decoy-${fragIdx}`;
      bubble.dataset.messageId = msgKey;
      const text = bubble.appendChild(document.createElement("div"));
      text.className = "chat-text";
      if (fragIdx === 8) {
        const spacer = slotRow.insertBefore(document.createElement("div"), bubble);
        spacer.style.height = "200px";
      }
      text.innerHTML = toSanitizedMarkdownHtml(
        fragIdx === 8 ? visibleFirstCellTable : clippedTable,
        { tableInteractions: "enabled" },
      );
      elements.set(msgKey, bubble);
      textElements.set(msgKey, text);
    }
  };

  // Wire the real Virtualizer memo + initialRange.refresh + invalidate with a stationary viewport
  // so advancing batches must actually invalidate @tanstack/virtual-core's range memo.
  const virtualizer = position["host"].virtualizer;
  const hostMut = position["host"] as {
    refreshCandidateRange?: () => void;
  };
  let refreshCount = 0;
  const seenBatches: number[][] = [];
  const syncVirtualizerRange = () => {
    virtualizer.setOptions({
      ...virtualizer.options,
      count: nextKeys.length,
      rangeExtractor: (range) =>
        position.extractRange(
          { ...range, startIndex: 9, endIndex: 10, overscan: 0, count: nextKeys.length },
          nextIndexes,
        ),
    });
  };
  const invalidateQueue: Array<() => void> = [];
  hostMut.refreshCandidateRange = () => {
    refreshCount += 1;
    syncVirtualizerRange();
    invalidateQueue.push(() => {
      const items = virtualizer.getVirtualItems().map((item) => item.index);
      const batchCandidates = items.filter((index) => index < 9);
      seenBatches.push(batchCandidates);
      mountBatch(batchCandidates);
      position.reconcile();
    });
  };

  syncVirtualizerRange();
  // Initial stationary virtualizer read mounts Batch 1 (0..3) without any scroll or count change.
  const initialItems = virtualizer.getVirtualItems().map((item) => item.index);
  const initialCandidates = initialItems.filter((index) => index < 9);
  expect(initialCandidates).toEqual([0, 1, 2, 3]);
  seenBatches.push(initialCandidates);
  mountBatch(initialCandidates);
  position.reconcile();

  while (invalidateQueue.length > 0) {
    const next = invalidateQueue.shift()!;
    next();
  }

  expect(refreshCount).toBe(2);
  expect(seenBatches).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8]]);

  const winnerBubble = elements.get("msg:id:paged-winner")!;
  const winnerCell = winnerBubble.querySelector<HTMLElement>("td")!;
  expect(winnerCell.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves an ordinary collapsed Markdown details summary without JSON braces when reasoning collapses", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:md-details";
  position["host"].virtualizer.elementsCache.set("agent-run:md-details", runRow);
  rowIndexes.set("agent-run:md-details", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const detailsHtml = "<details><summary>More context</summary><p>Hidden body text.</p></details>";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:md-details:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = detailsHtml;
  const liveSummary = liveText.querySelector<HTMLElement>("summary")!;
  liveSummary.style.lineHeight = "24px";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:md-details:item-1", liveBubble);
  textElements.set("stream-working:md-details:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveSummary.getBoundingClientRect().top;

  const part0Key = "agent-run:md-details:part:0";
  const part1Key = "agent-run:md-details:part:1";
  const nextKeys = [part0Key, part1Key, "row-2", "row-3", "agent-run:md-details"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:md-details-prose",
                message: { role: "assistant", content: "See More context below." },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:md-details-target",
                message: { role: "assistant", content: detailsHtml },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:md-details",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:md-details-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(1);

  liveBubble.remove();
  elements.delete("stream-working:md-details:item-1");
  textElements.delete("stream-working:md-details:item-1");
  activity.style.height = "20px";

  const proseRow = rows[0]!;
  proseRow.style.height = "auto";
  proseRow.textContent = "";
  proseRow.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, proseRow);
  rowIndexes.set(part0Key, 0);
  const proseBubble = proseRow.appendChild(document.createElement("div"));
  proseBubble.dataset.messageId = "msg:id:md-details-prose";
  const proseText = proseBubble.appendChild(document.createElement("div"));
  proseText.className = "chat-text";
  proseText.innerHTML = "<p>See More context below.</p>";
  elements.set("msg:id:md-details-prose", proseBubble);
  textElements.set("msg:id:md-details-prose", proseText);

  const detailsRow = rows[1]!;
  detailsRow.style.height = "auto";
  detailsRow.textContent = "";
  detailsRow.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, detailsRow);
  rowIndexes.set(part1Key, 1);
  const savedSpacer = detailsRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = detailsRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:md-details-target";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML =
    "<details open><summary>More context</summary><p>Hidden body text.</p></details>";
  const savedDetails = savedText.querySelector<HTMLDetailsElement>("details")!;
  const savedSummary = savedText.querySelector<HTMLElement>("summary")!;
  savedSummary.style.lineHeight = "24px";
  elements.set("msg:id:md-details-target", savedBubble);
  textElements.set("msg:id:md-details-target", savedText);

  position.reconcile();
  expect(savedDetails.open).toBe(false);
  expect(savedSummary.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves the reading line past line 7 in an expanded TypeScript fence across split-turn handoff", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:expanded-ts-fence";
  position["host"].virtualizer.elementsCache.set("agent-run:expanded-ts-fence", runRow);
  rowIndexes.set("agent-run:expanded-ts-fence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const line10 = 'const line10 = "EXPANDED_TS_LINE_10_TARGET";';
  const tsFence = [
    "```ts",
    "const line1 = 1;",
    "const line2 = 2;",
    "const line3 = 3;",
    "const line4 = 4;",
    "const line5 = 5;",
    "const line6 = 6;",
    "const line7 = 7;",
    "const line8 = 8;",
    "const line9 = 9;",
    line10,
    "const line11 = 11;",
    "const line12 = 12;",
    "```",
  ].join("\n");

  const measureLineTop = (container: Element, needle: string): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof Text) {
        const idx = (node.nodeValue ?? "").indexOf(needle);
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + needle.length);
          return r.getBoundingClientRect().top;
        }
      }
    }
    return Number.NaN;
  };

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:expanded-ts-fence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(tsFence, {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper
    .querySelector<HTMLElement>(".code-block-expand")
    ?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:expanded-ts-fence:item-1", liveBubble);
  textElements.set("stream-working:expanded-ts-fence:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(
    measureLineTop(liveText, "EXPANDED_TS_LINE_10_TARGET") + 4 - thirdY,
  );
  position.capture();
  const beforeTop = measureLineTop(liveText, "EXPANDED_TS_LINE_10_TARGET");

  const part0Key = "agent-run:expanded-ts-fence:part:0";
  const nextKeys = [part0Key, "row-1", "row-2", "row-3", "agent-run:expanded-ts-fence"];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              {
                key: "msg:id:expanded-ts-saved",
                message: { role: "assistant", content: tsFence },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: "agent-run:expanded-ts-fence",
      item: {
        kind: "agent-run-frame",
        parts: [
          {
            kind: "group",
            messages: [
              { key: "msg:id:expanded-ts-tail", message: { role: "assistant", content: "Done." } },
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
  expect(extracted).toContain(0);

  liveBubble.remove();
  elements.delete("stream-working:expanded-ts-fence:item-1");
  textElements.delete("stream-working:expanded-ts-fence:item-1");
  activity.style.height = "20px";

  const part0Row = rows[0]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 0);

  const savedSpacer = part0Row.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = part0Row.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:expanded-ts-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(tsFence, {
    codeBlockInteraction: "interactive",
  });
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(false);
  elements.set("msg:id:expanded-ts-saved", savedBubble);
  textElements.set("msg:id:expanded-ts-saved", savedText);

  position.reconcile();
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(
    savedWrapper.querySelector<HTMLElement>(".code-block-expand")?.getAttribute("aria-expanded"),
  ).toBe("true");
  expect(measureLineTop(savedText, "EXPANDED_TS_LINE_10_TARGET")).toBeCloseTo(beforeTop, 0);
});

it("keeps UTF-16 offsets aligned when emoji precede a nested JSON field", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .code-block-json-node-opening,
    .code-block-json-node[open] > summary > .code-block-json-node-summary { display: none; }
    .code-block-json-node[open] > summary > .code-block-json-node-opening { display: inline; }
    .code-block-wrapper--json:not(.is-json-raw) > .code-block-viewport { display: none; }
    .code-block-json-tree { line-height: 24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:emoji-json-offset";
  position["host"].virtualizer.elementsCache.set("agent-run:emoji-json-offset", runRow);
  rowIndexes.set("agent-run:emoji-json-offset", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const emojiJson = JSON.stringify(
    {
      banner: "🚀🔥✨🎉🚀🔥✨🎉🚀🔥✨🎉🚀🔥✨🎉🚀🔥✨🎉🚀🔥✨🎉",
      outer: {
        inner: {
          deepTarget: "emoji-offset-target",
        },
      },
    },
    null,
    2,
  );
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:emoji-json-offset:item-1";
  liveBubble.dataset.messageText = emojiJson;
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const pre = liveText.appendChild(document.createElement("pre"));
  pre.style.cssText = "margin:0;line-height:24px;white-space:pre";
  const code = pre.appendChild(document.createElement("code"));
  code.textContent = emojiJson;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:emoji-json-offset:item-1", liveBubble);
  textElements.set("stream-working:emoji-json-offset:item-1", liveText);

  // Line 5 (index 4) is `"deepTarget": "emoji-offset-target"` at y = pre.top + 96
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(pre.getBoundingClientRect().top + 96 - thirdY);
  position.capture();
  const beforeTop = pre.getBoundingClientRect().top + 96;

  liveBubble.remove();
  elements.delete("stream-working:emoji-json-offset:item-1");
  textElements.delete("stream-working:emoji-json-offset:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:emoji-json-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(emojiJson)!, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:emoji-json-saved", savedBubble);
  textElements.set("msg:id:emoji-json-saved", savedText);

  position.reconcile();
  const closedBranch = savedText.querySelector<HTMLElement>(
    "details.code-block-json-node:not([open]) > summary",
  );
  expect(closedBranch).not.toBeNull();
  expect(Math.abs(closedBranch!.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(4);
});

it("preserves a collapsed formatted disclosure summary across split-turn handoff", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:formatted-summary-split";
  position["host"].virtualizer.elementsCache.set("agent-run:formatted-summary-split", runRow);
  rowIndexes.set("agent-run:formatted-summary-split", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:formatted-summary-split:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML =
    "<details><summary>inter<strong>national</strong></summary><p>Hidden disclosure body.</p></details>";
  const liveSummary = liveText.querySelector<HTMLElement>("summary")!;
  liveSummary.style.lineHeight = "24px";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:formatted-summary-split:item-1", liveBubble);
  textElements.set("stream-working:formatted-summary-split:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveSummary.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:formatted-summary-split:item-1");
  textElements.delete("stream-working:formatted-summary-split:item-1");
  activity.style.height = "20px";

  const part1Key = "agent-run:formatted-summary-split:part:0";
  const part2Key = "agent-run:formatted-summary-split";
  const nextKeys = [
    rows[0]!.dataset.virtualRowKey!,
    part1Key,
    rows[2]!.dataset.virtualRowKey!,
    rows[3]!.dataset.virtualRowKey!,
    part2Key,
  ];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: rows[0]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[0]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:formatted-summary-saved",
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "text",
                      text: "<details><summary>inter<strong>national</strong></summary>\n\nHidden disclosure body.\n\n</details>",
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: rows[2]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[2]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: rows[3]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[3]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part2Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:formatted-summary-tail",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Trailing summary." }],
                },
              },
            ],
          },
        ],
      },
    },
  ];
  rowIndexes.set(part1Key, 1);
  rowIndexes.set(part2Key, 4);
  position.remap(new Map(), nextKeys, projectedRows);

  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(1);

  const savedRow = rows[1]!;
  savedRow.style.height = "auto";
  savedRow.textContent = "";
  savedRow.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, savedRow);
  const savedSpacer = savedRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = savedRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:formatted-summary-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML =
    "<details open><summary>inter<strong>national</strong></summary><p>Hidden disclosure body.</p></details>";
  const savedDetails = savedText.querySelector<HTMLDetailsElement>("details")!;
  const savedSummary = savedText.querySelector<HTMLElement>("summary")!;
  savedSummary.style.lineHeight = "24px";
  elements.set("msg:id:formatted-summary-saved", savedBubble);
  textElements.set("msg:id:formatted-summary-saved", savedText);

  position.reconcile();
  expect(savedDetails.open).toBe(false);
  expect(savedSummary.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("expands only the matching saved code block when another collapsed fence repeats the reading line", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:two-fences";
  position["host"].virtualizer.elementsCache.set("agent-run:two-fences", runRow);
  rowIndexes.set("agent-run:two-fences", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedLine10 = 'export const repeatedLine10 = "SHARED_LINE_10_VALUE";';
  const fenceA = [
    "```ts",
    "// Fence A header unique alpha",
    "const a2 = 2;",
    "const a3 = 3;",
    "const a4 = 4;",
    "const a5 = 5;",
    "const a6 = 6;",
    "const a7 = 7;",
    "const a8 = 8;",
    "const a9 = 9;",
    sharedLine10,
    "const a11 = 11;",
    "```",
  ].join("\n");
  const fenceB = [
    "```ts",
    "// Fence B header unique beta",
    "const b2 = 2;",
    "const b3 = 3;",
    "const b4 = 4;",
    "const b5 = 5;",
    "const b6 = 6;",
    "const b7 = 7;",
    "const b8 = 8;",
    "const b9 = 9;",
    sharedLine10,
    "const b11 = 11;",
    "```",
  ].join("\n");
  const combinedMarkdown = `${fenceA}\n\n${fenceB}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:two-fences:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  const liveWrappers = Array.from(liveText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(liveWrappers).toHaveLength(2);
  // User expands Fence A only; Fence B stays collapsed.
  liveWrappers[0]!.classList.add("is-expanded");
  liveWrappers[0]!.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:two-fences:item-1", liveBubble);
  textElements.set("stream-working:two-fences:item-1", liveText);

  const measureSharedLine = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("SHARED_LINE_10_VALUE");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "SHARED_LINE_10_VALUE".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSharedLine(liveWrappers[0]!) - thirdY);
  position.capture();
  const beforeTop = measureSharedLine(liveWrappers[0]!);

  liveBubble.remove();
  elements.delete("stream-working:two-fences:item-1");
  textElements.delete("stream-working:two-fences:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:two-fences-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:two-fences-saved", savedBubble);
  textElements.set("msg:id:two-fences-saved", savedText);

  position.reconcile();
  const savedWrappers = Array.from(savedText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(savedWrappers).toHaveLength(2);
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(true);
  expect(savedWrappers[0]!.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(false);
  expect(savedWrappers[1]!.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(measureSharedLine(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});
it("distinguishes expanded and collapsed fences that share more than 240 opening characters", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:shared-opening-fences";
  position["host"].virtualizer.elementsCache.set("agent-run:shared-opening-fences", runRow);
  rowIndexes.set("agent-run:shared-opening-fences", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedOpening = [
    "// Shared opening prefix repeated verbatim across both fences to exceed 240 characters easily.",
    'export const sharedHeaderLine2 = "identical_opening_block_segment_two_padding_value";',
    'export const sharedHeaderLine3 = "identical_opening_block_segment_three_padding_value";',
    'export const sharedHeaderLine4 = "identical_opening_block_segment_four_padding_value";',
    "const shared5 = 5;",
    "const shared6 = 6;",
    "const shared7 = 7;",
    "const shared8 = 8;",
    "const shared9 = 9;",
    'export const repeatedLine10 = "SHARED_PREFIX_LINE_10_TARGET";',
    "const shared11 = 11;",
    "const shared12 = 12;",
    "const shared13 = 13;",
  ];
  const fenceA = [
    "```ts",
    ...sharedOpening,
    'export const tail = "FENCE_A_ONLY_LINE_14";',
    "```",
  ].join("\n");
  const fenceB = [
    "```ts",
    ...sharedOpening,
    'export const tail = "FENCE_B_ONLY_LINE_14";',
    "```",
  ].join("\n");
  const combinedMarkdown = `${fenceA}\n\n${fenceB}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:shared-opening-fences:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  const liveWrappers = Array.from(liveText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(liveWrappers).toHaveLength(2);
  liveWrappers[0]!.classList.add("is-expanded");
  liveWrappers[0]!.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:shared-opening-fences:item-1", liveBubble);
  textElements.set("stream-working:shared-opening-fences:item-1", liveText);

  const measureSharedLine = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("SHARED_PREFIX_LINE_10_TARGET");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "SHARED_PREFIX_LINE_10_TARGET".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSharedLine(liveWrappers[0]!) - thirdY);
  position.capture();
  const beforeTop = measureSharedLine(liveWrappers[0]!);

  liveBubble.remove();
  elements.delete("stream-working:shared-opening-fences:item-1");
  textElements.delete("stream-working:shared-opening-fences:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:shared-opening-fences-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:shared-opening-fences-saved", savedBubble);
  textElements.set("msg:id:shared-opening-fences-saved", savedText);

  position.reconcile();
  const savedWrappers = Array.from(savedText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(savedWrappers).toHaveLength(2);
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(true);
  expect(savedWrappers[0]!.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(false);
  expect(savedWrappers[1]!.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(measureSharedLine(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});

it("distinguishes expanded fences that differ only by significant whitespace on a later line and defers full-fence hashing until handoff", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:whitespace-fences";
  position["host"].virtualizer.elementsCache.set("agent-run:whitespace-fences", runRow);
  rowIndexes.set("agent-run:whitespace-fences", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedOpening = [
    "// Shared header for whitespace distinction test",
    "const l2 = 2;",
    "const l3 = 3;",
    "const l4 = 4;",
    "const l5 = 5;",
    "const l6 = 6;",
    "const l7 = 7;",
    "const l8 = 8;",
    "const l9 = 9;",
    'export const line10 = "WHITESPACE_FENCE_LINE_10";',
    "const l11 = 11;",
    "const l12 = 12;",
    "const l13 = 13;",
  ];
  const fenceA = ["```ts", ...sharedOpening, 'export const label = "A B";', "```"].join("\n");
  const fenceB = ["```ts", ...sharedOpening, 'export const label = "A  B";', "```"].join("\n");
  const combinedMarkdown = `${fenceA}\n\n${fenceB}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:whitespace-fences:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  const liveWrappers = Array.from(liveText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(liveWrappers).toHaveLength(2);
  liveWrappers[0]!.classList.add("is-expanded");
  liveWrappers[0]!.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:whitespace-fences:item-1", liveBubble);
  textElements.set("stream-working:whitespace-fences:item-1", liveText);

  const measureTarget = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("WHITESPACE_FENCE_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "WHITESPACE_FENCE_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureTarget(liveWrappers[0]!) - thirdY);

  // Verify capture() does NOT walk the whole expanded fence (signature is deferred until handoff).
  const createWalkerSpy = vi.spyOn(document, "createTreeWalker");
  position.capture();
  const walkerRoots = createWalkerSpy.mock.calls.map((call) => call[0]);
  expect(walkerRoots).not.toContain(liveWrappers[0]!.querySelector(".code-block-viewport"));
  createWalkerSpy.mockRestore();

  const beforeTop = measureTarget(liveWrappers[0]!);

  liveBubble.remove();
  elements.delete("stream-working:whitespace-fences:item-1");
  textElements.delete("stream-working:whitespace-fences:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:whitespace-fences-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:whitespace-fences-saved", savedBubble);
  textElements.set("msg:id:whitespace-fences-saved", savedText);

  position.reconcile();
  const savedWrappers = Array.from(savedText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(savedWrappers).toHaveLength(2);
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(true);
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(false);
  expect(measureTarget(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});

it("keeps prose after a Markdown HTML block containing literal backticks eligible for split-turn discovery", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:html-block-backticks";
  position["host"].virtualizer.elementsCache.set("agent-run:html-block-backticks", runRow);
  rowIndexes.set("agent-run:html-block-backticks", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const htmlBlockWithBackticks = [
    "<div>",
    "```",
    "html line 1",
    "html line 2",
    "html line 3",
    "html line 4",
    "html line 5",
    "html line 6",
    "html line 7",
    "html line 8",
    "</div>",
    "",
    "Target prose paragraph after HTML block with literal backticks.",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:html-block-backticks:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(htmlBlockWithBackticks, {
    codeBlockInteraction: "interactive",
  });
  const liveParagraph = Array.from(liveText.querySelectorAll<HTMLElement>("p")).find((el) =>
    (el.textContent ?? "").includes("Target prose paragraph after HTML block"),
  )!;
  expect(liveParagraph).toBeDefined();
  liveParagraph.style.lineHeight = "24px";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "240px";
  elements.set("stream-working:html-block-backticks:item-1", liveBubble);
  textElements.set("stream-working:html-block-backticks:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveParagraph.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveParagraph.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:html-block-backticks:item-1");
  textElements.delete("stream-working:html-block-backticks:item-1");
  activity.style.height = "20px";

  const part1Key = "agent-run:html-block-backticks:part:0";
  const part2Key = "agent-run:html-block-backticks";
  const nextKeys = [
    rows[0]!.dataset.virtualRowKey!,
    part1Key,
    rows[2]!.dataset.virtualRowKey!,
    rows[3]!.dataset.virtualRowKey!,
    part2Key,
  ];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: rows[0]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[0]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:html-block-backticks-saved",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: htmlBlockWithBackticks }],
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: rows[2]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[2]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: rows[3]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[3]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part2Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:html-block-backticks-tail",
                message: { role: "assistant", content: [{ type: "text", text: "Trailing." }] },
              },
            ],
          },
        ],
      },
    },
  ];
  rowIndexes.set(part1Key, 1);
  rowIndexes.set(part2Key, 4);
  position.remap(new Map(), nextKeys, projectedRows);

  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(1);

  const savedRow = rows[1]!;
  savedRow.style.height = "auto";
  savedRow.textContent = "";
  savedRow.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, savedRow);
  const savedSpacer = savedRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = savedRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:html-block-backticks-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(htmlBlockWithBackticks, {
    codeBlockInteraction: "interactive",
  });
  const savedParagraph = Array.from(savedText.querySelectorAll<HTMLElement>("p")).find((el) =>
    (el.textContent ?? "").includes("Target prose paragraph after HTML block"),
  )!;
  savedParagraph.style.lineHeight = "24px";
  elements.set("msg:id:html-block-backticks-saved", savedBubble);
  textElements.set("msg:id:html-block-backticks-saved", savedText);

  position.reconcile();
  expect(savedParagraph.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("uses expanded fence identity to disambiguate a shared preview line and caches each viewport signature", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:shared-preview-line";
  position["host"].virtualizer.elementsCache.set("agent-run:shared-preview-line", runRow);
  rowIndexes.set("agent-run:shared-preview-line", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedPreview = [
    "// Shared header for preview line disambiguation",
    "const p2 = 2;",
    "const p3 = 3;",
    'export const line4 = "SHARED_PREVIEW_LINE_4";',
    "const p5 = 5;",
    "const p6 = 6;",
    "const p7 = 7;",
    "const p8 = 8;",
    "const p9 = 9;",
    "const p10 = 10;",
    "const p11 = 11;",
    "const p12 = 12;",
    "const p13 = 13;",
  ];
  const fenceA = ["```ts", ...sharedPreview, 'export const label = "A B";', "```"].join("\n");
  const fenceB = [
    "```ts",
    ...sharedPreview,
    'export const line14Dup = "SHARED_PREVIEW_LINE_4";',
    'export const label = "A  B";',
    "```",
  ].join("\n");
  const combinedMarkdown = `${fenceA}\n\n${fenceB}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:shared-preview-line:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  const liveWrappers = Array.from(liveText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  expect(liveWrappers).toHaveLength(2);
  liveWrappers[0]!.classList.add("is-expanded");
  liveWrappers[0]!.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:shared-preview-line:item-1", liveBubble);
  textElements.set("stream-working:shared-preview-line:item-1", liveText);

  const measureLine4 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("SHARED_PREVIEW_LINE_4");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "SHARED_PREVIEW_LINE_4".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine4(liveWrappers[0]!) - thirdY);
  position.capture();
  const beforeTop = measureLine4(liveWrappers[0]!);

  liveBubble.remove();
  elements.delete("stream-working:shared-preview-line:item-1");
  textElements.delete("stream-working:shared-preview-line:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:shared-preview-line-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(combinedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:shared-preview-line-saved", savedBubble);
  textElements.set("msg:id:shared-preview-line-saved", savedText);

  const savedWrappers = Array.from(savedText.querySelectorAll<HTMLElement>(".code-block-wrapper"));
  const savedViewportB = savedWrappers[1]!.querySelector(".code-block-viewport")!;
  const walkerSpy = vi.spyOn(document, "createTreeWalker");
  position.reconcile();
  const viewportBWalks = walkerSpy.mock.calls.filter((call) => call[0] === savedViewportB).length;
  walkerSpy.mockRestore();

  expect(viewportBWalks).toBeLessThanOrEqual(1);
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(true);
  expect(savedWrappers[0]!.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(false);
  expect(measureLine4(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});

it("keeps plain-text fallback rows over the Markdown parse limit eligible for split-turn handoff", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:plain-text-fallback";
  position["host"].virtualizer.elementsCache.set("agent-run:plain-text-fallback", runRow);
  rowIndexes.set("agent-run:plain-text-fallback", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const hugeFiller = "x".repeat(41_000);
  const hugePlainText = [
    "```ts",
    "const line1 = 1;",
    "const line2 = 2;",
    "const line3 = 3;",
    "const line4 = 4;",
    "const line5 = 5;",
    "const line6 = 6;",
    "const line7 = 7;",
    "const line8 = 8;",
    "const line9 = 9;",
    'export const line10 = "PLAIN_TEXT_FALLBACK_LINE_10_TARGET";',
    "```",
    hugeFiller,
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:plain-text-fallback:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const livePre = liveText.appendChild(document.createElement("pre"));
  livePre.style.margin = "0";
  livePre.style.lineHeight = "20px";
  livePre.textContent = hugePlainText.slice(0, 600);
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:plain-text-fallback:item-1", liveBubble);
  textElements.set("stream-working:plain-text-fallback:item-1", liveText);

  const measureLine10 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("PLAIN_TEXT_FALLBACK_LINE_10_TARGET");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "PLAIN_TEXT_FALLBACK_LINE_10_TARGET".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveText) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveText);

  liveBubble.remove();
  elements.delete("stream-working:plain-text-fallback:item-1");
  textElements.delete("stream-working:plain-text-fallback:item-1");
  activity.style.height = "20px";

  const part1Key = "agent-run:plain-text-fallback:part:0";
  const part2Key = "agent-run:plain-text-fallback";
  const nextKeys = [
    rows[0]!.dataset.virtualRowKey!,
    part1Key,
    rows[2]!.dataset.virtualRowKey!,
    rows[3]!.dataset.virtualRowKey!,
    part2Key,
  ];
  const nextIndexes = new Map(nextKeys.map((key, index) => [key, index]));
  const projectedRows = [
    {
      kind: "item" as const,
      key: rows[0]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[0]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:plain-text-fallback-saved",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: hugePlainText }],
                },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: rows[2]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[2]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: rows[3]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[3]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part2Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:plain-text-fallback-tail",
                message: { role: "assistant", content: [{ type: "text", text: "Trailing." }] },
              },
            ],
          },
        ],
      },
    },
  ];
  rowIndexes.set(part1Key, 1);
  rowIndexes.set(part2Key, 4);
  position.remap(new Map(), nextKeys, projectedRows);

  const extracted = position.extractRange(
    { startIndex: 3, endIndex: 4, overscan: 0, count: nextKeys.length },
    nextIndexes,
  );
  expect(extracted).toContain(1);

  const savedRow = rows[1]!;
  savedRow.style.height = "auto";
  savedRow.textContent = "";
  savedRow.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, savedRow);
  const savedSpacer = savedRow.appendChild(document.createElement("div"));
  savedSpacer.style.height = "200px";
  const savedBubble = savedRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:plain-text-fallback-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedPre = savedText.appendChild(document.createElement("pre"));
  savedPre.style.margin = "0";
  savedPre.style.lineHeight = "20px";
  savedPre.textContent = hugePlainText.slice(0, 600);
  elements.set("msg:id:plain-text-fallback-saved", savedBubble);
  textElements.set("msg:id:plain-text-fallback-saved", savedText);

  position.reconcile();
  expect(measureLine10(savedText)).toBeCloseTo(beforeTop, 0);
});

it("preserves the second visual line of a wrapped TypeScript fence across handoff", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre code { width: auto; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wrapped-fence";
  position["host"].virtualizer.elementsCache.set("agent-run:wrapped-fence", runRow);
  rowIndexes.set("agent-run:wrapped-fence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const longWrappedLine =
    'export const wrappedConfigValue = "leading_prefix_segment_that_forces_line_wrap_before_WRAPPED_SECOND_LINE_TOKEN_END";';
  const wrappedMarkdown = [
    "```ts",
    "const header = 1;",
    longWrappedLine,
    "const footer = 2;",
    "```",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wrapped-fence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(wrappedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-wrapped");
  liveWrapper.querySelector(".code-block-wrap")?.setAttribute("aria-pressed", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:wrapped-fence:item-1", liveBubble);
  textElements.set("stream-working:wrapped-fence:item-1", liveText);

  const measureWrappedToken = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("WRAPPED_SECOND_LINE_TOKEN_END");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "WRAPPED_SECOND_LINE_TOKEN_END".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureWrappedToken(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureWrappedToken(liveWrapper);

  liveBubble.remove();
  elements.delete("stream-working:wrapped-fence:item-1");
  textElements.delete("stream-working:wrapped-fence:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:wrapped-fence-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(wrappedMarkdown, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:wrapped-fence-saved", savedBubble);
  textElements.set("msg:id:wrapped-fence-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-wrapped")).toBe(true);
  expect(savedWrapper.querySelector(".code-block-wrap")?.getAttribute("aria-pressed")).toBe("true");
  expect(measureWrappedToken(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("preserves the reading line when finalization appends lines below an expanded streaming fence", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:extended-fence";
  position["host"].virtualizer.elementsCache.set("agent-run:extended-fence", runRow);
  rowIndexes.set("agent-run:extended-fence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveLines = [
    "```ts",
    "const line1 = 1;",
    "const line2 = 2;",
    "const line3 = 3;",
    "const line4 = 4;",
    "const line5 = 5;",
    "const line6 = 6;",
    "const line7 = 7;",
    "const line8 = 8;",
    "const line9 = 9;",
    'export const line10 = "EXTENDED_STREAMING_FENCE_LINE_10";',
    "const line11 = 11;",
    "const line12 = 12;",
    "```",
  ];
  const savedLines = [
    ...liveLines.slice(0, -1),
    "const line13 = 13;",
    "const line14 = 14;",
    "const line15 = 15;",
    "```",
  ];

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:extended-fence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(liveLines.join("\n"), {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:extended-fence:item-1", liveBubble);
  textElements.set("stream-working:extended-fence:item-1", liveText);

  const measureLine10 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("EXTENDED_STREAMING_FENCE_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "EXTENDED_STREAMING_FENCE_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  liveBubble.remove();
  elements.delete("stream-working:extended-fence:item-1");
  textElements.delete("stream-working:extended-fence:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:extended-fence-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(savedLines.join("\n"), {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:extended-fence-saved", savedBubble);
  textElements.set("msg:id:extended-fence-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedWrapper.querySelector(".code-block-expand")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(measureLine10(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("keeps the original live anchor across reconciliation passes while multi-batch split-turn fragments mount with no fallback row", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:no-fallback-batch";
  position["host"].virtualizer.elementsCache.set("agent-run:no-fallback-batch", runRow);
  rowIndexes.set("agent-run:no-fallback-batch", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetLine = "BATCH_THREE_NO_FALLBACK_TARGET_LINE";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:no-fallback-batch:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.lineHeight = "24px";
  liveP.textContent = targetLine;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:no-fallback-batch:item-1", liveBubble);
  textElements.set("stream-working:no-fallback-batch:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // Remove the live row completely so no fallback row or next bubble exists in the viewport.
  liveBubble.remove();
  elements.delete("stream-working:no-fallback-batch:item-1");
  textElements.delete("stream-working:no-fallback-batch:item-1");
  runRow.remove();
  position["host"].virtualizer.elementsCache.delete("agent-run:no-fallback-batch");

  // 8 clipped-code decoy fragments (Batches 1 & 2) + 1 visible target fragment in Batch 3 (index 8).
  const clippedDecoyMd = [
    "```ts",
    "const d1 = 1;",
    "const d2 = 2;",
    "const d3 = 3;",
    "const d4 = 4;",
    "const d5 = 5;",
    "const d6 = 6;",
    "const d7 = 7;",
    `const d8 = "${targetLine}";`,
    "```",
  ].join("\n");
  const fragmentKeys = Array.from({ length: 9 }, (_, i) => `agent-run:no-fallback-batch:part:${i}`);
  const projectedRows = fragmentKeys.map((key, i) => ({
    kind: "item" as const,
    key,
    item: {
      kind: "agent-run-frame" as const,
      parts: [
        {
          kind: "group" as const,
          messages: [
            {
              key: `msg:id:no-fallback-${i}`,
              message: {
                role: "assistant",
                content: [
                  {
                    type: "text",
                    text: i === 8 ? targetLine : clippedDecoyMd,
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  }));
  const nextIndexes = new Map(fragmentKeys.map((key, index) => [key, index]));
  rowIndexes.clear();
  for (const [k, v] of nextIndexes) {
    rowIndexes.set(k, v);
  }
  position.remap(new Map(), fragmentKeys, projectedRows);

  // Helper to mount a batch of fragment rows into the DOM.
  const mountFragment = (i: number) => {
    const key = fragmentKeys[i]!;
    const rowEl = document.createElement("div");
    rowEl.className = "chat-virtual-row";
    rowEl.dataset.virtualRowKey = key;
    rowEl.style.height = "auto";
    if (i === 8) {
      const spacer = rowEl.appendChild(document.createElement("div"));
      spacer.style.height = "200px";
    }
    const b = rowEl.appendChild(document.createElement("div"));
    b.dataset.messageId = `msg:id:no-fallback-${i}`;
    const t = b.appendChild(document.createElement("div"));
    t.className = "chat-text";
    if (i === 8) {
      const p = t.appendChild(document.createElement("p"));
      p.style.lineHeight = "24px";
      p.textContent = targetLine;
    } else {
      t.innerHTML = toSanitizedMarkdownHtml(clippedDecoyMd, {
        codeBlockInteraction: "interactive",
      });
    }
    viewport.firstElementChild!.appendChild(rowEl);
    position["host"].virtualizer.elementsCache.set(key, rowEl);
    elements.set(`msg:id:no-fallback-${i}`, b);
    textElements.set(`msg:id:no-fallback-${i}`, t);
    return t;
  };

  // Reconcile before Batch 1 mounts -> must keep original anchor (not recapture!).
  position.reconcile();
  // Mount Batch 1 (0..3) and reconcile -> advances to Batch 2, still keeps original anchor.
  for (let i = 0; i < 4; i++) {
    mountFragment(i);
  }
  position.reconcile();
  // Mount Batch 2 (4..7) and reconcile -> advances to Batch 3 (index 8), still keeps original anchor.
  for (let i = 4; i < 8; i++) {
    mountFragment(i);
  }
  position.reconcile();
  // Mount Batch 3 (index 8) and reconcile -> resolves and anchors target line at beforeTop!
  const targetText = mountFragment(8);
  position.reconcile();
  const targetP = targetText.querySelector<HTMLElement>("p")!;
  expect(targetP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("waits for the full final candidate batch to mount before committing a retained match", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:final-batch-ambiguous";
  position["host"].virtualizer.elementsCache.set("agent-run:final-batch-ambiguous", runRow);
  rowIndexes.set("agent-run:final-batch-ambiguous", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const dupLine = "FINAL_BATCH_DUPLICATE_TARGET_LINE";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:final-batch-ambiguous:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.lineHeight = "24px";
  liveP.textContent = dupLine;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:final-batch-ambiguous:item-1", liveBubble);
  textElements.set("stream-working:final-batch-ambiguous:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();

  liveBubble.remove();
  elements.delete("stream-working:final-batch-ambiguous:item-1");
  textElements.delete("stream-working:final-batch-ambiguous:item-1");
  runRow.remove();
  position["host"].virtualizer.elementsCache.delete("agent-run:final-batch-ambiguous");

  const fragmentKeys = Array.from(
    { length: 5 },
    (_, i) => `agent-run:final-batch-ambiguous:part:${i}`,
  );
  const projectedRows = fragmentKeys.map((key, i) => ({
    kind: "item" as const,
    key,
    item: {
      kind: "agent-run-frame" as const,
      parts: [
        {
          kind: "group" as const,
          messages: [
            {
              key: `msg:id:final-ambig-${i}`,
              message: {
                role: "assistant",
                content: [{ type: "text", text: dupLine }],
              },
            },
          ],
        },
      ],
    },
  }));
  rowIndexes.clear();
  fragmentKeys.forEach((k, i) => rowIndexes.set(k, i));
  position.remap(new Map(), fragmentKeys, projectedRows);

  const mountFrag = (i: number, hasVisibleCopy: boolean) => {
    const key = fragmentKeys[i]!;
    const rowEl = document.createElement("div");
    rowEl.className = "chat-virtual-row";
    rowEl.dataset.virtualRowKey = key;
    rowEl.style.height = "auto";
    const b = rowEl.appendChild(document.createElement("div"));
    b.dataset.messageId = `msg:id:final-ambig-${i}`;
    const t = b.appendChild(document.createElement("div"));
    t.className = "chat-text";
    if (hasVisibleCopy) {
      const p = t.appendChild(document.createElement("p"));
      p.style.lineHeight = "24px";
      p.textContent = dupLine;
    }
    viewport.firstElementChild!.appendChild(rowEl);
    position["host"].virtualizer.elementsCache.set(key, rowEl);
    elements.set(`msg:id:final-ambig-${i}`, b);
    textElements.set(`msg:id:final-ambig-${i}`, t);
  };

  mountFrag(0, true);
  mountFrag(1, false);
  mountFrag(2, false);
  mountFrag(3, false);
  position.reconcile();
  // Reconcile AGAIN before part:4 mounts -> MUST NOT prematurely commit part:0!
  position.reconcile();
  expect(position["anchor"]?.messageKey).toBe("stream-working:final-batch-ambiguous:item-1");

  mountFrag(4, true);
  position.reconcile();
  expect(position["anchor"]?.messageKey).not.toBe("msg:id:final-ambig-0");
});

it("keeps the pending candidate anchor across a passive native bottom clamp during onScroll", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:pending-clamp";
  position["host"].virtualizer.elementsCache.set("agent-run:pending-clamp", runRow);
  rowIndexes.set("agent-run:pending-clamp", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetLine = "PENDING_CLAMP_SURVIVES_ONSCROLL_LINE";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:pending-clamp:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.lineHeight = "24px";
  liveP.textContent = targetLine;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:pending-clamp:item-1", liveBubble);
  textElements.set("stream-working:pending-clamp:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:pending-clamp:item-1");
  textElements.delete("stream-working:pending-clamp:item-1");
  runRow.remove();
  position["host"].virtualizer.elementsCache.delete("agent-run:pending-clamp");

  const part0Key = "agent-run:pending-clamp:part:0";
  const part1Key = "agent-run:pending-clamp";
  const nextKeys = [rows[0]!.dataset.virtualRowKey!, part0Key, part1Key];
  const projectedRows = [
    {
      kind: "item" as const,
      key: rows[0]!.dataset.virtualRowKey!,
      item: { kind: "group" as const, key: rows[0]!.dataset.virtualRowKey!, messages: [] },
    },
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:pending-clamp-target",
                message: { role: "assistant", content: [{ type: "text", text: targetLine }] },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:pending-clamp-tail",
                message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
              },
            ],
          },
        ],
      },
    },
  ];
  rowIndexes.clear();
  nextKeys.forEach((k, i) => rowIndexes.set(k, i));
  position.remap(new Map(), nextKeys, projectedRows);

  viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  position.onScroll();
  expect(position["anchor"]?.messageKey).toBe("stream-working:pending-clamp:item-1");

  const targetRow = rows[1]!;
  targetRow.style.height = "auto";
  targetRow.textContent = "";
  targetRow.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, targetRow);
  const spacer = targetRow.appendChild(document.createElement("div"));
  spacer.style.height = "200px";
  const savedBubble = targetRow.appendChild(document.createElement("div"));
  savedBubble.dataset.messageId = "msg:id:pending-clamp-target";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.lineHeight = "24px";
  savedP.textContent = targetLine;
  elements.set("msg:id:pending-clamp-target", savedBubble);
  textElements.set("msg:id:pending-clamp-target", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("retains a provisional extended code fence from an earlier batch when later batches have no exact match", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:batch-extended-fence";
  position["host"].virtualizer.elementsCache.set("agent-run:batch-extended-fence", runRow);
  rowIndexes.set("agent-run:batch-extended-fence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveLines = [
    "```ts",
    "const b1 = 1;",
    "const b2 = 2;",
    "const b3 = 3;",
    "const b4 = 4;",
    "const b5 = 5;",
    "const b6 = 6;",
    "const b7 = 7;",
    "const b8 = 8;",
    "const b9 = 9;",
    'export const line10 = "BATCH_ONE_EXTENDED_FENCE_LINE_10";',
    "const b11 = 11;",
    "```",
  ];
  const extendedMd = [...liveLines.slice(0, -1), "const b12 = 12;", "const b13 = 13;", "```"].join(
    "\n",
  );
  const unrelatedFenceMd = [
    "```ts",
    "// Different fence",
    "const u2 = 2;",
    "const u3 = 3;",
    "const u4 = 4;",
    "const u5 = 5;",
    "const u6 = 6;",
    "const u7 = 7;",
    "const u8 = 8;",
    "const u9 = 9;",
    'export const line10 = "BATCH_ONE_EXTENDED_FENCE_LINE_10";',
    "```",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:batch-extended-fence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(liveLines.join("\n"), {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:batch-extended-fence:item-1", liveBubble);
  textElements.set("stream-working:batch-extended-fence:item-1", liveText);

  const measureLine10 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("BATCH_ONE_EXTENDED_FENCE_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "BATCH_ONE_EXTENDED_FENCE_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  liveBubble.remove();
  elements.delete("stream-working:batch-extended-fence:item-1");
  textElements.delete("stream-working:batch-extended-fence:item-1");
  runRow.remove();
  position["host"].virtualizer.elementsCache.delete("agent-run:batch-extended-fence");

  const fragmentKeys = Array.from(
    { length: 5 },
    (_, i) => `agent-run:batch-extended-fence:part:${i}`,
  );
  const projectedRows = fragmentKeys.map((key, i) => ({
    kind: "item" as const,
    key,
    item: {
      kind: "agent-run-frame" as const,
      parts: [
        {
          kind: "group" as const,
          messages: [
            {
              key: `msg:id:batch-ext-${i}`,
              message: {
                role: "assistant",
                content: [{ type: "text", text: i === 0 ? extendedMd : unrelatedFenceMd }],
              },
            },
          ],
        },
      ],
    },
  }));
  rowIndexes.clear();
  fragmentKeys.forEach((k, i) => rowIndexes.set(k, i));
  position.remap(new Map(), fragmentKeys, projectedRows);

  const mountFrag = (i: number) => {
    const key = fragmentKeys[i]!;
    const rowEl = document.createElement("div");
    rowEl.className = "chat-virtual-row";
    rowEl.dataset.virtualRowKey = key;
    rowEl.style.height = "auto";
    if (i === 0) {
      const spacer = rowEl.appendChild(document.createElement("div"));
      spacer.style.height = "200px";
    }
    const b = rowEl.appendChild(document.createElement("div"));
    b.dataset.messageId = `msg:id:batch-ext-${i}`;
    const t = b.appendChild(document.createElement("div"));
    t.className = "chat-text";
    t.innerHTML = toSanitizedMarkdownHtml(i === 0 ? extendedMd : unrelatedFenceMd, {
      codeBlockInteraction: "interactive",
    });
    viewport.firstElementChild!.appendChild(rowEl);
    position["host"].virtualizer.elementsCache.set(key, rowEl);
    elements.set(`msg:id:batch-ext-${i}`, b);
    textElements.set(`msg:id:batch-ext-${i}`, t);
    return t;
  };

  const extendedText = mountFrag(0);
  mountFrag(1);
  mountFrag(2);
  mountFrag(3);
  position.reconcile();
  expect(position["anchor"]?.candidateRowKeys).toContain(fragmentKeys[0]);
  expect(position["anchor"]?.candidateRowKeys).toContain(fragmentKeys[4]);

  mountFrag(4);
  position.reconcile();
  const savedWrapper = extendedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("restores line 20 when an expanded horizontally scrolled fence repeats the same long line at lines 10 and 20", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:repeated-line-20";
  position["host"].virtualizer.elementsCache.set("agent-run:repeated-line-20", runRow);
  rowIndexes.set("agent-run:repeated-line-20", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLongLine =
    'export const repeatedSegment = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_REPEATED_HORIZ_TARGET_SUFFIX";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedLongLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedLongLine,
    "const tail_21 = 21;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:repeated-line-20:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:repeated-line-20:item-1", liveBubble);
  textElements.set("stream-working:repeated-line-20:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("REPEATED_HORIZ_TARGET_SUFFIX");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "REPEATED_HORIZ_TARGET_SUFFIX".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("REPEATED_HORIZ_TARGET_SUFFIX", idx + 1);
      }
    }
    return Number.NaN;
  };

  liveCodeViewport.scrollLeft = 240;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;
  expect(beforeScrollLeft).toBeGreaterThan(100);

  liveBubble.remove();
  elements.delete("stream-working:repeated-line-20:item-1");
  textElements.delete("stream-working:repeated-line-20:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:repeated-line-20-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:repeated-line-20-saved", savedBubble);
  textElements.set("msg:id:repeated-line-20-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureSecondOccurrence(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("does not read scrollHeight during ordinary saved-history onScroll when no handoff is pending", () => {
  const { position, viewport } = readingPosition(0);
  viewport.scrollTop = 180;
  position.capture();
  const readScrollHeight = vi.spyOn(viewport, "scrollHeight", "get");
  viewport.scrollTop = 140;
  position.onScroll();
  expect(readScrollHeight).not.toHaveBeenCalled();
  readScrollHeight.mockRestore();
});

it("preserves line 20 in a repeated horizontally scrolled fence when deferred highlighting replaces the captured text node before finalization", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:deferred-hl-line20";
  position["host"].virtualizer.elementsCache.set("agent-run:deferred-hl-line20", runRow);
  rowIndexes.set("agent-run:deferred-hl-line20", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLongLine =
    'export const repeatedSegment = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_DEFERRED_HL_LINE_20_SUFFIX";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedLongLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedLongLine,
    "const tail_21 = 21;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:deferred-hl-line20:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:deferred-hl-line20:item-1", liveBubble);
  textElements.set("stream-working:deferred-hl-line20:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("DEFERRED_HL_LINE_20_SUFFIX");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "DEFERRED_HL_LINE_20_SUFFIX".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("DEFERRED_HL_LINE_20_SUFFIX", idx + 1);
      }
    }
    return Number.NaN;
  };

  liveCodeViewport.scrollLeft = 240;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  // Simulate deferred syntax highlighting replacing all Text nodes inside <code> with fresh <span> tokens without scrolling or resizing.
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  liveBubble.remove();
  elements.delete("stream-working:deferred-hl-line20:item-1");
  textElements.delete("stream-working:deferred-hl-line20:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:deferred-hl-line20-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:deferred-hl-line20-saved", savedBubble);
  textElements.set("msg:id:deferred-hl-line20-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureSecondOccurrence(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("keeps the reader on the second of two identical standalone paragraphs when reasoning collapses on save", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:repeated-paragraph";
  position["host"].virtualizer.elementsCache.set("agent-run:repeated-paragraph", runRow);
  rowIndexes.set("agent-run:repeated-paragraph", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedPara = "Identical standalone paragraph repeated in the same streaming reply.";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:repeated-paragraph:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP1 = liveText.appendChild(document.createElement("p"));
  liveP1.style.cssText = "margin:0 0 80px;line-height:24px";
  liveP1.textContent = repeatedPara;
  const liveP2 = liveText.appendChild(document.createElement("p"));
  liveP2.style.cssText = "margin:0;line-height:24px";
  liveP2.textContent = repeatedPara;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:repeated-paragraph:item-1", liveBubble);
  textElements.set("stream-working:repeated-paragraph:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP2.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP2.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:repeated-paragraph:item-1");
  textElements.delete("stream-working:repeated-paragraph:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:repeated-paragraph-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP1 = savedText.appendChild(document.createElement("p"));
  savedP1.style.cssText = "margin:0 0 80px;line-height:24px";
  savedP1.textContent = repeatedPara;
  const savedP2 = savedText.appendChild(document.createElement("p"));
  savedP2.style.cssText = "margin:0;line-height:24px";
  savedP2.textContent = repeatedPara;
  elements.set("msg:id:repeated-paragraph-saved", savedBubble);
  textElements.set("msg:id:repeated-paragraph-saved", savedText);

  position.reconcile();
  expect(savedP2.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves the reading line when deferred highlighting trims the plaintext tail Text node in place", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:inplace-tail-trim";
  position["host"].virtualizer.elementsCache.set("agent-run:inplace-tail-trim", runRow);
  rowIndexes.set("agent-run:inplace-tail-trim", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLongLine =
    'export const repeatedSegment = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_INPLACE_TRIM_LINE_20";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedLongLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedLongLine,
    "const tail_21 = 21;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:inplace-tail-trim:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  // Start with a single plaintext tail Text node (exact state before deferred highlighter chunks arrive).
  const rawCode = liveCodeEl.textContent ?? "";
  const tailNode = document.createTextNode(rawCode);
  liveCodeEl.replaceChildren(tailNode);

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:inplace-tail-trim:item-1", liveBubble);
  textElements.set("stream-working:inplace-tail-trim:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("INPLACE_TRIM_LINE_20");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "INPLACE_TRIM_LINE_20".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("INPLACE_TRIM_LINE_20", idx + 1);
      }
    }
    return Number.NaN;
  };

  liveCodeViewport.scrollLeft = 240;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  // Simulate deferred highlighter chunk: insert highlighted <span> for the first 12 lines BEFORE tailNode and deleteData(0, chunkLen) in place!
  const splitIdx = rawCode.indexOf("const mid_13");
  expect(splitIdx).toBeGreaterThan(0);
  const chunkSpan = document.createElement("span");
  chunkSpan.className = "hljs-chunk";
  chunkSpan.textContent = rawCode.slice(0, splitIdx);
  liveCodeEl.insertBefore(chunkSpan, tailNode);
  tailNode.deleteData(0, splitIdx);

  liveBubble.remove();
  elements.delete("stream-working:inplace-tail-trim:item-1");
  textElements.delete("stream-working:inplace-tail-trim:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:inplace-tail-trim-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:inplace-tail-trim-saved", savedBubble);
  textElements.set("msg:id:inplace-tail-trim-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureSecondOccurrence(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("ignores a hidden copy inside a closed disclosure when counting occurrences for a visible paragraph", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:closed-details-occurrence";
  position["host"].virtualizer.elementsCache.set("agent-run:closed-details-occurrence", runRow);
  rowIndexes.set("agent-run:closed-details-occurrence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedPara = "Paragraph duplicated inside a closed disclosure body.";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:closed-details-occurrence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = `<details><summary>Hidden</summary><p>${sharedPara}</p></details><p style="margin:0;line-height:24px">${sharedPara}</p>`;
  const liveVisibleP = liveText.querySelectorAll<HTMLElement>("p")[1]!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:closed-details-occurrence:item-1", liveBubble);
  textElements.set("stream-working:closed-details-occurrence:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveVisibleP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveVisibleP.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:closed-details-occurrence:item-1");
  textElements.delete("stream-working:closed-details-occurrence:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:closed-details-occurrence-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = `<details><summary>Hidden</summary><p>${sharedPara}</p></details><p style="margin:0;line-height:24px">${sharedPara}</p>`;
  const savedVisibleP = savedText.querySelectorAll<HTMLElement>("p")[1]!;
  elements.set("msg:id:closed-details-occurrence-saved", savedBubble);
  textElements.set("msg:id:closed-details-occurrence-saved", savedText);

  position.reconcile();
  expect(savedVisibleP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves the reading line when a deferred highlighting chunk crosses past the anchored character on a wrapped line", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre code { width: auto; min-width: 0; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:chunk-crosses-anchor";
  position["host"].virtualizer.elementsCache.set("agent-run:chunk-crosses-anchor", runRow);
  rowIndexes.set("agent-run:chunk-crosses-anchor", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedWrappedLine =
    'export const wrappedValue = "alpha beta gamma delta epsilon zeta eta theta iota kappa CROSS_ANCHOR_TARGET_LINE_20";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedWrappedLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedWrappedLine,
    "const tail_21 = 21;",
    "const tail_22 = 22;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:chunk-crosses-anchor:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded", "is-wrapped");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  liveWrapper.querySelector(".code-block-wrap")?.setAttribute("aria-pressed", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  const tailNode = document.createTextNode(rawCode);
  liveCodeEl.replaceChildren(tailNode);

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:chunk-crosses-anchor:item-1", liveBubble);
  textElements.set("stream-working:chunk-crosses-anchor:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("CROSS_ANCHOR_TARGET_LINE_20");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "CROSS_ANCHOR_TARGET_LINE_20".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("CROSS_ANCHOR_TARGET_LINE_20", idx + 1);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);

  // Highlight chunk extends PAST the anchored line 20 while leaving tail_22 in tailNode!
  const splitPastAnchor = rawCode.indexOf("const tail_22");
  expect(splitPastAnchor).toBeGreaterThan(0);
  const chunkSpan = document.createElement("span");
  chunkSpan.className = "hljs-chunk";
  chunkSpan.textContent = rawCode.slice(0, splitPastAnchor);
  liveCodeEl.insertBefore(chunkSpan, tailNode);
  tailNode.deleteData(0, splitPastAnchor);

  liveBubble.remove();
  elements.delete("stream-working:chunk-crosses-anchor:item-1");
  textElements.delete("stream-working:chunk-crosses-anchor:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:chunk-crosses-anchor-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:chunk-crosses-anchor-saved", savedBubble);
  textElements.set("msg:id:chunk-crosses-anchor-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedWrapper.classList.contains("is-wrapped")).toBe(true);
  expect(measureSecondOccurrence(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("excludes a clipped copy on line 8 of a collapsed code fence when counting occurrences for a visible paragraph", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:clipped-code-occurrence";
  position["host"].virtualizer.elementsCache.set("agent-run:clipped-code-occurrence", runRow);
  rowIndexes.set("agent-run:clipped-code-occurrence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedLine = "Shared visible line.";
  const md = [
    "```ts",
    ...Array.from({ length: 7 }, (_, i) => `const line_${i + 1} = ${i + 1};`),
    sharedLine,
    "const line_9 = 9;",
    "```",
    "",
    sharedLine,
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:clipped-code-occurrence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveParagraph = liveText.querySelector<HTMLElement>("p")!;
  liveParagraph.style.cssText = "margin:0;line-height:24px";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:clipped-code-occurrence:item-1", liveBubble);
  textElements.set("stream-working:clipped-code-occurrence:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveParagraph.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveParagraph.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:clipped-code-occurrence:item-1");
  textElements.delete("stream-working:clipped-code-occurrence:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:clipped-code-occurrence-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const savedParagraph = savedText.querySelector<HTMLElement>("p")!;
  savedParagraph.style.cssText = "margin:0;line-height:24px";
  elements.set("msg:id:clipped-code-occurrence-saved", savedBubble);
  textElements.set("msg:id:clipped-code-occurrence-saved", savedText);

  position.reconcile();
  expect(savedParagraph.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves a wrapped code anchor when deferred highlighting completes and removes the plaintext tail", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre code { width: auto; min-width: 0; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wrapped-tail-removed";
  position["host"].virtualizer.elementsCache.set("agent-run:wrapped-tail-removed", runRow);
  rowIndexes.set("agent-run:wrapped-tail-removed", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedWrappedLine =
    'export const wrappedFinal = "alpha beta gamma delta epsilon zeta eta theta iota kappa WRAPPED_TAIL_REMOVED_LINE_20";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedWrappedLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedWrappedLine,
    "const tail_21 = 21;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wrapped-tail-removed:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded", "is-wrapped");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  liveWrapper.querySelector(".code-block-wrap")?.setAttribute("aria-pressed", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:wrapped-tail-removed:item-1", liveBubble);
  textElements.set("stream-working:wrapped-tail-removed:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("WRAPPED_TAIL_REMOVED_LINE_20");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "WRAPPED_TAIL_REMOVED_LINE_20".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("WRAPPED_TAIL_REMOVED_LINE_20", idx + 1);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);

  // Deferred highlighting completes: removes the original plaintext tail completely and replaces with highlighted spans.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  // Production order: remap runs before Solid commits the new DOM and removes liveBubble.
  position.remap(
    new Map([["msg:id:wrapped-tail-removed-saved", "agent-run:wrapped-tail-removed"]]),
    ["agent-run:wrapped-tail-removed"],
  );

  liveBubble.remove();
  elements.delete("stream-working:wrapped-tail-removed:item-1");
  textElements.delete("stream-working:wrapped-tail-removed:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:wrapped-tail-removed-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:wrapped-tail-removed-saved", savedBubble);
  textElements.set("msg:id:wrapped-tail-removed-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedWrapper.classList.contains("is-wrapped")).toBe(true);
  expect(measureSecondOccurrence(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("excludes a horizontally clipped copy on line 1 of an unwrapped code fence when counting occurrences for a visible paragraph", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:horiz-clipped-occurrence";
  position["host"].virtualizer.elementsCache.set("agent-run:horiz-clipped-occurrence", runRow);
  rowIndexes.set("agent-run:horiz-clipped-occurrence", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedLine = "Shared short line.";
  const md = [
    "```ts",
    `const farRight = "${"x".repeat(120)} ${sharedLine}";`,
    "```",
    "",
    sharedLine,
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:horiz-clipped-occurrence:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveParagraph = liveText.querySelector<HTMLElement>("p")!;
  liveParagraph.style.cssText = "margin:0;line-height:24px";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:horiz-clipped-occurrence:item-1", liveBubble);
  textElements.set("stream-working:horiz-clipped-occurrence:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveParagraph.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveParagraph.getBoundingClientRect().top;

  // remap runs while liveBubble is still connected so live horizontal clipping is measured.
  position.remap(
    new Map([["msg:id:horiz-clipped-occurrence-saved", "agent-run:horiz-clipped-occurrence"]]),
    ["agent-run:horiz-clipped-occurrence"],
  );

  liveBubble.remove();
  elements.delete("stream-working:horiz-clipped-occurrence:item-1");
  textElements.delete("stream-working:horiz-clipped-occurrence:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:horiz-clipped-occurrence-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const savedParagraph = savedText.querySelector<HTMLElement>("p")!;
  savedParagraph.style.cssText = "margin:0;line-height:24px";
  elements.set("msg:id:horiz-clipped-occurrence-saved", savedBubble);
  textElements.set("msg:id:horiz-clipped-occurrence-saved", savedText);

  position.reconcile();
  expect(savedParagraph.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("maps repeated paragraphs through the saved segment boundary when an earlier segment is prepended on save", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:combined-segment-ordinal";
  position["host"].virtualizer.elementsCache.set("agent-run:combined-segment-ordinal", runRow);
  rowIndexes.set("agent-run:combined-segment-ordinal", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedPara = "Shared paragraph repeated across merged segments.";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:combined-segment-ordinal:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveHeader = liveText.appendChild(document.createElement("p"));
  liveHeader.style.cssText = "margin:0 0 20px;line-height:24px";
  liveHeader.textContent = "Second segment lead-in.";
  const liveP1 = liveText.appendChild(document.createElement("p"));
  liveP1.style.cssText = "margin:0 0 80px;line-height:24px";
  liveP1.textContent = sharedPara;
  const liveP2 = liveText.appendChild(document.createElement("p"));
  liveP2.style.cssText = "margin:0;line-height:24px";
  liveP2.textContent = sharedPara;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:combined-segment-ordinal:item-2", liveBubble);
  textElements.set("stream-working:combined-segment-ordinal:item-2", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP2.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP2.getBoundingClientRect().top;

  position.remap(
    new Map([["msg:id:combined-segment-ordinal-saved", "agent-run:combined-segment-ordinal"]]),
    ["agent-run:combined-segment-ordinal"],
  );

  liveBubble.remove();
  elements.delete("stream-working:combined-segment-ordinal:item-2");
  textElements.delete("stream-working:combined-segment-ordinal:item-2");
  activity.style.height = "20px";

  // Saved bubble prepends earlier segment A (which also contains sharedPara) before segment B (liveHeader + liveP1 + liveP2).
  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:combined-segment-ordinal-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedEarlier = savedText.appendChild(document.createElement("p"));
  savedEarlier.style.cssText = "margin:0 0 40px;line-height:24px";
  savedEarlier.textContent = sharedPara;
  const savedHeader = savedText.appendChild(document.createElement("p"));
  savedHeader.style.cssText = "margin:0 0 20px;line-height:24px";
  savedHeader.textContent = "Second segment lead-in.";
  const savedP1 = savedText.appendChild(document.createElement("p"));
  savedP1.style.cssText = "margin:0 0 80px;line-height:24px";
  savedP1.textContent = sharedPara;
  const savedP2 = savedText.appendChild(document.createElement("p"));
  savedP2.style.cssText = "margin:0;line-height:24px";
  savedP2.textContent = sharedPara;
  elements.set("msg:id:combined-segment-ordinal-saved", savedBubble);
  textElements.set("msg:id:combined-segment-ordinal-saved", savedText);

  position.reconcile();
  // Must anchor to savedP2 (3rd overall copy, 2nd copy of segment B), NOT savedP1!
  expect(savedP2.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("carries the segment boundary for a unique live paragraph when an earlier segment with the same paragraph is prepended on save", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:single-copy-segment-boundary";
  position["host"].virtualizer.elementsCache.set("agent-run:single-copy-segment-boundary", runRow);
  rowIndexes.set("agent-run:single-copy-segment-boundary", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedPara = "Unique paragraph inside live segment B.";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:single-copy-segment-boundary:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveLead = liveText.appendChild(document.createElement("p"));
  liveLead.style.cssText = "margin:0 0 20px;line-height:24px";
  liveLead.textContent = "Distinct lead-in for segment B.";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = sharedPara;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:single-copy-segment-boundary:item-2", liveBubble);
  textElements.set("stream-working:single-copy-segment-boundary:item-2", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  position.remap(
    new Map([
      ["msg:id:single-copy-segment-boundary-saved", "agent-run:single-copy-segment-boundary"],
    ]),
    ["agent-run:single-copy-segment-boundary"],
  );

  liveBubble.remove();
  elements.delete("stream-working:single-copy-segment-boundary:item-2");
  textElements.delete("stream-working:single-copy-segment-boundary:item-2");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:single-copy-segment-boundary-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedEarlier = savedText.appendChild(document.createElement("p"));
  savedEarlier.style.cssText = "margin:0 0 40px;line-height:24px";
  savedEarlier.textContent = sharedPara;
  const savedLead = savedText.appendChild(document.createElement("p"));
  savedLead.style.cssText = "margin:0 0 20px;line-height:24px";
  savedLead.textContent = "Distinct lead-in for segment B.";
  const savedP = savedText.appendChild(document.createElement("p"));
  savedP.style.cssText = "margin:0;line-height:24px";
  savedP.textContent = sharedPara;
  elements.set("msg:id:single-copy-segment-boundary-saved", savedBubble);
  textElements.set("msg:id:single-copy-segment-boundary-saved", savedText);

  position.reconcile();
  expect(savedP.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves the horizontal code position when deferred highlighting removes the plaintext tail on a line with repeated tokens", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:horiz-repeat-tail-removed";
  position["host"].virtualizer.elementsCache.set("agent-run:horiz-repeat-tail-removed", runRow);
  rowIndexes.set("agent-run:horiz-repeat-tail-removed", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedChunk = "REPEAT_TOKEN_SEG_0123456789 ";
  const longLine = `const row = "${repeatedChunk.repeat(10)}";`;
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    longLine,
    "const after_11 = 11;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:horiz-repeat-tail-removed:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:horiz-repeat-tail-removed:item-1", liveBubble);
  textElements.set("stream-working:horiz-repeat-tail-removed:item-1", liveText);

  const measureLine10Top = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("REPEAT_TOKEN_SEG_0123456789");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "REPEAT_TOKEN_SEG_0123456789".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  // Scroll horizontally past the first several repeats on line 10!
  liveCodeViewport.scrollLeft = 900;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10Top(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10Top(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  // Deferred highlighting completes and removes the plaintext tail completely.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  position.remap(
    new Map([["msg:id:horiz-repeat-tail-removed-saved", "agent-run:horiz-repeat-tail-removed"]]),
    ["agent-run:horiz-repeat-tail-removed"],
  );

  liveBubble.remove();
  elements.delete("stream-working:horiz-repeat-tail-removed:item-1");
  textElements.delete("stream-working:horiz-repeat-tail-removed:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:horiz-repeat-tail-removed-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:horiz-repeat-tail-removed-saved", savedBubble);
  textElements.set("msg:id:horiz-repeat-tail-removed-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureLine10Top(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("keeps segment identity when the whole standalone live paragraph repeats an identical earlier segment", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:identical-whole-segment";
  position["host"].virtualizer.elementsCache.set("agent-run:identical-whole-segment", runRow);
  rowIndexes.set("agent-run:identical-whole-segment", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const standalonePara = "Repeated standalone paragraph.";
  const earlierLiveBubble = runRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:identical-whole-segment:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  const earlierLiveP = earlierLiveText.appendChild(document.createElement("p"));
  earlierLiveP.style.cssText = "margin:0 0 80px;line-height:24px";
  earlierLiveP.textContent = standalonePara;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:identical-whole-segment:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = standalonePara;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-seg:identical-whole-segment:0", earlierLiveBubble);
  textElements.set("stream-seg:identical-whole-segment:0", earlierLiveText);
  elements.set("stream-working:identical-whole-segment:item-2", liveBubble);
  textElements.set("stream-working:identical-whole-segment:item-2", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  position.remap(
    new Map([["msg:id:identical-whole-segment-saved", "agent-run:identical-whole-segment"]]),
    ["agent-run:identical-whole-segment"],
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:identical-whole-segment:0");
  textElements.delete("stream-seg:identical-whole-segment:0");
  elements.delete("stream-working:identical-whole-segment:item-2");
  textElements.delete("stream-working:identical-whole-segment:item-2");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:identical-whole-segment-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP1 = savedText.appendChild(document.createElement("p"));
  savedP1.style.cssText = "margin:0 0 80px;line-height:24px";
  savedP1.textContent = standalonePara;
  const savedP2 = savedText.appendChild(document.createElement("p"));
  savedP2.style.cssText = "margin:0;line-height:24px";
  savedP2.textContent = standalonePara;
  elements.set("msg:id:identical-whole-segment-saved", savedBubble);
  textElements.set("msg:id:identical-whole-segment-saved", savedText);

  position.reconcile();
  expect(savedP2.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("refreshes saved code offsets when deferred highlighting mutates a retained saved fence between candidate batches", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:saved-hl-batch";
  position["host"].virtualizer.elementsCache.set("agent-run:saved-hl-batch", liveRow);
  rowIndexes.set("agent-run:saved-hl-batch", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLongLine =
    'export const batchVal = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_SAVED_HL_BATCH_LINE_20";';
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    repeatedLongLine,
    ...Array.from({ length: 9 }, (_, i) => `const mid_${i + 11} = ${i + 11};`),
    repeatedLongLine,
    "const tail_21 = 21;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:saved-hl-batch:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:saved-hl-batch:item-1", liveBubble);
  textElements.set("stream-working:saved-hl-batch:item-1", liveText);

  const measureSecondOccurrence = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("SAVED_HL_BATCH_LINE_20");
      while (idx >= 0) {
        hits += 1;
        if (hits === 2) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "SAVED_HL_BATCH_LINE_20".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("SAVED_HL_BATCH_LINE_20", idx + 1);
      }
    }
    return Number.NaN;
  };

  liveCodeViewport.scrollLeft = 240;
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureSecondOccurrence(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureSecondOccurrence(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  const part1Key = "agent-run:saved-hl-batch:part:0";
  const part2Key = "agent-run:saved-hl-batch:part:1";
  const projectedRows = [
    {
      kind: "agent-run-frame" as const,
      key: part1Key,
      messageKey: "msg:id:saved-hl-part1",
      entryKeys: ["msg:id:saved-hl-part1"],
      group: {
        messages: [{ key: "msg:id:saved-hl-part1", message: { role: "assistant", content: md } }],
      },
    },
    {
      kind: "agent-run-frame" as const,
      key: part2Key,
      messageKey: "msg:id:saved-hl-part2",
      entryKeys: ["msg:id:saved-hl-part2"],
      group: {
        messages: [
          {
            key: "msg:id:saved-hl-part2",
            message: { role: "assistant", content: "Other fragment with SAVED_HL_BATCH_LINE_20." },
          },
        ],
      },
    },
  ];
  position.remap(
    new Map([
      ["msg:id:saved-hl-part1", part1Key],
      ["msg:id:saved-hl-part2", part2Key],
    ]),
    [part1Key, part2Key],
    projectedRows as never,
  );

  liveBubble.remove();
  elements.delete("stream-working:saved-hl-batch:item-1");
  textElements.delete("stream-working:saved-hl-batch:item-1");
  activity.style.height = "20px";

  // Pass 1: mount part1 with a single plaintext tail Text node, while part2 is NOT mounted yet!
  const part1Row = rows[3]!;
  part1Row.style.height = "auto";
  part1Row.textContent = "";
  part1Row.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, part1Row);
  rowIndexes.set(part1Key, 3);
  const savedBubble1 = part1Row.appendChild(document.createElement("div"));
  savedBubble1.dataset.messageId = "msg:id:saved-hl-part1";
  const savedText1 = savedBubble1.appendChild(document.createElement("div"));
  savedText1.className = "chat-text";
  savedText1.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const savedCodeEl1 = savedText1.querySelector("code")!;
  const rawSavedCode = savedCodeEl1.textContent ?? "";
  const savedTailNode = document.createTextNode(rawSavedCode);
  savedCodeEl1.replaceChildren(savedTailNode);
  elements.set("msg:id:saved-hl-part1", savedBubble1);
  textElements.set("msg:id:saved-hl-part1", savedText1);

  // Reconcile pass 1 populates codeSignatureCache for savedText1, then waits for part2 to mount.
  position.reconcile();

  // Between passes, deferred highlighting inserts a <span> before savedTailNode and trims savedTailNode in place!
  const splitIdx = rawSavedCode.indexOf("const mid_13");
  expect(splitIdx).toBeGreaterThan(0);
  const hlSpan = document.createElement("span");
  hlSpan.className = "hljs-chunk";
  hlSpan.textContent = rawSavedCode.slice(0, splitIdx);
  savedCodeEl1.insertBefore(hlSpan, savedTailNode);
  savedTailNode.deleteData(0, splitIdx);

  // Pass 2: mount part2 (no matching fence) so the batch completes and re-evaluates savedText1.
  const part2Row = rows[5]!;
  part2Row.style.height = "auto";
  part2Row.textContent = "";
  part2Row.dataset.virtualRowKey = part2Key;
  position["host"].virtualizer.elementsCache.set(part2Key, part2Row);
  rowIndexes.set(part2Key, 5);
  const savedBubble2 = part2Row.appendChild(document.createElement("div"));
  savedBubble2.dataset.messageId = "msg:id:saved-hl-part2";
  const savedText2 = savedBubble2.appendChild(document.createElement("div"));
  savedText2.className = "chat-text";
  savedText2.innerHTML = "<p>Other fragment with SAVED_HL_BATCH_LINE_20.</p>";
  elements.set("msg:id:saved-hl-part2", savedBubble2);
  textElements.set("msg:id:saved-hl-part2", savedText2);

  position.reconcile();
  const savedWrapper1 = savedText1.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport1 = savedWrapper1.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper1.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport1.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureSecondOccurrence(savedWrapper1)).toBeCloseTo(beforeTop, 0);
});

it("anchors a reclosed Markdown disclosure inside a blockquote to its summary element rather than the blockquote", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:blockquote-reclose-summary";
  position["host"].virtualizer.elementsCache.set("agent-run:blockquote-reclose-summary", runRow);
  rowIndexes.set("agent-run:blockquote-reclose-summary", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:blockquote-reclose-summary:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML =
    '<blockquote><p style="margin:0 0 80px;line-height:24px">Earlier quote text</p><details><summary style="line-height:24px">Quote summary</summary><p>Hidden detail</p></details></blockquote>';
  const liveSummary = liveText.querySelector<HTMLElement>("summary")!;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:blockquote-reclose-summary:item-1", liveBubble);
  textElements.set("stream-working:blockquote-reclose-summary:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSummary.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveSummary.getBoundingClientRect().top;

  liveBubble.remove();
  elements.delete("stream-working:blockquote-reclose-summary:item-1");
  textElements.delete("stream-working:blockquote-reclose-summary:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:blockquote-reclose-summary-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  // Saved copy mounts with <details open> inside the same blockquote.
  savedText.innerHTML =
    '<blockquote><p style="margin:0 0 80px;line-height:24px">Earlier quote text</p><details open><summary style="line-height:24px">Quote summary</summary><p>Hidden detail</p></details></blockquote>';
  const savedDetails = savedText.querySelector<HTMLDetailsElement>("details")!;
  const savedSummary = savedText.querySelector<HTMLElement>("summary")!;
  elements.set("msg:id:blockquote-reclose-summary-saved", savedBubble);
  textElements.set("msg:id:blockquote-reclose-summary-saved", savedText);

  position.reconcile();
  expect(savedDetails.open).toBe(false);
  expect(savedSummary.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("keeps the anchor on an earlier stream-seg preamble when combined with an identical later paragraph and trailing text", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:earlier-stream-seg-repeat";
  position["host"].virtualizer.elementsCache.set("agent-run:earlier-stream-seg-repeat", runRow);
  rowIndexes.set("agent-run:earlier-stream-seg-repeat", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const sharedPara = "Identical preamble and follow-up paragraph.";
  const liveSegBubble = runRow.appendChild(document.createElement("div"));
  liveSegBubble.dataset.messageId = "stream-seg:earlier-stream-seg-repeat:0";
  const liveSegText = liveSegBubble.appendChild(document.createElement("div"));
  liveSegText.className = "chat-text";
  const liveSegP = liveSegText.appendChild(document.createElement("p"));
  liveSegP.style.cssText = "margin:0 0 80px;line-height:24px";
  liveSegP.textContent = sharedPara;

  const liveWorkingBubble = runRow.appendChild(document.createElement("div"));
  liveWorkingBubble.dataset.messageId = "stream-working:earlier-stream-seg-repeat:item-2";
  const liveWorkingText = liveWorkingBubble.appendChild(document.createElement("div"));
  liveWorkingText.className = "chat-text";
  const liveWorkingP = liveWorkingText.appendChild(document.createElement("p"));
  liveWorkingP.style.cssText = "margin:0;line-height:24px";
  liveWorkingP.textContent = sharedPara;

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-seg:earlier-stream-seg-repeat:0", liveSegBubble);
  textElements.set("stream-seg:earlier-stream-seg-repeat:0", liveSegText);
  elements.set("stream-working:earlier-stream-seg-repeat:item-2", liveWorkingBubble);
  textElements.set("stream-working:earlier-stream-seg-repeat:item-2", liveWorkingText);

  // Reader is viewing the EARLIER stream-seg:0 preamble!
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveSegP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveSegP.getBoundingClientRect().top;

  position.remap(
    new Map([["msg:id:earlier-stream-seg-repeat-saved", "agent-run:earlier-stream-seg-repeat"]]),
    ["agent-run:earlier-stream-seg-repeat"],
  );

  liveSegBubble.remove();
  liveWorkingBubble.remove();
  elements.delete("stream-seg:earlier-stream-seg-repeat:0");
  textElements.delete("stream-seg:earlier-stream-seg-repeat:0");
  elements.delete("stream-working:earlier-stream-seg-repeat:item-2");
  textElements.delete("stream-working:earlier-stream-seg-repeat:item-2");
  activity.style.height = "20px";

  // Finalization combines both copies AND appends trailing text after both.
  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:earlier-stream-seg-repeat-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedP1 = savedText.appendChild(document.createElement("p"));
  savedP1.style.cssText = "margin:0 0 80px;line-height:24px";
  savedP1.textContent = sharedPara;
  const savedP2 = savedText.appendChild(document.createElement("p"));
  savedP2.style.cssText = "margin:0 0 40px;line-height:24px";
  savedP2.textContent = sharedPara;
  const savedOutro = savedText.appendChild(document.createElement("p"));
  savedOutro.style.cssText = "margin:0;line-height:24px";
  savedOutro.textContent = "Trailing finalization summary.";
  elements.set("msg:id:earlier-stream-seg-repeat-saved", savedBubble);
  textElements.set("msg:id:earlier-stream-seg-repeat-saved", savedText);

  position.reconcile();
  // Must stay on savedP1 (1st copy, the stream-seg:0 preamble), NOT jump to savedP2!
  expect(savedP1.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("walks a saved fence's text nodes at most once per synchronous pass without quadratic prefix rescanning", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:single-pass-code-offsets";
  position["host"].virtualizer.elementsCache.set("agent-run:single-pass-code-offsets", runRow);
  rowIndexes.set("agent-run:single-pass-code-offsets", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLine = 'console.log("REPEATED_LOG_LINE");';
  const lines = ["```ts", ...Array.from({ length: 1000 }, () => repeatedLine), "```"];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:single-pass-code-offsets:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:single-pass-code-offsets:item-1", liveBubble);
  textElements.set("stream-working:single-pass-code-offsets:item-1", liveText);

  const measureLine500 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("REPEATED_LOG_LINE");
      while (idx >= 0) {
        hits += 1;
        if (hits === 500) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "REPEATED_LOG_LINE".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("REPEATED_LOG_LINE", idx + 1);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine500(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine500(liveWrapper);

  position.remap(
    new Map([["msg:id:single-pass-code-offsets-saved", "agent-run:single-pass-code-offsets"]]),
    ["agent-run:single-pass-code-offsets"],
  );

  liveBubble.remove();
  elements.delete("stream-working:single-pass-code-offsets:item-1");
  textElements.delete("stream-working:single-pass-code-offsets:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:single-pass-code-offsets-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const savedCodeEl = savedCodeViewport.querySelector("code")!;
  // Mount as a single plaintext Text node (exact state before deferred highlighting runs).
  const savedPlaintextNode = document.createTextNode(savedCodeEl.textContent ?? "");
  savedCodeEl.replaceChildren(savedPlaintextNode);
  elements.set("msg:id:single-pass-code-offsets-saved", savedBubble);
  textElements.set("msg:id:single-pass-code-offsets-saved", savedText);

  let viewportWalkerCalls = 0;
  let plaintextNodeValueReads = 0;
  const nodeValueDesc = Object.getOwnPropertyDescriptor(Node.prototype, "nodeValue")!;
  Object.defineProperty(savedPlaintextNode, "nodeValue", {
    configurable: true,
    get() {
      plaintextNodeValueReads += 1;
      return nodeValueDesc.get!.call(this);
    },
  });
  const origCreateTreeWalker = document.createTreeWalker.bind(document);
  const spy = vi.spyOn(document, "createTreeWalker").mockImplementation((root, ...rest) => {
    if (root === savedCodeViewport) {
      viewportWalkerCalls += 1;
    }
    return origCreateTreeWalker(root, ...rest);
  });
  try {
    position.reconcile();
  } finally {
    spy.mockRestore();
    Reflect.deleteProperty(savedPlaintextNode, "nodeValue");
  }

  // 1 walk for signature + 1 walk for per-pass node offsets; nodeValue is NEVER reread per candidate!
  expect(viewportWalkerCalls).toBeLessThanOrEqual(2);
  expect(plaintextNodeValueReads).toBeLessThanOrEqual(4);
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(measureLine500(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("keeps the anchor on the original live paragraph when finalization appends a duplicate copy and sign-off", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:appended-duplicate-signoff";
  position["host"].virtualizer.elementsCache.set("agent-run:appended-duplicate-signoff", runRow);
  rowIndexes.set("agent-run:appended-duplicate-signoff", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:appended-duplicate-signoff:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = "Review complete.";
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:appended-duplicate-signoff:item-1", liveBubble);
  textElements.set("stream-working:appended-duplicate-signoff:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  position.remap(
    new Map([["msg:id:appended-duplicate-signoff-saved", "agent-run:appended-duplicate-signoff"]]),
    ["agent-run:appended-duplicate-signoff"],
  );

  liveBubble.remove();
  elements.delete("stream-working:appended-duplicate-signoff:item-1");
  textElements.delete("stream-working:appended-duplicate-signoff:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:appended-duplicate-signoff-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  const savedOriginal = savedText.appendChild(document.createElement("p"));
  savedOriginal.style.cssText = "margin:0 0 80px;line-height:24px";
  savedOriginal.textContent = "Review complete.";
  const savedDetails = savedText.appendChild(document.createElement("p"));
  savedDetails.style.cssText = "margin:0 0 40px;line-height:24px";
  savedDetails.textContent = "Additional verification details appended on finalization.";
  const savedDuplicate = savedText.appendChild(document.createElement("p"));
  savedDuplicate.style.cssText = "margin:0 0 40px;line-height:24px";
  savedDuplicate.textContent = "Review complete.";
  const savedSignoff = savedText.appendChild(document.createElement("p"));
  savedSignoff.style.cssText = "margin:0;line-height:24px";
  savedSignoff.textContent = "All checks passed.";
  elements.set("msg:id:appended-duplicate-signoff-saved", savedBubble);
  textElements.set("msg:id:appended-duplicate-signoff-saved", savedText);

  position.reconcile();
  expect(savedOriginal.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("preserves Raw mode when a fenced JSON reply is saved", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper--json:not(.is-json-raw) .code-block-viewport { display: none; }
    .chat-text .code-block-wrapper--json.is-json-raw .code-block-json-tree { display: none; }
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; font-family: monospace; font-size: 13px; line-height: 20px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:fenced-json-raw-mode";
  position["host"].virtualizer.elementsCache.set("agent-run:fenced-json-raw-mode", runRow);
  rowIndexes.set("agent-run:fenced-json-raw-mode", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const md = [
    "```json",
    "{",
    '  "status": "ok",',
    '  "targetKey": "RAW_JSON_SOURCE_LINE_TARGET",',
    '  "count": 42',
    "}",
    "```",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:fenced-json-raw-mode:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper--json")!;
  // User switches the live JSON fence to Raw mode.
  liveWrapper.classList.add("is-json-raw");
  for (const btn of liveWrapper.querySelectorAll<HTMLElement>(".code-block-json-mode")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.jsonMode === "raw"));
  }
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:fenced-json-raw-mode:item-1", liveBubble);
  textElements.set("stream-working:fenced-json-raw-mode:item-1", liveText);

  const measureRawTarget = (container: Element): number => {
    const vp = container.querySelector(".code-block-viewport")!;
    const walker = document.createTreeWalker(vp, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("RAW_JSON_SOURCE_LINE_TARGET");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "RAW_JSON_SOURCE_LINE_TARGET".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureRawTarget(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureRawTarget(liveWrapper);

  position.remap(
    new Map([["msg:id:fenced-json-raw-mode-saved", "agent-run:fenced-json-raw-mode"]]),
    ["agent-run:fenced-json-raw-mode"],
  );

  liveBubble.remove();
  elements.delete("stream-working:fenced-json-raw-mode:item-1");
  textElements.delete("stream-working:fenced-json-raw-mode:item-1");
  activity.style.height = "20px";

  // Saved fence mounts defaulting to Tree mode (without .is-json-raw).
  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:fenced-json-raw-mode-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper--json")!;
  expect(savedWrapper.classList.contains("is-json-raw")).toBe(false);
  elements.set("msg:id:fenced-json-raw-mode-saved", savedBubble);
  textElements.set("msg:id:fenced-json-raw-mode-saved", savedText);

  position.reconcile();
  expect(savedWrapper.classList.contains("is-json-raw")).toBe(true);
  expect(measureRawTarget(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("bounds layout work when deferred highlighting replaces the live anchor node in a 1000-line repeated fence", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "360px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:bounded-hl-recovery-1000";
  position["host"].virtualizer.elementsCache.set("agent-run:bounded-hl-recovery-1000", runRow);
  rowIndexes.set("agent-run:bounded-hl-recovery-1000", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const repeatedLine = 'console.log("BOUNDED_RECOVERY");';
  const lines = ["```ts", ...Array.from({ length: 1000 }, () => repeatedLine), "```"];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:bounded-hl-recovery-1000:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeEl = liveWrapper.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:bounded-hl-recovery-1000:item-1", liveBubble);
  textElements.set("stream-working:bounded-hl-recovery-1000:item-1", liveText);

  const measureLine500 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("BOUNDED_RECOVERY");
      while (idx >= 0) {
        hits += 1;
        if (hits === 500) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + "BOUNDED_RECOVERY".length);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("BOUNDED_RECOVERY", idx + 1);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine500(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine500(liveWrapper);

  // Deferred highlighting completes and replaces the single plaintext tail with 1,000 highlighted spans.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  let measurements: number;
  const spyClientRects = vi.spyOn(Range.prototype, "getClientRects");
  const spyBounding = vi.spyOn(Range.prototype, "getBoundingClientRect");
  try {
    position.remap(
      new Map([["msg:id:bounded-hl-recovery-1000-saved", "agent-run:bounded-hl-recovery-1000"]]),
      ["agent-run:bounded-hl-recovery-1000"],
    );
  } finally {
    measurements = spyClientRects.mock.calls.length + spyBounding.mock.calls.length;
    spyClientRects.mockRestore();
    spyBounding.mockRestore();
  }

  // Must NOT call getClientRects/getBoundingClientRect 1,000 times across all repeated lines!
  expect(measurements).toBeLessThanOrEqual(30);

  liveBubble.remove();
  elements.delete("stream-working:bounded-hl-recovery-1000:item-1");
  textElements.delete("stream-working:bounded-hl-recovery-1000:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:bounded-hl-recovery-1000-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:bounded-hl-recovery-1000-saved", savedBubble);
  textElements.set("msg:id:bounded-hl-recovery-1000-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(measureLine500(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("bounds layout reads on a single unwrapped line with hundreds of highlighted tokens when caret recovery misses", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:single-line-500-tokens-caret-miss";
  position["host"].virtualizer.elementsCache.set(
    "agent-run:single-line-500-tokens-caret-miss",
    runRow,
  );
  rowIndexes.set("agent-run:single-line-500-tokens-caret-miss", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const tokens = Array.from({ length: 500 }, (_, i) => `tok_${String(i).padStart(3, "0")}`);
  const longSingleLine = `const arr = [${tokens.join(", ")}];`;
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    longSingleLine,
    "const tail_11 = 11;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:single-line-500-tokens-caret-miss:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));

  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:single-line-500-tokens-caret-miss:item-1", liveBubble);
  textElements.set("stream-working:single-line-500-tokens-caret-miss:item-1", liveText);

  const measureToken300 = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("tok_300");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "tok_300".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  // Scroll horizontally to tok_300 on line 10.
  const tokRange = document.createRange();
  const tokIdx = rawCode.indexOf("tok_300");
  tokRange.setStart(liveCodeEl.firstChild!, tokIdx);
  tokRange.setEnd(liveCodeEl.firstChild!, tokIdx + "tok_300".length);
  liveCodeViewport.scrollLeft = Math.max(
    0,
    Math.round(
      tokRange.getBoundingClientRect().left - liveCodeViewport.getBoundingClientRect().left - 40,
    ),
  );
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureToken300(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureToken300(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  // Deferred highlighting replaces the single plaintext node with 500 separate <span> token nodes on line 10!
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    if (line.includes("tok_300")) {
      const parts = line.split(", ");
      for (const [pIdx, part] of parts.entries()) {
        if (pIdx > 0) {
          liveCodeEl.appendChild(document.createTextNode(", "));
        }
        const span = document.createElement("span");
        span.className = "hljs-variable";
        span.textContent = part;
        liveCodeEl.appendChild(span);
      }
    } else {
      const span = document.createElement("span");
      span.className = "hljs-keyword";
      span.textContent = line;
      liveCodeEl.appendChild(span);
    }
  }

  let measurements: number;
  const spyCaret = vi.spyOn(document, "caretRangeFromPoint").mockReturnValue(null);
  const spyClientRects = vi.spyOn(Range.prototype, "getClientRects");
  const spyBounding = vi.spyOn(Range.prototype, "getBoundingClientRect");
  try {
    position.remap(
      new Map([
        [
          "msg:id:single-line-500-tokens-caret-miss-saved",
          "agent-run:single-line-500-tokens-caret-miss",
        ],
      ]),
      ["agent-run:single-line-500-tokens-caret-miss"],
    );
  } finally {
    spyCaret.mockRestore();
    measurements = spyClientRects.mock.calls.length + spyBounding.mock.calls.length;
    spyClientRects.mockRestore();
    spyBounding.mockRestore();
  }

  // Strictly O(log N) layout reads even when caretRangeFromPoint returns null on a 500-token single line!
  expect(measurements).toBeLessThanOrEqual(30);

  liveBubble.remove();
  elements.delete("stream-working:single-line-500-tokens-caret-miss:item-1");
  textElements.delete("stream-working:single-line-500-tokens-caret-miss:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:single-line-500-tokens-caret-miss-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:single-line-500-tokens-caret-miss-saved", savedBubble);
  textElements.set("msg:id:single-line-500-tokens-caret-miss-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureToken300(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("retains the selected second copy of two identical long TypeScript fences when reasoning collapses on save", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:two-identical-ts-fences";
  position["host"].virtualizer.elementsCache.set("agent-run:two-identical-ts-fences", runRow);
  rowIndexes.set("agent-run:two-identical-ts-fences", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const fence = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const item_${i + 1} = ${i + 1};`),
    'export const selectedLine10 = "IDENTICAL_FENCE_COPY_TWO_LINE_10";',
    "const item_11 = 11;",
    "```",
  ].join("\n");
  const md = `${fence}\n\nMiddle separator paragraph.\n\n${fence}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:two-identical-ts-fences:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrappers = liveText.querySelectorAll<HTMLElement>(".code-block-wrapper");
  expect(liveWrappers.length).toBe(2);
  // Expand ONLY the second identical fence; keep the first collapsed.
  const liveSecondWrapper = liveWrappers[1]!;
  liveSecondWrapper.classList.add("is-expanded");
  liveSecondWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:two-identical-ts-fences:item-1", liveBubble);
  textElements.set("stream-working:two-identical-ts-fences:item-1", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("IDENTICAL_FENCE_COPY_TWO_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "IDENTICAL_FENCE_COPY_TWO_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveSecondWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveSecondWrapper);

  position.remap(
    new Map([["msg:id:two-identical-ts-fences-saved", "agent-run:two-identical-ts-fences"]]),
    ["agent-run:two-identical-ts-fences"],
  );

  liveBubble.remove();
  elements.delete("stream-working:two-identical-ts-fences:item-1");
  textElements.delete("stream-working:two-identical-ts-fences:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:two-identical-ts-fences-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:two-identical-ts-fences-saved", savedBubble);
  textElements.set("msg:id:two-identical-ts-fences-saved", savedText);

  position.reconcile();
  const savedWrappers = savedText.querySelectorAll<HTMLElement>(".code-block-wrapper");
  expect(savedWrappers.length).toBe(2);
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(false);
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrappers[1]!)).toBeCloseTo(beforeTop, 0);
});

it("keeps the expanded first identical fence when finalization appends a line to the first fence only", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:first-fence-extended";
  position["host"].virtualizer.elementsCache.set("agent-run:first-fence-extended", runRow);
  rowIndexes.set("agent-run:first-fence-extended", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const baseFenceLines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const ext_${i + 1} = ${i + 1};`),
    'export const selectedLine10 = "EXTENDED_FIRST_FENCE_LINE_10";',
    "const ext_11 = 11;",
  ];
  const liveFence = [...baseFenceLines, "```"].join("\n");
  const extendedFirstFence = [...baseFenceLines, "const ext_12_appended = 12;", "```"].join("\n");
  const liveMd = `${liveFence}\n\nMiddle paragraph.\n\n${liveFence}`;
  const savedMd = `${extendedFirstFence}\n\nMiddle paragraph.\n\n${liveFence}`;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:first-fence-extended:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(liveMd, { codeBlockInteraction: "interactive" });
  const liveWrappers = liveText.querySelectorAll<HTMLElement>(".code-block-wrapper");
  expect(liveWrappers.length).toBe(2);
  // Expand ONLY the first identical fence.
  const liveFirstWrapper = liveWrappers[0]!;
  liveFirstWrapper.classList.add("is-expanded");
  liveFirstWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:first-fence-extended:item-1", liveBubble);
  textElements.set("stream-working:first-fence-extended:item-1", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("EXTENDED_FIRST_FENCE_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "EXTENDED_FIRST_FENCE_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveFirstWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveFirstWrapper);

  position.remap(
    new Map([["msg:id:first-fence-extended-saved", "agent-run:first-fence-extended"]]),
    ["agent-run:first-fence-extended"],
  );

  liveBubble.remove();
  elements.delete("stream-working:first-fence-extended:item-1");
  textElements.delete("stream-working:first-fence-extended:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:first-fence-extended-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(savedMd, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:first-fence-extended-saved", savedBubble);
  textElements.set("msg:id:first-fence-extended-saved", savedText);

  position.reconcile();
  const savedWrappers = savedText.querySelectorAll<HTMLElement>(".code-block-wrapper");
  expect(savedWrappers.length).toBe(2);
  // First fence must expand via extension pass; unchanged second fence must NOT steal ordinal 0!
  expect(savedWrappers[0]!.classList.contains("is-expanded")).toBe(true);
  expect(savedWrappers[1]!.classList.contains("is-expanded")).toBe(false);
  expect(measureLine10(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});

it("keeps structural fence ordinal across split-turn fragments when an earlier identical fence is unmounted", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:split-identical-fences";
  position["host"].virtualizer.elementsCache.set("agent-run:split-identical-fences", liveRow);
  rowIndexes.set("agent-run:split-identical-fences", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const fence = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const split_${i + 1} = ${i + 1};`),
    'export const splitLine10 = "SPLIT_IDENTICAL_FENCE_COPY_TWO";',
    "const split_11 = 11;",
    "```",
  ].join("\n");
  const liveMd = `${fence}\n\n${fence}`;

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:split-identical-fences:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(liveMd, { codeBlockInteraction: "interactive" });
  const liveWrappers = liveText.querySelectorAll<HTMLElement>(".code-block-wrapper");
  expect(liveWrappers.length).toBe(2);
  // Expand ONLY the second identical fence (structural ordinal 1).
  const liveSecondWrapper = liveWrappers[1]!;
  liveSecondWrapper.classList.add("is-expanded");
  liveSecondWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:split-identical-fences:item-1", liveBubble);
  textElements.set("stream-working:split-identical-fences:item-1", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("SPLIT_IDENTICAL_FENCE_COPY_TWO");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "SPLIT_IDENTICAL_FENCE_COPY_TWO".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveSecondWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveSecondWrapper);

  const part0Key = "agent-run:split-identical-fences:part:0";
  const part1Key = "agent-run:split-identical-fences:part:1";
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              { key: "msg:id:split-fence-0", message: { role: "assistant", content: fence } },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              { key: "msg:id:split-fence-1", message: { role: "assistant", content: fence } },
            ],
          },
        ],
      },
    },
  ];
  position.remap(
    new Map([
      ["msg:id:split-fence-0", part0Key],
      ["msg:id:split-fence-1", part1Key],
    ]),
    [part0Key, part1Key],
    projectedRows as never,
  );

  liveBubble.remove();
  elements.delete("stream-working:split-identical-fences:item-1");
  textElements.delete("stream-working:split-identical-fences:item-1");
  activity.style.height = "20px";

  // Mount part0 (ordinal 0) and part1 (ordinal 1) and verify structural ordinal picks part1 only.
  const part0Row = rows[3]!;
  part0Row.style.height = "auto";
  part0Row.textContent = "";
  part0Row.dataset.virtualRowKey = part0Key;
  position["host"].virtualizer.elementsCache.set(part0Key, part0Row);
  rowIndexes.set(part0Key, 3);
  const savedBubble0 = part0Row.appendChild(document.createElement("div"));
  savedBubble0.dataset.messageId = "msg:id:split-fence-0";
  const savedText0 = savedBubble0.appendChild(document.createElement("div"));
  savedText0.className = "chat-text";
  savedText0.innerHTML = toSanitizedMarkdownHtml(fence, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:split-fence-0", savedBubble0);
  textElements.set("msg:id:split-fence-0", savedText0);

  const part1Row = rows[5]!;
  part1Row.style.height = "auto";
  part1Row.textContent = "";
  part1Row.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, part1Row);
  rowIndexes.set(part1Key, 5);
  const savedBubble1 = part1Row.appendChild(document.createElement("div"));
  savedBubble1.dataset.messageId = "msg:id:split-fence-1";
  const savedText1 = savedBubble1.appendChild(document.createElement("div"));
  savedText1.className = "chat-text";
  savedText1.innerHTML = toSanitizedMarkdownHtml(fence, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:split-fence-1", savedBubble1);
  textElements.set("msg:id:split-fence-1", savedText1);

  position.reconcile();
  const savedWrapper0 = savedText0.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedWrapper1 = savedText1.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper0.classList.contains("is-expanded")).toBe(false);
  expect(savedWrapper1.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper1)).toBeCloseTo(beforeTop, 0);
});

it("limits layout recovery to the single containing node among five 600-character highlighted strings on one unwrapped line", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:five-long-strings-caret-miss";
  position["host"].virtualizer.elementsCache.set("agent-run:five-long-strings-caret-miss", runRow);
  rowIndexes.set("agent-run:five-long-strings-caret-miss", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const longStrings = [
    `"${"a".repeat(600)}"`,
    `"${"b".repeat(600)}"`,
    `"${"c".repeat(600)}"`,
    `"${"d".repeat(600)}"`,
    `"${"e".repeat(300)}_FIFTH_STRING_TARGET_${"e".repeat(280)}"`,
  ];
  const longLine = `const s = [${longStrings.join("+")}];`;
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    longLine,
    "const tail_11 = 11;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:five-long-strings-caret-miss:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const liveCodeViewport = liveWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  const liveCodeEl = liveCodeViewport.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:five-long-strings-caret-miss:item-1", liveBubble);
  textElements.set("stream-working:five-long-strings-caret-miss:item-1", liveText);

  const measureTarget = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("_FIFTH_STRING_TARGET_");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "_FIFTH_STRING_TARGET_".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const targetRange = document.createRange();
  const targetIdx = rawCode.indexOf("_FIFTH_STRING_TARGET_");
  targetRange.setStart(liveCodeEl.firstChild!, targetIdx);
  targetRange.setEnd(liveCodeEl.firstChild!, targetIdx + "_FIFTH_STRING_TARGET_".length);
  liveCodeViewport.scrollLeft = Math.max(
    0,
    Math.round(
      targetRange.getBoundingClientRect().left - liveCodeViewport.getBoundingClientRect().left - 40,
    ),
  );
  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureTarget(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureTarget(liveWrapper);
  const beforeScrollLeft = liveCodeViewport.scrollLeft;

  // Deferred highlighting replaces the plaintext node with five separate 600-char <span> strings on line 10.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    if (line.includes("_FIFTH_STRING_TARGET_")) {
      const parts = line.split("+");
      for (const [pIdx, part] of parts.entries()) {
        if (pIdx > 0) {
          liveCodeEl.appendChild(document.createTextNode("+"));
        }
        const span = document.createElement("span");
        span.className = "hljs-string";
        span.textContent = part;
        liveCodeEl.appendChild(span);
      }
    } else {
      const span = document.createElement("span");
      span.className = "hljs-keyword";
      span.textContent = line;
      liveCodeEl.appendChild(span);
    }
  }

  let measurements: number;
  const spyCaret = vi.spyOn(document, "caretRangeFromPoint").mockReturnValue(null);
  const spyClientRects = vi.spyOn(Range.prototype, "getClientRects");
  const spyBounding = vi.spyOn(Range.prototype, "getBoundingClientRect");
  try {
    position.remap(
      new Map([
        ["msg:id:five-long-strings-caret-miss-saved", "agent-run:five-long-strings-caret-miss"],
      ]),
      ["agent-run:five-long-strings-caret-miss"],
    );
  } finally {
    spyCaret.mockRestore();
    measurements = spyClientRects.mock.calls.length + spyBounding.mock.calls.length;
    spyClientRects.mockRestore();
    spyBounding.mockRestore();
  }

  // Must binary-search ONLY the 5th 600-char node, NOT the four preceding 600-char strings!
  expect(measurements).toBeLessThanOrEqual(30);

  liveBubble.remove();
  elements.delete("stream-working:five-long-strings-caret-miss:item-1");
  textElements.delete("stream-working:five-long-strings-caret-miss:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:five-long-strings-caret-miss-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:five-long-strings-caret-miss-saved", savedBubble);
  textElements.set("msg:id:five-long-strings-caret-miss-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  const savedCodeViewport = savedWrapper.querySelector<HTMLElement>(".code-block-viewport")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedCodeViewport.scrollLeft).toBeCloseTo(beforeScrollLeft, 0);
  expect(measureTarget(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("counts indented Markdown code blocks consistently across split-turn fragments before and after finalization", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:indented-code-split";
  position["host"].virtualizer.elementsCache.set("agent-run:indented-code-split", liveRow);
  rowIndexes.set("agent-run:indented-code-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const indentedBlockMd =
    "Earlier indented block:\n\n    const indented = 1;\n    const indented2 = 2;\n";
  const tsFenceMd = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const ind_${i + 1} = ${i + 1};`),
    'export const targetLine10 = "INDENTED_SPLIT_LINE_10";',
    "const ind_11 = 11;",
    "```",
  ].join("\n");

  const earlierLiveBubble = liveRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:indented-code-split:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  earlierLiveText.innerHTML = toSanitizedMarkdownHtml(indentedBlockMd, {
    codeBlockInteraction: "interactive",
  });

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:indented-code-split:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-seg:indented-code-split:0", earlierLiveBubble);
  textElements.set("stream-seg:indented-code-split:0", earlierLiveText);
  elements.set("stream-working:indented-code-split:item-2", liveBubble);
  textElements.set("stream-working:indented-code-split:item-2", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("INDENTED_SPLIT_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "INDENTED_SPLIT_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  const part0Key = "agent-run:indented-code-split:part:0";
  const part1Key = "agent-run:indented-code-split:part:1";
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:indented-part-0",
                message: { role: "assistant", content: indentedBlockMd },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:indented-part-1",
                message: { role: "assistant", content: tsFenceMd },
              },
            ],
          },
        ],
      },
    },
  ];
  position.remap(
    new Map([
      ["msg:id:indented-part-0", part0Key],
      ["msg:id:indented-part-1", part1Key],
    ]),
    [part0Key, part1Key],
    projectedRows as never,
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:indented-code-split:0");
  textElements.delete("stream-seg:indented-code-split:0");
  elements.delete("stream-working:indented-code-split:item-2");
  textElements.delete("stream-working:indented-code-split:item-2");
  activity.style.height = "20px";

  // Mount only part1 (part0 with indented code block is unmounted).
  const part1Row = rows[5]!;
  part1Row.style.height = "auto";
  part1Row.textContent = "";
  part1Row.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, part1Row);
  rowIndexes.set(part1Key, 5);
  const savedBubble1 = part1Row.appendChild(document.createElement("div"));
  savedBubble1.dataset.messageId = "msg:id:indented-part-1";
  const savedText1 = savedBubble1.appendChild(document.createElement("div"));
  savedText1.className = "chat-text";
  savedText1.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:indented-part-1", savedBubble1);
  textElements.set("msg:id:indented-part-1", savedText1);

  position.reconcile();
  const savedWrapper1 = savedText1.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper1.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper1)).toBeCloseTo(beforeTop, 0);
});

it("does not count literal fences inside an over-limit plain-text fallback message in split-turn ordinal offsets", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:overlimit-plain-split";
  position["host"].virtualizer.elementsCache.set("agent-run:overlimit-plain-split", liveRow);
  rowIndexes.set("agent-run:overlimit-plain-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const overLimitMd = `\`\`\`ts\nconst literal = 1;\n\`\`\`\n${"x".repeat(41_000)}`;
  const tsFenceMd = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const ov_${i + 1} = ${i + 1};`),
    'export const targetLine10 = "OVERLIMIT_SPLIT_LINE_10";',
    "const ov_11 = 11;",
    "```",
  ].join("\n");

  const earlierLiveBubble = liveRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:overlimit-plain-split:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  // Over-limit message renders as plain-text fallback (0 .code-block-viewport elements).
  earlierLiveText.innerHTML = toSanitizedMarkdownHtml(overLimitMd, {
    codeBlockInteraction: "interactive",
  });
  expect(earlierLiveText.querySelectorAll(".code-block-viewport").length).toBe(0);

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:overlimit-plain-split:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-seg:overlimit-plain-split:0", earlierLiveBubble);
  textElements.set("stream-seg:overlimit-plain-split:0", earlierLiveText);
  elements.set("stream-working:overlimit-plain-split:item-2", liveBubble);
  textElements.set("stream-working:overlimit-plain-split:item-2", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("OVERLIMIT_SPLIT_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "OVERLIMIT_SPLIT_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  const part0Key = "agent-run:overlimit-plain-split:part:0";
  const part1Key = "agent-run:overlimit-plain-split:part:1";
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:overlimit-part-0",
                message: { role: "assistant", content: overLimitMd },
              },
            ],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:overlimit-part-1",
                message: { role: "assistant", content: tsFenceMd },
              },
            ],
          },
        ],
      },
    },
  ];
  position.remap(
    new Map([
      ["msg:id:overlimit-part-0", part0Key],
      ["msg:id:overlimit-part-1", part1Key],
    ]),
    [part0Key, part1Key],
    projectedRows as never,
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:overlimit-plain-split:0");
  textElements.delete("stream-seg:overlimit-plain-split:0");
  elements.delete("stream-working:overlimit-plain-split:item-2");
  textElements.delete("stream-working:overlimit-plain-split:item-2");
  activity.style.height = "20px";

  const part1Row = rows[5]!;
  part1Row.style.height = "auto";
  part1Row.textContent = "";
  part1Row.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, part1Row);
  rowIndexes.set(part1Key, 5);
  const savedBubble1 = part1Row.appendChild(document.createElement("div"));
  savedBubble1.dataset.messageId = "msg:id:overlimit-part-1";
  const savedText1 = savedBubble1.appendChild(document.createElement("div"));
  savedText1.className = "chat-text";
  savedText1.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:overlimit-part-1", savedBubble1);
  textElements.set("msg:id:overlimit-part-1", savedText1);

  position.reconcile();
  const savedWrapper1 = savedText1.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper1.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper1)).toBeCloseTo(beforeTop, 0);
});

it("keeps JSON Tree matches out of a Raw fenced JSON handoff when another saved JSON block shows the same field in Tree mode", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper--json:not(.is-json-raw) .code-block-viewport { display: none; }
    .chat-text .code-block-wrapper--json.is-json-raw .code-block-json-tree { display: none; }
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; font-family: monospace; font-size: 13px; line-height: 20px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:raw-json-vs-tree-block";
  position["host"].virtualizer.elementsCache.set("agent-run:raw-json-vs-tree-block", runRow);
  rowIndexes.set("agent-run:raw-json-vs-tree-block", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const firstJsonMd = [
    "```json",
    "{",
    '  "phase": "first",',
    '  "status": "ready"',
    "}",
    "```",
  ].join("\n");
  const secondJsonMd = [
    "```json",
    "{",
    '  "phase": "second",',
    '  "status": "ready"',
    "}",
    "```",
  ].join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:raw-json-vs-tree-block:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(firstJsonMd, {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper--json")!;
  liveWrapper.classList.add("is-json-raw");
  for (const btn of liveWrapper.querySelectorAll<HTMLElement>(".code-block-json-mode")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.jsonMode === "raw"));
  }
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:raw-json-vs-tree-block:item-1", liveBubble);
  textElements.set("stream-working:raw-json-vs-tree-block:item-1", liveText);

  const measureStatusField = (container: Element): number => {
    const vp = container.querySelector(".code-block-viewport")!;
    const walker = document.createTreeWalker(vp, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("ready");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "ready".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureStatusField(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureStatusField(liveWrapper);

  position.remap(
    new Map([["msg:id:raw-json-vs-tree-block-saved", "agent-run:raw-json-vs-tree-block"]]),
    ["agent-run:raw-json-vs-tree-block"],
  );

  liveBubble.remove();
  elements.delete("stream-working:raw-json-vs-tree-block:item-1");
  textElements.delete("stream-working:raw-json-vs-tree-block:item-1");
  activity.style.height = "20px";

  // Saved reply contains BOTH the first JSON block AND a second newly saved JSON block showing `"status": "ready"` in Tree mode.
  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:raw-json-vs-tree-block-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(`${firstJsonMd}\n\n${secondJsonMd}`, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:raw-json-vs-tree-block-saved", savedBubble);
  textElements.set("msg:id:raw-json-vs-tree-block-saved", savedText);

  position.reconcile();
  const savedWrappers = savedText.querySelectorAll<HTMLElement>(".code-block-wrapper--json");
  expect(savedWrappers.length).toBe(2);
  expect(savedWrappers[0]!.classList.contains("is-json-raw")).toBe(true);
  expect(savedWrappers[1]!.classList.contains("is-json-raw")).toBe(false);
  expect(measureStatusField(savedWrappers[0]!)).toBeCloseTo(beforeTop, 0);
});

it("does not count a bare-JSON preamble with an ordered audio attachment as a code viewport in split-turn ordinal offsets", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:bare-json-audio-split";
  position["host"].virtualizer.elementsCache.set("agent-run:bare-json-audio-split", liveRow);
  rowIndexes.set("agent-run:bare-json-audio-split", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const bareJsonText = '{"note": "audio preamble"}';
  const preambleMessage = {
    role: "assistant",
    content: [
      { type: "text", text: bareJsonText },
      { type: "audio", url: "https://example.com/clip.mp3", mimeType: "audio/mpeg" },
    ],
  };
  const tsFenceMd = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const aud_${i + 1} = ${i + 1};`),
    'export const targetLine10 = "AUDIO_PREAMBLE_SPLIT_LINE_10";',
    "const aud_11 = 11;",
    "```",
  ].join("\n");

  const earlierLiveBubble = liveRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:bare-json-audio-split:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  // Ordered media preamble renders as Markdown (0 .code-block-viewport elements).
  earlierLiveText.innerHTML = `<p>${bareJsonText}</p>`;
  expect(earlierLiveText.querySelectorAll(".code-block-viewport").length).toBe(0);

  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:bare-json-audio-split:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-seg:bare-json-audio-split:0", earlierLiveBubble);
  textElements.set("stream-seg:bare-json-audio-split:0", earlierLiveText);
  elements.set("stream-working:bare-json-audio-split:item-2", liveBubble);
  textElements.set("stream-working:bare-json-audio-split:item-2", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("AUDIO_PREAMBLE_SPLIT_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "AUDIO_PREAMBLE_SPLIT_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  const part0Key = "agent-run:bare-json-audio-split:part:0";
  const part1Key = "agent-run:bare-json-audio-split:part:1";
  const projectedRows = [
    {
      kind: "item" as const,
      key: part0Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [{ key: "msg:id:audio-preamble-part-0", message: preambleMessage }],
          },
        ],
      },
    },
    {
      kind: "item" as const,
      key: part1Key,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [
              {
                key: "msg:id:audio-preamble-part-1",
                message: { role: "assistant", content: tsFenceMd },
              },
            ],
          },
        ],
      },
    },
  ];
  position.remap(
    new Map([
      ["msg:id:audio-preamble-part-0", part0Key],
      ["msg:id:audio-preamble-part-1", part1Key],
    ]),
    [part0Key, part1Key],
    projectedRows as never,
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:bare-json-audio-split:0");
  textElements.delete("stream-seg:bare-json-audio-split:0");
  elements.delete("stream-working:bare-json-audio-split:item-2");
  textElements.delete("stream-working:bare-json-audio-split:item-2");
  activity.style.height = "20px";

  const part1Row = rows[5]!;
  part1Row.style.height = "auto";
  part1Row.textContent = "";
  part1Row.dataset.virtualRowKey = part1Key;
  position["host"].virtualizer.elementsCache.set(part1Key, part1Row);
  rowIndexes.set(part1Key, 5);
  const savedBubble1 = part1Row.appendChild(document.createElement("div"));
  savedBubble1.dataset.messageId = "msg:id:audio-preamble-part-1";
  const savedText1 = savedBubble1.appendChild(document.createElement("div"));
  savedText1.className = "chat-text";
  savedText1.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:audio-preamble-part-1", savedBubble1);
  textElements.set("msg:id:audio-preamble-part-1", savedText1);

  position.reconcile();
  const savedWrapper1 = savedText1.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper1.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper1)).toBeCloseTo(beforeTop, 0);
});

it("searches outward from the measured character in a wrapped fence with densely repeated tokens on caret miss", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre code { width: auto; min-width: 0; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wrapped-dense-repeats-caret-miss";
  position["host"].virtualizer.elementsCache.set(
    "agent-run:wrapped-dense-repeats-caret-miss",
    runRow,
  );
  rowIndexes.set("agent-run:wrapped-dense-repeats-caret-miss", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  // Single 1,000-char wrapped line of densely repeated "tok " tokens (> 40 repeats before the visible wrapped sub-line!).
  const denseLine = `const dense = "${"tok ".repeat(220)}";`;
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    denseLine,
    "const tail_11 = 11;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wrapped-dense-repeats-caret-miss:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded", "is-wrapped");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  liveWrapper.querySelector(".code-block-wrap")?.setAttribute("aria-pressed", "true");
  const liveCodeEl = liveWrapper.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:wrapped-dense-repeats-caret-miss:item-1", liveBubble);
  textElements.set("stream-working:wrapped-dense-repeats-caret-miss:item-1", liveText);

  const measure150thTok = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("tok ");
      while (idx >= 0) {
        hits += 1;
        if (hits === 150) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + 3);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("tok ", idx + 4);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measure150thTok(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measure150thTok(liveWrapper);

  // Deferred highlighting replaces the plaintext node with a highlighted span for each line.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  let measurements: number;
  const spyCaret = vi.spyOn(document, "caretRangeFromPoint").mockReturnValue(null);
  const spyClientRects = vi.spyOn(Range.prototype, "getClientRects");
  const spyBounding = vi.spyOn(Range.prototype, "getBoundingClientRect");
  try {
    position.remap(
      new Map([
        [
          "msg:id:wrapped-dense-repeats-caret-miss-saved",
          "agent-run:wrapped-dense-repeats-caret-miss",
        ],
      ]),
      ["agent-run:wrapped-dense-repeats-caret-miss"],
    );
  } finally {
    spyCaret.mockRestore();
    measurements = spyClientRects.mock.calls.length + spyBounding.mock.calls.length;
    spyClientRects.mockRestore();
    spyBounding.mockRestore();
  }

  expect(measurements).toBeLessThanOrEqual(30);

  liveBubble.remove();
  elements.delete("stream-working:wrapped-dense-repeats-caret-miss:item-1");
  textElements.delete("stream-working:wrapped-dense-repeats-caret-miss:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:wrapped-dense-repeats-caret-miss-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:wrapped-dense-repeats-caret-miss-saved", savedBubble);
  textElements.set("msg:id:wrapped-dense-repeats-caret-miss-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedWrapper.classList.contains("is-wrapped")).toBe(true);
  expect(measure150thTok(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("does not rescan previously evaluated non-matching candidate bubbles across split-turn batches", () => {
  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:no-rescan-batches";
  position["host"].virtualizer.elementsCache.set("agent-run:no-rescan-batches", liveRow);
  rowIndexes.set("agent-run:no-rescan-batches", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetPhrase = "Unique phrase in batch 2 fragment.";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:no-rescan-batches:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetPhrase;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:no-rescan-batches:item-1", liveBubble);
  textElements.set("stream-working:no-rescan-batches:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  // 5 candidate fragments: first 4 contain targetPhrase only inside a hidden <details> body (non-matching), 5th has the visible paragraph.
  const projectedRows = Array.from({ length: 5 }, (_, i) => {
    const partKey = `agent-run:no-rescan-batches:part:${i}`;
    const msgKey = `msg:id:no-rescan-${i}`;
    const content =
      i < 4
        ? `<details><summary>Folded ${i}</summary><p>${targetPhrase}</p></details>`
        : targetPhrase;
    return {
      kind: "item" as const,
      key: partKey,
      item: {
        kind: "agent-run-frame" as const,
        parts: [
          {
            kind: "group" as const,
            messages: [{ key: msgKey, message: { role: "assistant", content } }],
          },
        ],
      },
    };
  });
  position.remap(
    new Map(projectedRows.map((r, i) => [`msg:id:no-rescan-${i}`, r.key])),
    projectedRows.map((r) => r.key),
    projectedRows as never,
  );

  liveBubble.remove();
  elements.delete("stream-working:no-rescan-batches:item-1");
  textElements.delete("stream-working:no-rescan-batches:item-1");
  activity.style.height = "20px";

  // Mount Batch 1 (parts 0..3).
  const batch1Texts: HTMLElement[] = [];
  for (let i = 0; i < 4; i++) {
    const row = rows[i]!;
    const partKey = `agent-run:no-rescan-batches:part:${i}`;
    row.style.height = "auto";
    row.textContent = "";
    row.dataset.virtualRowKey = partKey;
    position["host"].virtualizer.elementsCache.set(partKey, row);
    rowIndexes.set(partKey, i);
    const bubble = row.appendChild(document.createElement("div"));
    bubble.dataset.messageId = `msg:id:no-rescan-${i}`;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    text.innerHTML = `<details><summary>Folded ${i}</summary><p>${targetPhrase}</p></details>`;
    elements.set(`msg:id:no-rescan-${i}`, bubble);
    textElements.set(`msg:id:no-rescan-${i}`, text);
    batch1Texts.push(text);
  }

  // Batch 1 reconcile scans parts 0..3 and advances to Batch 2 (part 4).
  position.reconcile();

  // Mount Batch 2 (part 4) while parts 0..3 remain mounted in DOM!
  const part4Row = rows[5]!;
  const part4Key = "agent-run:no-rescan-batches:part:4";
  part4Row.style.height = "auto";
  part4Row.textContent = "";
  part4Row.dataset.virtualRowKey = part4Key;
  position["host"].virtualizer.elementsCache.set(part4Key, part4Row);
  rowIndexes.set(part4Key, 5);
  const bubble4 = part4Row.appendChild(document.createElement("div"));
  bubble4.dataset.messageId = "msg:id:no-rescan-4";
  const text4 = bubble4.appendChild(document.createElement("div"));
  text4.className = "chat-text";
  const savedP4 = text4.appendChild(document.createElement("p"));
  savedP4.style.cssText = "margin:0;line-height:24px";
  savedP4.textContent = targetPhrase;
  elements.set("msg:id:no-rescan-4", bubble4);
  textElements.set("msg:id:no-rescan-4", text4);

  let rescannedBatch1Calls = 0;
  const origCreateTreeWalker = document.createTreeWalker.bind(document);
  const spy = vi.spyOn(document, "createTreeWalker").mockImplementation((root, ...rest) => {
    if (batch1Texts.includes(root as HTMLElement)) {
      rescannedBatch1Calls += 1;
    }
    return origCreateTreeWalker(root, ...rest);
  });
  try {
    position.reconcile();
  } finally {
    spy.mockRestore();
  }

  // Previously evaluated non-matching Batch 1 bubbles MUST NOT be rescanned on Batch 2!
  expect(rescannedBatch1Calls).toBe(0);
  expect(savedP4.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("keeps the selected fence when an earlier live MessageJson preamble becomes prose in the combined saved Markdown", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:bare-json-becomes-prose";
  position["host"].virtualizer.elementsCache.set("agent-run:bare-json-becomes-prose", runRow);
  rowIndexes.set("agent-run:bare-json-becomes-prose", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const preambleJson = '{"status":"ready"}';
  const tsFenceMd = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pj_${i + 1} = ${i + 1};`),
    'export const targetLine10 = "BARE_JSON_PREAMBLE_PROSE_LINE_10";',
    "const pj_11 = 11;",
    "```",
  ].join("\n");

  // Earlier live pre-tool segment renders as standalone MessageJson (with a bare-json viewport).
  const earlierLiveBubble = runRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:bare-json-becomes-prose:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  earlierLiveText.innerHTML = toSanitizedJsonHtml(parseMarkdownJson(preambleJson)!, {
    codeBlockInteraction: "interactive",
  });

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:bare-json-becomes-prose:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(tsFenceMd, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-seg:bare-json-becomes-prose:0", earlierLiveBubble);
  textElements.set("stream-seg:bare-json-becomes-prose:0", earlierLiveText);
  elements.set("stream-working:bare-json-becomes-prose:item-2", liveBubble);
  textElements.set("stream-working:bare-json-becomes-prose:item-2", liveText);

  const measureLine10 = (wrapper: Element): number => {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      const idx = value.indexOf("BARE_JSON_PREAMBLE_PROSE_LINE_10");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + "BARE_JSON_PREAMBLE_PROSE_LINE_10".length);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measureLine10(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measureLine10(liveWrapper);

  position.remap(
    new Map([["msg:id:bare-json-becomes-prose-saved", "agent-run:bare-json-becomes-prose"]]),
    ["agent-run:bare-json-becomes-prose"],
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:bare-json-becomes-prose:0");
  textElements.delete("stream-seg:bare-json-becomes-prose:0");
  elements.delete("stream-working:bare-json-becomes-prose:item-2");
  textElements.delete("stream-working:bare-json-becomes-prose:item-2");
  activity.style.height = "20px";

  // Saved combined Markdown reply turns the bare JSON preamble into plain prose!
  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:bare-json-becomes-prose-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(`${preambleJson}\n\n${tsFenceMd}`, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:bare-json-becomes-prose-saved", savedBubble);
  textElements.set("msg:id:bare-json-becomes-prose-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(measureLine10(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("bisects a 480-character wrapped highlight span of repeated tokens when caret lookup misses", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .chat-text .code-block-wrapper.is-wrapped .code-block-viewport pre code { width: auto; min-width: 0; }
    .chat-text .code-block-wrapper.is-collapsible:not(.is-expanded) .code-block-viewport pre code { max-height: 140px; overflow: hidden; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "320px";
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:wrapped-480-char-span";
  position["host"].virtualizer.elementsCache.set("agent-run:wrapped-480-char-span", runRow);
  rowIndexes.set("agent-run:wrapped-480-char-span", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  // 480-char line (<= 512 chars!) of repeated "tok " tokens spanning >10 wrapped visual lines.
  const shortSpanLine = `const s = "${"tok ".repeat(115)}";`;
  expect(shortSpanLine.length).toBeLessThanOrEqual(512);
  const lines = [
    "```ts",
    ...Array.from({ length: 9 }, (_, i) => `const pre_${i + 1} = ${i + 1};`),
    shortSpanLine,
    "const tail_11 = 11;",
    "```",
  ];
  const md = lines.join("\n");

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:wrapped-480-char-span:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper")!;
  liveWrapper.classList.add("is-expanded", "is-wrapped");
  liveWrapper.querySelector(".code-block-expand")?.setAttribute("aria-expanded", "true");
  liveWrapper.querySelector(".code-block-wrap")?.setAttribute("aria-pressed", "true");
  const liveCodeEl = liveWrapper.querySelector("code")!;
  const rawCode = liveCodeEl.textContent ?? "";
  liveCodeEl.replaceChildren(document.createTextNode(rawCode));
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:wrapped-480-char-span:item-1", liveBubble);
  textElements.set("stream-working:wrapped-480-char-span:item-1", liveText);

  const measure105thTok = (container: Element): number => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let hits = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const value = n.nodeValue ?? "";
      let idx = value.indexOf("tok ");
      while (idx >= 0) {
        hits += 1;
        if (hits === 105) {
          const range = document.createRange();
          range.setStart(n, idx);
          range.setEnd(n, idx + 3);
          return range.getBoundingClientRect().top;
        }
        idx = value.indexOf("tok ", idx + 4);
      }
    }
    return Number.NaN;
  };

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(measure105thTok(liveWrapper) - thirdY);
  position.capture();
  const beforeTop = measure105thTok(liveWrapper);

  // Deferred highlighting replaces the plaintext node with a 480-char highlighted span.
  liveCodeEl.textContent = "";
  for (const [idx, line] of rawCode.split("\n").entries()) {
    if (idx > 0) {
      liveCodeEl.appendChild(document.createTextNode("\n"));
    }
    const span = document.createElement("span");
    span.className = "hljs-string";
    span.textContent = line;
    liveCodeEl.appendChild(span);
  }

  let measurements: number;
  const spyCaret = vi.spyOn(document, "caretRangeFromPoint").mockReturnValue(null);
  const spyClientRects = vi.spyOn(Range.prototype, "getClientRects");
  const spyBounding = vi.spyOn(Range.prototype, "getBoundingClientRect");
  try {
    position.remap(
      new Map([["msg:id:wrapped-480-char-span-saved", "agent-run:wrapped-480-char-span"]]),
      ["agent-run:wrapped-480-char-span"],
    );
  } finally {
    spyCaret.mockRestore();
    measurements = spyClientRects.mock.calls.length + spyBounding.mock.calls.length;
    spyClientRects.mockRestore();
    spyBounding.mockRestore();
  }

  expect(measurements).toBeLessThanOrEqual(30);

  liveBubble.remove();
  elements.delete("stream-working:wrapped-480-char-span:item-1");
  textElements.delete("stream-working:wrapped-480-char-span:item-1");
  activity.style.height = "20px";

  const savedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBubble.dataset.messageId = "msg:id:wrapped-480-char-span-saved";
  const savedText = savedBubble.appendChild(document.createElement("div"));
  savedText.className = "chat-text";
  savedText.innerHTML = toSanitizedMarkdownHtml(md, { codeBlockInteraction: "interactive" });
  elements.set("msg:id:wrapped-480-char-span-saved", savedBubble);
  textElements.set("msg:id:wrapped-480-char-span-saved", savedText);

  position.reconcile();
  const savedWrapper = savedText.querySelector<HTMLElement>(".code-block-wrapper")!;
  expect(savedWrapper.classList.contains("is-expanded")).toBe(true);
  expect(savedWrapper.classList.contains("is-wrapped")).toBe(true);
  expect(measure105thTok(savedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("rechecks previously missed candidate cells when the viewport widens between split-turn batches", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .table-scroll { overflow-x: auto; max-width: 100%; }
    .chat-text table { border-collapse: collapse; width: max-content; }
    .chat-text td { padding: 0; line-height: 24px; white-space: nowrap; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "260px";
  const liveRow = rows[4]!;
  liveRow.style.height = "auto";
  liveRow.textContent = "";
  liveRow.dataset.virtualRowKey = "agent-run:widen-rechecks-miss";
  position["host"].virtualizer.elementsCache.set("agent-run:widen-rechecks-miss", liveRow);
  rowIndexes.set("agent-run:widen-rechecks-miss", 4);

  const activity = liveRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetCell = "WIDENED_CELL_MATCH";
  const liveBubble = liveRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:widen-rechecks-miss:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  const liveP = liveText.appendChild(document.createElement("p"));
  liveP.style.cssText = "margin:0;line-height:24px";
  liveP.textContent = targetCell;
  const trailing = liveRow.appendChild(document.createElement("div"));
  trailing.style.height = "260px";
  elements.set("stream-working:widen-rechecks-miss:item-1", liveBubble);
  textElements.set("stream-working:widen-rechecks-miss:item-1", liveText);

  const thirdY = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
  viewport.scrollTop = Math.round(liveP.getBoundingClientRect().top - thirdY);
  position.capture();
  const beforeTop = liveP.getBoundingClientRect().top;

  const projectedRows = Array.from({ length: 5 }, (_, i) => ({
    kind: "item" as const,
    key: `agent-run:widen-rechecks-miss:part:${i}`,
    item: {
      kind: "agent-run-frame" as const,
      parts: [
        {
          kind: "group" as const,
          messages: [
            {
              key: `msg:id:widen-${i}`,
              message: {
                role: "assistant",
                content:
                  i === 0
                    ? `| col1 | col2 |\n| --- | --- |\n| wide | ${targetCell} |`
                    : `<details><summary>Folded ${i}</summary><p>${targetCell}</p></details>`,
              },
            },
          ],
        },
      ],
    },
  }));
  position.remap(
    new Map(projectedRows.map((r, i) => [`msg:id:widen-${i}`, r.key])),
    projectedRows.map((r) => r.key),
    projectedRows as never,
  );

  liveBubble.remove();
  elements.delete("stream-working:widen-rechecks-miss:item-1");
  textElements.delete("stream-working:widen-rechecks-miss:item-1");
  activity.style.height = "20px";

  // Mount Batch 1 (parts 0..3) at rows[2..5] so rows[0..1] provide scroll headroom above targetTd.
  let targetTd!: HTMLElement;
  for (let i = 0; i < 4; i++) {
    const rowIdx = i === 0 ? 2 : i === 1 ? 3 : i === 2 ? 6 : 7;
    const row = rows[rowIdx]!;
    const partKey = `agent-run:widen-rechecks-miss:part:${i}`;
    row.style.height = "auto";
    row.textContent = "";
    row.dataset.virtualRowKey = partKey;
    position["host"].virtualizer.elementsCache.set(partKey, row);
    rowIndexes.set(partKey, rowIdx);
    const bubble = row.appendChild(document.createElement("div"));
    bubble.dataset.messageId = `msg:id:widen-${i}`;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    if (i === 0) {
      text.innerHTML = `<div class="table-scroll"><table><tr><td style="min-width:300px">wide</td><td>${targetCell}</td></tr></table></div>`;
      targetTd = text.querySelectorAll<HTMLElement>("td")[1]!;
    } else {
      text.innerHTML = `<details><summary>Folded ${i}</summary><p>${targetCell}</p></details>`;
    }
    elements.set(`msg:id:widen-${i}`, bubble);
    textElements.set(`msg:id:widen-${i}`, text);
  }

  // Batch 1 misses part 0 at 260px width and advances to Batch 2.
  position.reconcile();

  // Pane widens to 600px before Batch 2 mounts, making part 0's cell visible!
  viewport.style.width = "600px";
  const part4Row = rows[8]!;
  const part4Key = "agent-run:widen-rechecks-miss:part:4";
  part4Row.style.height = "auto";
  part4Row.textContent = "";
  part4Row.dataset.virtualRowKey = part4Key;
  position["host"].virtualizer.elementsCache.set(part4Key, part4Row);
  rowIndexes.set(part4Key, 8);
  const bubble4 = part4Row.appendChild(document.createElement("div"));
  bubble4.dataset.messageId = "msg:id:widen-4";
  const text4 = bubble4.appendChild(document.createElement("div"));
  text4.className = "chat-text";
  text4.innerHTML = `<details><summary>Folded 4</summary><p>${targetCell}</p></details>`;
  elements.set("msg:id:widen-4", bubble4);
  textElements.set("msg:id:widen-4", text4);

  // Batch 2 invalidates the narrow-width miss cache, rechecks part 0, and matches targetTd!
  position.reconcile();
  expect(targetTd.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});

it("counts the same code viewports when restoring a fenced Raw JSON block after a separate bare-JSON bubble", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .code-block-wrapper { overflow: hidden; }
    .chat-text .code-block-wrapper--json:not(.is-json-raw) .code-block-viewport { display: none; }
    .chat-text .code-block-wrapper--json.is-json-raw .code-block-json-tree { display: none; }
    .chat-text .code-block-viewport { overflow-x: auto; max-width: 100%; min-width: 0; }
    .chat-text .code-block-viewport pre { margin: 0; white-space: pre; overflow: visible; }
    .chat-text .code-block-viewport pre code { display: block; width: max-content; min-width: 100%; font-family: monospace; font-size: 13px; line-height: 20px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:raw-json-after-bare-json";
  position["host"].virtualizer.elementsCache.set("agent-run:raw-json-after-bare-json", runRow);
  rowIndexes.set("agent-run:raw-json-after-bare-json", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const bareJsonHtml = toSanitizedJsonHtml(parseMarkdownJson('{"status":"ready"}')!, {
    codeBlockInteraction: "interactive",
  });
  const fencedJsonMd = [
    "```json",
    "{",
    '  "a": 1,',
    '  "b": 2,',
    '  "status": "RAW_JSON_AFTER_BARE_JSON_TARGET"',
    "}",
    "```",
  ].join("\n");

  const earlierLiveBubble = runRow.appendChild(document.createElement("div"));
  earlierLiveBubble.dataset.messageId = "stream-seg:raw-json-after-bare-json:0";
  const earlierLiveText = earlierLiveBubble.appendChild(document.createElement("div"));
  earlierLiveText.className = "chat-text";
  earlierLiveText.innerHTML = bareJsonHtml;

  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:raw-json-after-bare-json:item-2";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = toSanitizedMarkdownHtml(fencedJsonMd, {
    codeBlockInteraction: "interactive",
  });
  const liveWrapper = liveText.querySelector<HTMLElement>(".code-block-wrapper--json")!;
  liveWrapper.classList.add("is-json-raw");
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-seg:raw-json-after-bare-json:0", earlierLiveBubble);
  textElements.set("stream-seg:raw-json-after-bare-json:0", earlierLiveText);
  elements.set("stream-working:raw-json-after-bare-json:item-2", liveBubble);
  textElements.set("stream-working:raw-json-after-bare-json:item-2", liveText);

  const measureTarget = (root: HTMLElement) => {
    const walker = document.createTreeWalker(
      root.querySelector(".code-block-viewport")!,
      NodeFilter.SHOW_TEXT,
    );
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = (n.nodeValue ?? "").indexOf("RAW_JSON_AFTER_BARE_JSON_TARGET");
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + 10);
        return range.getBoundingClientRect().top;
      }
    }
    return Number.NaN;
  };

  viewport.scrollTop = Math.round(
    measureTarget(liveWrapper) - (viewport.getBoundingClientRect().top + viewport.clientHeight / 3),
  );
  const beforeTop = measureTarget(liveWrapper);
  position.capture();

  position.remap(
    new Map([
      ["msg:id:raw-json-saved-bare", "agent-run:raw-json-after-bare-json"],
      ["msg:id:raw-json-saved-fenced", "agent-run:raw-json-after-bare-json"],
    ]),
    ["agent-run:raw-json-after-bare-json"],
  );

  earlierLiveBubble.remove();
  liveBubble.remove();
  elements.delete("stream-seg:raw-json-after-bare-json:0");
  textElements.delete("stream-seg:raw-json-after-bare-json:0");
  elements.delete("stream-working:raw-json-after-bare-json:item-2");
  textElements.delete("stream-working:raw-json-after-bare-json:item-2");
  activity.style.height = "20px";

  const savedBareBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedBareBubble.dataset.messageId = "msg:id:raw-json-saved-bare";
  const savedBareText = savedBareBubble.appendChild(document.createElement("div"));
  savedBareText.className = "chat-text";
  savedBareText.innerHTML = bareJsonHtml;
  elements.set("msg:id:raw-json-saved-bare", savedBareBubble);
  textElements.set("msg:id:raw-json-saved-bare", savedBareText);

  const savedFencedBubble = runRow.insertBefore(document.createElement("div"), trailing);
  savedFencedBubble.dataset.messageId = "msg:id:raw-json-saved-fenced";
  const savedFencedText = savedFencedBubble.appendChild(document.createElement("div"));
  savedFencedText.className = "chat-text";
  savedFencedText.innerHTML = toSanitizedMarkdownHtml(fencedJsonMd, {
    codeBlockInteraction: "interactive",
  });
  elements.set("msg:id:raw-json-saved-fenced", savedFencedBubble);
  textElements.set("msg:id:raw-json-saved-fenced", savedFencedText);

  position.reconcile();
  const savedFencedWrapper = savedFencedText.querySelector<HTMLElement>(
    ".code-block-wrapper--json",
  )!;
  expect(savedFencedWrapper.classList.contains("is-json-raw")).toBe(true);
  expect(measureTarget(savedFencedWrapper)).toBeCloseTo(beforeTop, 0);
});

it("remeasures a retained winner when the pane narrows and clips it before a later batch mounts a visible copy", () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `
    .chat-text .table-scroll { overflow-x: auto; max-width: 100%; }
    .chat-text table { border-collapse: collapse; width:max-content; }
    .chat-text td { white-space: nowrap; padding:0;line-height:24px; }
  `;
  onTestFinished(() => style.remove());

  const { position, viewport, rows, rowIndexes, elements, textElements } = readingPosition(0);
  viewport.style.width = "600px";
  rows[0]!.parentElement!.style.paddingBottom = "640px";

  const runRow = rows[4]!;
  runRow.style.height = "auto";
  runRow.textContent = "";
  runRow.dataset.virtualRowKey = "agent-run:narrow-remeasures-winner";
  position["host"].virtualizer.elementsCache.set("agent-run:narrow-remeasures-winner", runRow);
  rowIndexes.set("agent-run:narrow-remeasures-winner", 4);

  const activity = runRow.appendChild(document.createElement("div"));
  activity.style.height = "160px";

  const targetCell = "NARROW_CLIP_REMEASURE_TARGET";
  const liveBubble = runRow.appendChild(document.createElement("div"));
  liveBubble.dataset.messageId = "stream-working:narrow-remeasures-winner:item-1";
  const liveText = liveBubble.appendChild(document.createElement("div"));
  liveText.className = "chat-text";
  liveText.innerHTML = `<p>${targetCell}</p>`;
  const trailing = runRow.appendChild(document.createElement("div"));
  trailing.style.height = "300px";
  elements.set("stream-working:narrow-remeasures-winner:item-1", liveBubble);
  textElements.set("stream-working:narrow-remeasures-winner:item-1", liveText);

  const liveP = liveText.querySelector<HTMLElement>("p")!;
  liveP.style.cssText = "margin:0;line-height:24px";
  viewport.scrollTop = Math.round(
    liveP.getBoundingClientRect().top -
      (viewport.getBoundingClientRect().top + viewport.clientHeight / 3),
  );
  const beforeTop = liveP.getBoundingClientRect().top;
  position.capture();

  const projectedRows = Array.from({ length: 9 }, (_, i) => ({
    kind: "item" as const,
    key: `agent-run:narrow-remeasures-winner:part:${i}`,
    item: {
      kind: "agent-run-frame" as const,
      parts: [
        {
          kind: "group" as const,
          messages: [
            {
              key: `msg:id:narrow-${i}`,
              message: {
                role: "assistant",
                content:
                  i === 0
                    ? `| col1 | col2 |\n| --- | --- |\n| wide | ${targetCell} |`
                    : i === 4
                      ? targetCell
                      : `<details><summary>Folded ${i}</summary><p>${targetCell}</p></details>`,
              },
            },
          ],
        },
      ],
    },
  }));
  position.remap(
    new Map(projectedRows.map((r, i) => [`msg:id:narrow-${i}`, r.key])),
    projectedRows.map((r) => r.key),
    projectedRows,
  );

  liveBubble.remove();
  elements.delete("stream-working:narrow-remeasures-winner:item-1");
  textElements.delete("stream-working:narrow-remeasures-winner:item-1");
  activity.style.height = "20px";

  const batch1Rows = [1, 2, 3, 5];
  for (let i = 0; i < 4; i++) {
    const rowIdx = batch1Rows[i]!;
    const row = rows[rowIdx]!;
    const partKey = `agent-run:narrow-remeasures-winner:part:${i}`;
    row.style.height = "auto";
    row.textContent = "";
    row.dataset.virtualRowKey = partKey;
    position["host"].virtualizer.elementsCache.set(partKey, row);
    rowIndexes.set(partKey, rowIdx);
    const bubble = row.appendChild(document.createElement("div"));
    bubble.dataset.messageId = `msg:id:narrow-${i}`;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    if (i === 0) {
      text.innerHTML = `<div class="table-scroll"><table><tr><td style="min-width:300px">wide</td><td>${targetCell}</td></tr></table></div>`;
    } else {
      text.innerHTML = `<details><summary>Folded ${i}</summary><p>${targetCell}</p></details>`;
    }
    elements.set(`msg:id:narrow-${i}`, bubble);
    textElements.set(`msg:id:narrow-${i}`, text);
  }
  position.reconcile();

  viewport.style.width = "240px";
  let batch2Target!: HTMLElement;
  for (let i = 4; i < 8; i++) {
    const rowIdx = i + 2;
    const row = rows[rowIdx]!;
    const partKey = `agent-run:narrow-remeasures-winner:part:${i}`;
    row.style.height = "auto";
    row.textContent = "";
    row.dataset.virtualRowKey = partKey;
    position["host"].virtualizer.elementsCache.set(partKey, row);
    rowIndexes.set(partKey, rowIdx);
    const bubble = row.appendChild(document.createElement("div"));
    bubble.dataset.messageId = `msg:id:narrow-${i}`;
    const text = bubble.appendChild(document.createElement("div"));
    text.className = "chat-text";
    if (i === 4) {
      text.innerHTML = `<p style="margin:0;line-height:24px">${targetCell}</p>`;
      batch2Target = text.querySelector<HTMLElement>("p")!;
    } else {
      text.innerHTML = `<details><summary>Folded ${i}</summary><p>${targetCell}</p></details>`;
    }
    elements.set(`msg:id:narrow-${i}`, bubble);
    textElements.set(`msg:id:narrow-${i}`, text);
  }
  position.reconcile();

  const part8Row = runRow.parentElement!.appendChild(document.createElement("div"));
  part8Row.className = "chat-virtual-row";
  const part8Key = "agent-run:narrow-remeasures-winner:part:8";
  part8Row.style.height = "auto";
  part8Row.textContent = "";
  part8Row.dataset.virtualRowKey = part8Key;
  position["host"].virtualizer.elementsCache.set(part8Key, part8Row);
  rowIndexes.set(part8Key, 10);
  const bubble8 = part8Row.appendChild(document.createElement("div"));
  bubble8.dataset.messageId = "msg:id:narrow-8";
  const text8 = bubble8.appendChild(document.createElement("div"));
  text8.className = "chat-text";
  text8.innerHTML = `<details><summary>Folded 8</summary><p>${targetCell}</p></details>`;
  elements.set("msg:id:narrow-8", bubble8);
  textElements.set("msg:id:narrow-8", text8);

  position.reconcile();
  expect(batch2Target.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
});
