import type { Range, Virtualizer } from "@tanstack/virtual-core";
import { toSanitizedMarkdownHtml } from "../../../components/markdown.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";
import {
  maxTranscriptScrollOffset,
  transcriptRowLayoutHeight,
} from "./chat-transcript-geometry.ts";
import type { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import type { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import type { TranscriptOffsetState } from "./chat-transcript-offset-observer.ts";
import { extractTranscriptRange, focusedTranscriptRowKey } from "./chat-transcript-range.ts";
import { writeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

type TranscriptVirtualizer = Virtualizer<HTMLDivElement, HTMLElement>;
type ReadingPositionHost = {
  readonly virtualizer: TranscriptVirtualizer;
  readonly layout: TranscriptLayoutOwner;
  readonly offsetState: TranscriptOffsetState;
  readonly renderer: Pick<ChatTranscriptRenderer, "columnElement" | "queueAfterCommit">;
  readonly messageElements: {
    readonly elements: ReadonlyMap<string, HTMLElement>;
    readonly textElements?: ReadonlyMap<string, HTMLElement>;
    readonly workingIndicators: ReadonlySet<HTMLElement>;
  };
  readonly initialRange: {
    readonly pending: boolean;
    readonly rowIndexes: ReadonlyMap<string, number>;
  };
  readonly searchReturn: { readonly firstMessageKey: string | undefined };
  readonly headerHeight: number;
  readonly scrollElement: HTMLDivElement | null;
  readonly contentElement: HTMLDivElement | null;
  readonly followsEnd: boolean;
};

type Anchor = {
  element: Element | null;
  elementOffset?: number;
  messageKey: string | null;
  nextKey: string | null;
  rowKey: string | null;
  index: number | undefined;
  firstMessageKey: string | undefined;
  messageOffset: number;
  textOffset: number | null;
  targetTextMatch?: string;
  targetRangeInset: number;
  horizontalScrollLeft?: number;
  candidateRowKeys?: readonly string[];
  knownRowMessageKeys?: ReadonlySet<string>;
  nextOffset: number;
  rowOffset: number;
  awaitingReadingLine?: true;
  top: number;
  logical: number;
  pinned: false | "control" | "message";
};

const LATE_CONTENT =
  "img, picture, video, iframe, canvas, .markdown-mermaid, .chat-tool-card__preview, .chat-html-preview";
const EPHEMERAL_REASONING_PREFIX = "reasoning:";
const LIVE_STREAM_KEY_PREFIXES = ["stream-working:", "stream-seg:"] as const;
const TURN_PART_MARKER = ":part:";
const MAX_ANCHOR_TEXT_CHARS = 240;

function isLiveStreamMessageKey(key: string | null | undefined): boolean {
  return Boolean(key && LIVE_STREAM_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function turnKeyForRowKey(rowKey: string): string {
  const partIndex = rowKey.indexOf(TURN_PART_MARKER);
  return partIndex >= 0 ? rowKey.slice(0, partIndex) : rowKey;
}

function isRenderedElement(el: Element | null, cache: Map<Element, boolean>): boolean {
  if (!el) {
    return false;
  }
  const cached = cache.get(el);
  if (cached !== undefined) {
    return cached;
  }
  let current: Element | null = el;
  let visible = false;
  while (current) {
    if (current.hasAttribute("hidden")) {
      visible = false;
      break;
    }
    if (current.getClientRects().length > 0) {
      visible = getComputedStyle(current).visibility !== "hidden";
      break;
    }
    if (getComputedStyle(current).display !== "contents") {
      visible = false;
      break;
    }
    current = current.parentElement;
  }
  cache.set(el, visible);
  return visible;
}

type ClipBox = {
  element: Element;
  clipY: boolean;
  clipX: boolean;
  scrollableX: boolean;
  top: number;
  bottom: number;
  left: number;
  right: number;
};

function isClipOverflow(value: string): boolean {
  return value === "hidden" || value === "clip" || value === "auto" || value === "scroll";
}

function isScrollableOverflow(value: string): boolean {
  return value === "auto" || value === "scroll";
}

function collectAncestorClips(
  startEl: Element | null,
  boundary: Element,
  cache?: Map<Element, ClipBox[]>,
  horizontalScrollLeft = 0,
): ClipBox[] {
  if (!startEl) {
    return [];
  }
  const cached = cache?.get(startEl);
  if (cached) {
    return cached;
  }
  const clips: ClipBox[] = [];
  let appliedShiftX = 0;
  let current: Element | null = startEl;
  while (current && current !== boundary) {
    const style = getComputedStyle(current);
    const clipY = isClipOverflow(style.overflowY);
    const clipX = isClipOverflow(style.overflowX);
    if (clipY || clipX) {
      const rect = current.getBoundingClientRect();
      const scrollableX = isScrollableOverflow(style.overflowX);
      if (
        appliedShiftX === 0 &&
        horizontalScrollLeft > 0 &&
        scrollableX &&
        current.scrollLeft === 0 &&
        current.scrollWidth > current.clientWidth
      ) {
        appliedShiftX = Math.min(horizontalScrollLeft, current.scrollWidth - current.clientWidth);
      }
      clips.push({
        element: current,
        clipY,
        clipX,
        scrollableX,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left + appliedShiftX,
        right: rect.right + appliedShiftX,
      });
    }
    current = current.parentElement;
  }
  cache?.set(startEl, clips);
  return clips;
}

function rectFitsClips(rect: DOMRect, clips: readonly ClipBox[]): boolean {
  for (const clip of clips) {
    if (clip.clipY && (rect.top < clip.top - 0.5 || rect.bottom > clip.bottom + 0.5)) {
      return false;
    }
    if (clip.clipX && (rect.left < clip.left - 0.5 || rect.right > clip.right + 0.5)) {
      return false;
    }
  }
  return true;
}

function rangeFitsClips(range: globalThis.Range, clips: readonly ClipBox[]): boolean {
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.height > 0 || rect.width > 0,
  );
  return rects.length > 0 && rects.every((rect) => rectFitsClips(rect, clips));
}

function findVisibleEndOffset(
  textNode: Text,
  startIndex: number,
  length: number,
  clips: readonly ClipBox[],
  probeRange: globalThis.Range,
): number {
  let lo = startIndex;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    probeRange.setStart(textNode, startIndex);
    probeRange.setEnd(textNode, mid);
    const rects = Array.from(probeRange.getClientRects()).filter(
      (rect) => rect.height > 0 || rect.width > 0,
    );
    if (rects.every((rect) => rectFitsClips(rect, clips))) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function normalizeMatchText(text: string | null | undefined): string {
  return text?.replace(/\s+/g, " ").trim() ?? "";
}

function markdownToPlainText(text: string, ownerDocument: Document | null | undefined): string {
  if (!ownerDocument) {
    return normalizeMatchText(text);
  }
  const template = ownerDocument.createElement("template");
  template.innerHTML = toSanitizedMarkdownHtml(text);
  return normalizeMatchText(template.content.textContent);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function projectedRowSavedMessages(row: TranscriptRow): Array<{ key: string; message: unknown }> {
  if (row.kind !== "item" || !isRecord(row.item)) {
    return [];
  }
  const out: Array<{ key: string; message: unknown }> = [];
  const collectGroup = (group: unknown) => {
    if (!isRecord(group) || group.kind !== "group" || !Array.isArray(group.messages)) {
      return;
    }
    for (const entry of group.messages) {
      if (isRecord(entry) && typeof entry.key === "string" && entry.message !== undefined) {
        out.push({ key: entry.key, message: entry.message });
      }
    }
  };
  if (row.item.kind === "agent-run-frame" && Array.isArray(row.item.parts)) {
    for (const part of row.item.parts) {
      collectGroup(part);
    }
  } else {
    collectGroup(row.item);
  }
  return out;
}

function findVisibleStartOffset(
  textNode: Text,
  readingEdge: number,
  clips: readonly ClipBox[],
  probeRange: globalThis.Range,
): number {
  const value = textNode.nodeValue ?? "";
  const length = value.length;
  if (length <= 1) {
    return 0;
  }
  let lo = 0;
  let hi = length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    probeRange.setStart(textNode, mid);
    probeRange.setEnd(textNode, mid + 1);
    const rect = probeRange.getBoundingClientRect();
    if (rect.bottom <= readingEdge + 0.5) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  let start = lo;
  let maxClipLeft: number | null = null;
  for (const clip of clips) {
    if (clip.clipX && (maxClipLeft === null || clip.left > maxClipLeft)) {
      maxClipLeft = clip.left;
    }
  }
  if (maxClipLeft !== null && start < length) {
    probeRange.setStart(textNode, start);
    probeRange.setEnd(textNode, start + 1);
    const startRect = probeRange.getBoundingClientRect();
    if (startRect.left < maxClipLeft - 0.5) {
      const newlineIndex = value.indexOf("\n", start);
      let hLo = start;
      let hHi = newlineIndex >= 0 ? Math.max(start, newlineIndex - 1) : length - 1;
      while (hLo < hHi) {
        const mid = (hLo + hHi) >> 1;
        probeRange.setStart(textNode, mid);
        probeRange.setEnd(textNode, mid + 1);
        const rect = probeRange.getBoundingClientRect();
        if (rect.left < maxClipLeft - 0.5) {
          hLo = mid + 1;
        } else {
          hHi = mid;
        }
      }
      start = hLo;
    }
  }
  return start;
}

function widenCodeCaptureRoot(target: Element, boundary: Element): Element {
  let widened = target;
  let current: Element | null = target;
  while (current && current !== boundary) {
    if (current.tagName === "CODE" || current.tagName === "PRE") {
      widened = current;
      if (current.tagName === "CODE") {
        break;
      }
    }
    current = current.parentElement;
  }
  return widened;
}

function captureVisibleTextPrefix(
  root: Element,
  maxChars: number,
  readingEdge: number,
  boundary: Element,
): { text: string; firstRangeTop: number | null; horizontalScrollLeft: number } {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const visibility = new Map<Element, boolean>();
  const clipsCache = new Map<Element, ClipBox[]>();
  const skipAboveEdge = root.getBoundingClientRect().top < readingEdge - 0.5;
  let probeRange: globalThis.Range | null = null;
  const getProbeRange = () => (probeRange ??= root.ownerDocument.createRange());
  let reachedReadingLine = !skipAboveEdge;
  let normalized = "";
  let inWhitespace = true;
  let firstNode: Text | null = null;
  let firstOffset = 0;
  let lastNode: Text | null = null;
  let lastOffset = 0;
  let horizontalScrollLeft = 0;
  let scrolledLineTop: number | null = null;
  let scrolledLineBottom: number | null = null;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    if (!isRenderedElement(current.parentElement, visibility)) {
      continue;
    }
    const value = current.nodeValue ?? "";
    if (!value) {
      continue;
    }
    const clips = collectAncestorClips(current.parentElement, boundary, clipsCache);
    let effectiveEdge = readingEdge;
    let maxClipLeft: number | null = null;
    let minClipRight: number | null = null;
    for (const clip of clips) {
      if (clip.clipY && clip.top > effectiveEdge) {
        effectiveEdge = clip.top;
      }
      if (clip.clipX) {
        if (maxClipLeft === null || clip.left > maxClipLeft) {
          maxClipLeft = clip.left;
        }
        if (minClipRight === null || clip.right < minClipRight) {
          minClipRight = clip.right;
        }
      }
    }
    let startIndex = 0;
    const hasClipX = maxClipLeft !== null;
    if (!reachedReadingLine || hasClipX || scrolledLineTop !== null) {
      const range = getProbeRange();
      range.selectNodeContents(current);
      const nodeRect = range.getBoundingClientRect();
      if (
        scrolledLineTop !== null &&
        scrolledLineBottom !== null &&
        (nodeRect.top > scrolledLineBottom + 2 || nodeRect.bottom < scrolledLineTop - 2)
      ) {
        break;
      }
      if (hasClipX && maxClipLeft !== null && nodeRect.right <= maxClipLeft + 0.5) {
        continue;
      }
      if (
        firstNode !== null &&
        horizontalScrollLeft > 0 &&
        minClipRight !== null &&
        nodeRect.left >= minClipRight - 0.5
      ) {
        break;
      }
      if (!reachedReadingLine) {
        if (nodeRect.bottom <= effectiveEdge + 0.5) {
          continue;
        }
        if (nodeRect.top < effectiveEdge - 0.5 || hasClipX) {
          startIndex = findVisibleStartOffset(current, effectiveEdge, clips, range);
        }
        reachedReadingLine = true;
      } else if (hasClipX) {
        startIndex = findVisibleStartOffset(current, effectiveEdge, clips, range);
      }
    }
    let endIndex = value.length;
    let clippedAtEnd = false;
    if (clips.length > 0 && startIndex < endIndex) {
      const range = getProbeRange();
      range.setStart(current, startIndex);
      range.setEnd(current, endIndex);
      if (!rangeFitsClips(range, clips)) {
        endIndex = findVisibleEndOffset(current, startIndex, endIndex, clips, range);
        clippedAtEnd = true;
      }
    }
    for (let i = startIndex; i < endIndex; i++) {
      const ch = value[i]!;
      if (/\s/.test(ch)) {
        if (!inWhitespace) {
          normalized += " ";
          inWhitespace = true;
        }
      } else {
        if (!firstNode) {
          firstNode = current;
          firstOffset = i;
          for (const clip of clips) {
            if (clip.scrollableX && clip.element.scrollLeft > 0) {
              horizontalScrollLeft = clip.element.scrollLeft;
              const charRange = getProbeRange();
              charRange.setStart(current, i);
              charRange.setEnd(current, i + 1);
              const charRect = charRange.getBoundingClientRect();
              if (charRect.height > 0) {
                scrolledLineTop = charRect.top;
                scrolledLineBottom = charRect.bottom;
              }
              break;
            }
          }
        }
        normalized += ch;
        lastNode = current;
        lastOffset = i;
        inWhitespace = false;
      }
      if (normalized.length >= maxChars) {
        break;
      }
    }
    if (normalized.length >= maxChars || (firstNode !== null && clippedAtEnd)) {
      break;
    }
  }
  const text = normalized.trim();
  if (!text || !firstNode || !lastNode) {
    return { text: "", firstRangeTop: null, horizontalScrollLeft: 0 };
  }
  const range = root.ownerDocument.createRange();
  range.setStart(firstNode, firstOffset);
  range.setEnd(lastNode, lastOffset + 1);
  const firstRect =
    Array.from(range.getClientRects()).find((rect) => rect.height > 0 || rect.width > 0) ??
    range.getBoundingClientRect();
  return {
    text,
    firstRangeTop: firstRect.height > 0 || firstRect.width > 0 ? firstRect.top : null,
    horizontalScrollLeft,
  };
}

function collectVisibleText(root: Element): {
  normalized: string;
  map: Array<{ node: Text; offset: number }>;
} {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const visibility = new Map<Element, boolean>();
  let normalized = "";
  const map: Array<{ node: Text; offset: number }> = [];
  let inWhitespace = true;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    if (!isRenderedElement(current.parentElement, visibility)) {
      continue;
    }
    const value = current.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (/\s/.test(ch)) {
        if (!inWhitespace) {
          normalized += " ";
          map.push({ node: current, offset: i });
          inWhitespace = true;
        }
      } else {
        normalized += ch;
        map.push({ node: current, offset: i });
        inWhitespace = false;
      }
    }
  }
  if (normalized.endsWith(" ")) {
    normalized = normalized.slice(0, -1);
    map.pop();
  }
  return { normalized, map };
}

function isRangeVisibleInAncestors(
  range: globalThis.Range,
  startEl: Element | null,
  boundary: Element,
  horizontalScrollLeft = 0,
): { visible: boolean; horizontalScrollport: HTMLElement | null } {
  const clips = collectAncestorClips(startEl, boundary, undefined, horizontalScrollLeft);
  if (clips.length === 0) {
    const rect = range.getBoundingClientRect();
    return { visible: rect.height > 0 || rect.width > 0, horizontalScrollport: null };
  }
  if (!rangeFitsClips(range, clips)) {
    return { visible: false, horizontalScrollport: null };
  }
  let horizontalScrollport: HTMLElement | null = null;
  if (horizontalScrollLeft > 0) {
    for (const clip of clips) {
      if (
        clip.scrollableX &&
        clip.element instanceof HTMLElement &&
        clip.element.scrollLeft === 0 &&
        clip.element.scrollWidth > clip.element.clientWidth
      ) {
        horizontalScrollport = clip.element;
        break;
      }
    }
  }
  return { visible: true, horizontalScrollport };
}

function countTextRangeMatches(
  root: Element,
  needle: string,
  horizontalScrollLeft = 0,
): {
  count: number;
  firstTop: number | null;
  firstElement: Element | null;
  firstHorizontalScrollport: HTMLElement | null;
} {
  if (!needle) {
    return { count: 0, firstTop: null, firstElement: null, firstHorizontalScrollport: null };
  }
  const { normalized, map } = collectVisibleText(root);
  const range = root.ownerDocument.createRange();
  let count = 0;
  let firstTop: number | null = null;
  let firstElement: Element | null = null;
  let firstHorizontalScrollport: HTMLElement | null = null;
  let searchFrom = 0;
  while (searchFrom <= normalized.length - needle.length) {
    const start = normalized.indexOf(needle, searchFrom);
    if (start < 0) {
      break;
    }
    searchFrom = start + 1;
    const startPos = map[start];
    const endPos = map[start + needle.length - 1];
    if (!startPos || !endPos) {
      continue;
    }
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset + 1);
    const visibility = isRangeVisibleInAncestors(
      range,
      startPos.node.parentElement,
      root,
      horizontalScrollLeft,
    );
    if (!visibility.visible) {
      continue;
    }
    const rect = range.getBoundingClientRect();
    count += 1;
    if (count > 1) {
      return { count: 2, firstTop: null, firstElement: null, firstHorizontalScrollport: null };
    }
    firstTop = rect.top;
    firstHorizontalScrollport = visibility.horizontalScrollport;
    const rawEl = startPos.node.parentElement;
    const blockEl = rawEl?.closest("p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, div");
    firstElement =
      blockEl && blockEl !== root && root.contains(blockEl)
        ? blockEl
        : rawEl && rawEl !== root && root.contains(rawEl)
          ? rawEl
          : null;
  }
  return { count, firstTop, firstElement, firstHorizontalScrollport };
}

const inFlow = (row: Element | null | undefined): row is HTMLElement =>
  row instanceof HTMLElement && row.isConnected && row.dataset.preparedRow !== "true";

const painted = (row: Element | null | undefined): row is HTMLElement =>
  row instanceof HTMLElement && row.isConnected && row.style.opacity !== "0";

// Matches the rule in chat/layout.css that holds the indicator still while the column moves.
const HELD_INDICATOR = ".chat-virtual-row[data-streaming-row] .chat-agent-run-body > :last-child";

function contentAbove(indicator: HTMLElement): HTMLElement | undefined {
  let element = indicator.previousElementSibling;
  while (element instanceof HTMLElement && !element.offsetHeight) {
    element = element.previousElementSibling;
  }
  return element instanceof HTMLElement ? element : undefined;
}

function hasLateContent(element: Element): boolean {
  for (const child of element.children) {
    if (child.matches(LATE_CONTENT) || hasLateContent(child)) {
      return true;
    }
  }
  return false;
}

function readingContent(container: Element, edge: number): Element | null {
  for (const child of container.children) {
    const rect = child.getBoundingClientRect();
    const style = getComputedStyle(child);
    if (!rect.height) {
      const inner =
        child.firstElementChild && style.display === "contents"
          ? readingContent(child, edge)
          : null;
      if (inner) {
        return inner;
      }
      continue;
    }
    if (
      rect.bottom <= edge + 0.5 ||
      (style.position !== "static" && style.position !== "relative") ||
      child.matches(LATE_CONTENT)
    ) {
      continue;
    }
    const late = hasLateContent(child);
    if (rect.top >= edge - 0.5 && !late) {
      return child;
    }
    const inner = readingContent(child, edge);
    if (inner || !late) {
      return inner ?? child;
    }
  }
  return null;
}

export class TranscriptReadingPosition {
  focusedRowKey: string | null = null;
  readonly handleFocusIn = (event: FocusEvent): void => {
    this.focusedRowKey = focusedTranscriptRowKey(this.host.scrollElement, event.target);
  };
  readonly handleFocusOut = (event: FocusEvent): void => {
    this.focusedRowKey = focusedTranscriptRowKey(this.host.scrollElement, event.relatedTarget);
  };
  private anchor: Anchor | null = null;
  private columnShift = 0;
  private settleFrame: number | null = null;
  private writtenOffset: number | null = null;
  private observer: ResizeObserver | null = null;

  constructor(private readonly host: ReadingPositionHost) {}

  readonly rowsMeasured = (indexes?: readonly number[]): boolean => {
    const { virtualizer } = this.host;
    const rows = virtualizer.getVirtualItems();
    const required = indexes?.map((index) => rows.find((row) => row.index === index)) ?? rows;
    return required.every((item) => {
      if (!item) {
        return false;
      }
      const row = virtualizer.elementsCache.get(item.key);
      if (row?.dataset.preparedRow === "true") {
        if (indexes === undefined) {
          return true;
        }
        if (row.dataset.preparingRow !== "true") {
          return false;
        }
      }
      const height = row && this.host.layout.rowHeights.get(row);
      return (
        row?.isConnected === true &&
        height !== undefined &&
        Math.abs(height - item.size) < 0.5 &&
        (indexes !== undefined || Math.abs(transcriptRowLayoutHeight(row) - height) < 0.5)
      );
    });
  };

  extractRange(range: Range, indexes: ReadonlyMap<string, number>): number[] {
    const { anchor } = this;
    const element = this.host.scrollElement;
    const index = anchor?.rowKey ? indexes.get(anchor.rowKey) : undefined;
    let readerRange = range;
    let retainAnchor = anchor?.pinned ? anchor.rowKey : null;
    if (
      anchor &&
      !anchor.pinned &&
      index !== undefined &&
      element &&
      this.ownsReader &&
      Math.abs(this.logicalOffset(element) - anchor.logical) < 2 * element.clientHeight
    ) {
      const startIndex = Math.min(range.startIndex, index + range.overscan);
      const endIndex = Math.max(range.endIndex, index - range.overscan);
      const rangeSize = range.endIndex - range.startIndex + 1;
      if (endIndex - startIndex + 1 <= 2 * rangeSize) {
        readerRange = { ...range, startIndex, endIndex };
      } else if (
        range.startIndex === 0 &&
        anchor.index === 0 &&
        anchor.logical === 0 &&
        element.scrollTop === 0
      ) {
        readerRange = {
          ...range,
          startIndex: index,
          endIndex: Math.min(range.count - 1, index + rangeSize - 1),
        };
      } else {
        retainAnchor = anchor.rowKey;
      }
      if (isLiveStreamMessageKey(anchor.messageKey)) {
        retainAnchor = anchor.rowKey;
      }
    }
    const candidateKeys =
      anchor && this.ownsReader && isLiveStreamMessageKey(anchor.messageKey)
        ? (anchor.candidateRowKeys ?? [])
        : [];
    return extractTranscriptRange(readerRange, indexes, [
      this.focusedRowKey,
      retainAnchor,
      ...candidateKeys,
    ]);
  }

  get ownsReader(): boolean {
    const { offsetState, initialRange } = this.host;
    return (
      this.host.scrollElement !== null &&
      !initialRange.pending &&
      !offsetState.hasPendingCommand &&
      !this.host.followsEnd
    );
  }

  observe(row: HTMLElement): void {
    this.observer ??= new ResizeObserver(this.resized);
    this.observer.observe(row, { box: "border-box" });
  }

  unobserve(row: HTMLElement): void {
    this.observer?.unobserve(row);
  }

  private readonly resized = (entries: ResizeObserverEntry[]): void => {
    const element = this.host.scrollElement;
    if (!element?.clientHeight) {
      return;
    }
    const { virtualizer, offsetState, layout, initialRange } = this.host;
    if (!initialRange.pending) {
      offsetState.syncNativeOffset?.(true);
    }
    const command = offsetState.scrollCommand;
    const automaticEnd = command?.target === "end" && command.behavior === "auto";
    const following =
      !initialRange.pending &&
      !offsetState.pendingScrollOffset &&
      !offsetState.touchActive &&
      element.scrollTop > 0 &&
      (command ? automaticEnd : this.host.followsEnd);
    let resized = false;
    let streaming = false;
    const appeared = this.trackContent();
    for (const entry of entries) {
      const row = entry.target;
      const box = entry.borderBoxSize?.[0];
      if (!(row instanceof HTMLElement) || !(box ? box.inlineSize : row.offsetWidth)) {
        continue;
      }
      const height = box?.blockSize ?? row.offsetHeight;
      const previous = layout.rowHeights.get(row);
      layout.rowHeights.set(row, height);
      if (
        !following ||
        previous === height ||
        (previous === undefined && !automaticEnd) ||
        !inFlow(row)
      ) {
        continue;
      }
      const key = row.dataset.virtualRowKey ?? "";
      const index = initialRange.rowIndexes.get(key);
      if (index === undefined || virtualizer.elementsCache.get(key) !== row) {
        continue;
      }
      offsetState.measuringOffset = true;
      try {
        virtualizer.resizeItem(index, Math.max(height, layout.rowMinimum(index)));
      } finally {
        offsetState.measuringOffset = false;
      }
      resized = true;
      streaming ||= row.dataset.streamingRow === "true";
    }
    if (resized) {
      this.commitRange();
      if (!automaticEnd || command.offset !== undefined) {
        const before = element.scrollTop;
        this.scrollTo("end");
        if (streaming) {
          this.easeGrowth(element.scrollTop - before, appeared);
        }
      }
    }
    this.reconcile();
  };

  private growth?: Animation;
  private reveals: Animation[] = [];
  private readonly tails = new WeakMap<HTMLElement, HTMLElement | undefined>();

  private trackContent(): ReadonlySet<HTMLElement> {
    const appeared = new Set<HTMLElement>();
    for (const indicator of this.host.messageElements.workingIndicators) {
      const previous = this.tails.get(indicator);
      const current = contentAbove(indicator);
      this.tails.set(indicator, current);
      if (current && previous?.isConnected && previous !== current) {
        appeared.add(current);
      }
    }
    return appeared;
  }

  private easeGrowth(delta: number, appeared: ReadonlySet<Element>): void {
    const column = this.host.renderer.columnElement;
    if (
      !column ||
      delta < 8 ||
      resolveScrollBehavior() !== "smooth" ||
      !document.getSelection()?.isCollapsed
    ) {
      return;
    }
    const remaining =
      this.growth?.playState === "running"
        ? Number.parseFloat(getComputedStyle(column).top) || 0
        : 0;
    this.cancelGrowth();
    let offset = Math.min(120, remaining + delta * 0.85);
    const timing = { duration: 116, easing: "cubic-bezier(0.24, 0.48, 0.36, 1)" };
    const revealed: HTMLElement[] = [];
    for (const indicator of this.host.messageElements.workingIndicators) {
      const row = indicator.closest(".chat-virtual-row");
      if (!row || !indicator.matches(HELD_INDICATOR)) {
        continue;
      }
      // Held indicators stay inside their row. New content slides out from under them; anything
      // already visible moves only within the free space above its indicator.
      const above = this.tails.get(indicator);
      const added = above !== undefined && appeared.has(above);
      const edge = above
        ? above.getBoundingClientRect()[added ? "top" : "bottom"]
        : row.getBoundingClientRect().top;
      offset = Math.min(offset, Math.max(0, indicator.getBoundingClientRect().top - edge));
      if (added) {
        revealed.push(above);
      }
    }
    this.reveals = revealed.map((element) =>
      element.animate({ clipPath: [`inset(0 0 ${offset}px)`, "inset(0 0 0px)"] }, timing),
    );
    this.growth = column.animate({ "--chat-follow-offset": [`${offset}px`, "0px"] }, timing);
  }

  private cancelGrowth(): void {
    this.growth?.cancel();
    for (const reveal of this.reveals) {
      reveal.cancel();
    }
    this.reveals = [];
  }

  private overscrolled(): boolean {
    const element = this.host.scrollElement;
    return (
      element !== null &&
      (element.scrollTop < 0 || element.scrollTop > (maxTranscriptScrollOffset(element) ?? 0))
    );
  }

  private holdsNativeOffset(): boolean {
    const { nativeInputActive, inputAwaitingScroll, touchActive } = this.host.offsetState;
    return (
      (nativeInputActive && (this.host.virtualizer.isScrolling || !inputAwaitingScroll)) ||
      touchActive ||
      this.overscrolled()
    );
  }

  private logicalOffset(element: HTMLDivElement): number {
    return element.scrollTop + this.columnShift;
  }

  capture(): void {
    const element = this.host.scrollElement;
    if (!element?.clientHeight || (this.anchor?.pinned && this.ownsReader)) {
      return;
    }
    const top = element.getBoundingClientRect().top;
    const bottom = top + element.clientHeight;
    const { virtualizer } = this.host;
    const current = this.anchor?.rowKey
      ? virtualizer.elementsCache.get(this.anchor.rowKey)
      : undefined;
    const currentRect = painted(current) ? current.getBoundingClientRect() : undefined;
    const needsVisibleAnchor =
      !currentRect || currentRect.top >= bottom || currentRect.bottom <= top;
    const unanchored =
      !this.anchor ||
      !this.ownsReader ||
      Math.abs(this.logicalOffset(element) - this.anchor.logical) >= 2 * element.clientHeight;
    const rows = [...virtualizer.elementsCache.values()]
      .filter(
        (row) =>
          painted(row) &&
          element.contains(row) &&
          (unanchored ||
            row === current ||
            (needsVisibleAnchor && inFlow(row)) ||
            virtualizer.itemSizeCache.has(row.dataset.virtualRowKey ?? "") ||
            this.rowsMeasured([Number(row.dataset.index)])),
      )
      .toSorted((left, right) => Number(left.dataset.index) - Number(right.dataset.index));
    for (const line of [top + element.clientHeight / 3, top]) {
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (rect.top > line + 0.5 || rect.bottom <= line + 0.5) {
          continue;
        }
        const content = readingContent(row, line) ?? row;
        this.anchor = this.locate(content, row, top, element, line);
        return;
      }
    }
    let fallback: HTMLElement | undefined;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.top >= top && rect.top < bottom && rect.height > 0) {
        if (inFlow(row)) {
          fallback = row;
          break;
        }
        fallback ??= row;
      }
    }
    if (fallback) {
      this.anchor = { ...this.locate(fallback, fallback, top, element), awaitingReadingLine: true };
      return;
    }
    if (unanchored && rows.length) {
      this.anchor = null;
    }
  }

  pin(target: Element): void {
    const element = this.host.scrollElement;
    const row = target.closest<HTMLElement>(".chat-virtual-row");
    if (!element || !inFlow(row)) {
      return;
    }
    const viewport = element.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    if (!rect.height || rect.bottom <= viewport.top || rect.top >= viewport.bottom) {
      return;
    }
    this.anchor = { ...this.locate(row, row, viewport.top, element), pinned: "control" };
  }

  pinMessage(messageKey: string, rowKey: string | null, top: number): void {
    const element = this.host.scrollElement;
    this.anchor = {
      element: null,
      messageKey,
      nextKey: null,
      rowKey,
      index: undefined,
      firstMessageKey: undefined,
      messageOffset: 0,
      textOffset: null,
      targetRangeInset: 0,
      nextOffset: 0,
      rowOffset: 0,
      top,
      logical: element ? this.logicalOffset(element) : 0,
      pinned: "message",
    };
    this.queueReconcile();
  }

  remap(
    rows: ReadonlyMap<string, string>,
    rowKeys: readonly string[],
    projectedRows?: readonly TranscriptRow[],
  ): void {
    const anchor = this.anchor;
    const key =
      anchor?.messageKey ??
      (anchor?.rowKey && rowKeys.includes(anchor.rowKey) ? undefined : anchor?.nextKey);
    const rowKey = key ? rows.get(key) : undefined;
    if (anchor && rowKey) {
      anchor.rowKey = rowKey;
      return;
    }
    if (
      anchor &&
      projectedRows &&
      anchor.rowKey &&
      anchor.targetTextMatch &&
      isLiveStreamMessageKey(anchor.messageKey)
    ) {
      const baseTurnKey = turnKeyForRowKey(anchor.rowKey);
      const turnFragments = projectedRows.filter(
        (candidate) => turnKeyForRowKey(candidate.key) === baseTurnKey,
      );
      if (turnFragments.length > 1) {
        const expected = anchor.targetTextMatch;
        const ownerDocument = this.host.scrollElement?.ownerDocument ?? null;
        const matchedRowKeys = new Set<string>();
        for (const fragment of turnFragments) {
          for (const entry of projectedRowSavedMessages(fragment)) {
            if (
              entry.key.startsWith(EPHEMERAL_REASONING_PREFIX) ||
              isLiveStreamMessageKey(entry.key) ||
              anchor.knownRowMessageKeys?.has(entry.key)
            ) {
              continue;
            }
            const rawText = extractTextCached(entry.message);
            const normalized = normalizeMatchText(rawText);
            if (
              normalized.includes(expected) ||
              (rawText && markdownToPlainText(rawText, ownerDocument).includes(expected))
            ) {
              matchedRowKeys.add(fragment.key);
              break;
            }
          }
        }
        if (matchedRowKeys.size === 1) {
          const [resolvedRowKey] = matchedRowKeys;
          if (resolvedRowKey) {
            anchor.rowKey = resolvedRowKey;
            anchor.index = rowKeys.indexOf(resolvedRowKey);
            anchor.candidateRowKeys = undefined;
          }
        } else if (matchedRowKeys.size > 1) {
          anchor.candidateRowKeys = [...matchedRowKeys];
        }
      }
    }
  }

  release(preserveEnd = false): void {
    if (!preserveEnd) {
      this.cancelGrowth();
    }
    if (this.anchor) {
      this.anchor.pinned = false;
    }
  }

  private locate(
    target: Element,
    row: HTMLElement,
    edge: number,
    element: HTMLDivElement,
    readingLine = edge,
  ): Anchor {
    const top = target.getBoundingClientRect().top;
    const bubbles = this.bubbles(element);
    const bubble =
      target.closest<HTMLElement>("[data-message-id]") ??
      bubbles.find((candidate) => row.contains(candidate));
    const bubbleInRow = bubble && row.contains(bubble) ? bubble : undefined;
    const messageKey = bubbleInRow?.dataset.messageId ?? null;
    const textElement = bubbleInRow ? this.bubbleTextElement(bubbleInRow) : null;
    const textOffset =
      textElement && (textElement === target || textElement.contains(target))
        ? top - textElement.getBoundingClientRect().top
        : null;
    let targetTextMatch: string | undefined;
    let targetRangeInset = 0;
    let horizontalScrollLeft: number | undefined;
    let knownRowMessageKeys: Set<string> | undefined;
    if (this.ownsReader && isLiveStreamMessageKey(messageKey)) {
      const boundary = textElement ?? target;
      let captureRoot: Element = widenCodeCaptureRoot(target, boundary);
      let prefix = captureVisibleTextPrefix(
        captureRoot,
        MAX_ANCHOR_TEXT_CHARS,
        readingLine,
        boundary,
      );
      if (!prefix.text && readingLine > edge) {
        prefix = captureVisibleTextPrefix(captureRoot, MAX_ANCHOR_TEXT_CHARS, edge, boundary);
      }
      if (textElement) {
        while (!prefix.text && captureRoot !== textElement && captureRoot.parentElement) {
          captureRoot = captureRoot.parentElement;
          prefix = captureVisibleTextPrefix(
            captureRoot,
            MAX_ANCHOR_TEXT_CHARS,
            readingLine,
            textElement,
          );
          if (!prefix.text && readingLine > edge) {
            prefix = captureVisibleTextPrefix(
              captureRoot,
              MAX_ANCHOR_TEXT_CHARS,
              edge,
              textElement,
            );
          }
        }
      }
      targetTextMatch = prefix.text || undefined;
      if (targetTextMatch && prefix.firstRangeTop !== null) {
        targetRangeInset = prefix.firstRangeTop - top;
      }
      if (prefix.horizontalScrollLeft > 0) {
        horizontalScrollLeft = prefix.horizontalScrollLeft;
      }
      knownRowMessageKeys = new Set<string>();
      const baseTurnKey = row.dataset.virtualRowKey
        ? turnKeyForRowKey(row.dataset.virtualRowKey)
        : null;
      for (const candidate of bubbles) {
        const key = candidate.dataset.messageId;
        if (!key || key === messageKey) {
          continue;
        }
        const candidateRow = candidate.closest<HTMLElement>(".chat-virtual-row");
        const candidateRowKey = candidateRow?.dataset.virtualRowKey;
        if (
          row.contains(candidate) ||
          (baseTurnKey && candidateRowKey && turnKeyForRowKey(candidateRowKey) === baseTurnKey)
        ) {
          knownRowMessageKeys.add(key);
        }
      }
    }
    const next = bubbles.find(
      (candidate) =>
        !candidate.dataset.messageId?.startsWith(EPHEMERAL_REASONING_PREFIX) &&
        (target.compareDocumentPosition(candidate) &
          (Node.DOCUMENT_POSITION_FOLLOWING |
            Node.DOCUMENT_POSITION_CONTAINED_BY |
            Node.DOCUMENT_POSITION_CONTAINS)) ===
          Node.DOCUMENT_POSITION_FOLLOWING,
    );
    return {
      element: target,
      messageKey,
      nextKey: next?.dataset.messageId ?? null,
      nextOffset: next ? next.getBoundingClientRect().top - top : 0,
      rowKey: row.dataset.virtualRowKey ?? null,
      index: this.host.initialRange.rowIndexes.get(row.dataset.virtualRowKey ?? ""),
      firstMessageKey: this.host.searchReturn.firstMessageKey,
      messageOffset: bubble ? top - bubble.getBoundingClientRect().top : 0,
      textOffset,
      targetTextMatch,
      targetRangeInset,
      horizontalScrollLeft,
      knownRowMessageKeys,
      rowOffset: top - row.getBoundingClientRect().top,
      top: top - edge,
      logical: this.logicalOffset(element),
      pinned: false,
    };
  }

  private bubbles(element: HTMLDivElement): HTMLElement[] {
    return [...this.host.messageElements.elements.values()]
      .filter((bubble) => element.contains(bubble))
      .toSorted((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );
  }

  private bubble(element: HTMLDivElement, key: string): HTMLElement | undefined {
    for (const bubble of this.host.messageElements.elements.values()) {
      if (
        bubble.dataset.messageId === key &&
        element.contains(bubble) &&
        painted(bubble.closest(".chat-virtual-row"))
      ) {
        return bubble;
      }
    }
    return undefined;
  }

  private bubbleTextElement(bubble: HTMLElement): HTMLElement | null {
    const key = bubble.dataset.messageId;
    const registered = key ? this.host.messageElements.textElements?.get(key) : undefined;
    return registered && bubble.contains(registered) ? registered : null;
  }

  private bubbleAnchorTop(bubble: HTMLElement, anchor: Anchor): number {
    if (anchor.textOffset !== null) {
      const textElement = this.bubbleTextElement(bubble);
      if (textElement) {
        return textElement.getBoundingClientRect().top + anchor.textOffset;
      }
    }
    return bubble.getBoundingClientRect().top + anchor.messageOffset;
  }

  private resolveRetiredStreamBubble(
    anchor: Anchor,
    element: HTMLDivElement,
  ):
    | {
        bubble: HTMLElement;
        rangeTop: number;
        matchedElement: Element | null;
        horizontalScrollport: HTMLElement | null;
      }
    | undefined {
    const baseTurnKey = anchor.rowKey ? turnKeyForRowKey(anchor.rowKey) : null;
    if (!baseTurnKey) {
      return undefined;
    }
    const turnRows: HTMLElement[] = [];
    for (const [key, candidateRow] of this.host.virtualizer.elementsCache) {
      if (
        typeof key === "string" &&
        turnKeyForRowKey(key) === baseTurnKey &&
        painted(candidateRow) &&
        element.contains(candidateRow)
      ) {
        turnRows.push(candidateRow);
      }
    }
    if (turnRows.length === 0) {
      return undefined;
    }
    const candidates = this.bubbles(element).filter((bubble) => {
      const key = bubble.dataset.messageId;
      return (
        turnRows.some((turnRow) => turnRow.contains(bubble)) &&
        Boolean(key) &&
        !key!.startsWith(EPHEMERAL_REASONING_PREFIX) &&
        !isLiveStreamMessageKey(key)
      );
    });
    const added = anchor.knownRowMessageKeys
      ? candidates.filter((bubble) => !anchor.knownRowMessageKeys!.has(bubble.dataset.messageId!))
      : candidates;
    const expected = anchor.targetTextMatch;
    if (added.length === 0 || !expected) {
      return undefined;
    }
    const horizontalScrollLeft = anchor.horizontalScrollLeft ?? 0;
    let totalMatches = 0;
    let matched:
      | {
          bubble: HTMLElement;
          rangeTop: number;
          matchedElement: Element | null;
          horizontalScrollport: HTMLElement | null;
        }
      | undefined;
    for (const bubble of added) {
      const textElement = this.bubbleTextElement(bubble);
      if (!textElement) {
        continue;
      }
      const { count, firstTop, firstElement, firstHorizontalScrollport } = countTextRangeMatches(
        textElement,
        expected,
        horizontalScrollLeft,
      );
      if (count === 0) {
        continue;
      }
      totalMatches += count;
      if (totalMatches > 1) {
        return undefined;
      }
      if (firstTop !== null) {
        matched = {
          bubble,
          rangeTop: firstTop,
          matchedElement: firstElement,
          horizontalScrollport: firstHorizontalScrollport,
        };
      }
    }
    return totalMatches === 1 ? matched : undefined;
  }

  private resolve(anchor: Anchor, element: HTMLDivElement): number | null {
    const live = anchor.element;
    if (live?.isConnected && element.contains(live) && painted(live.closest(".chat-virtual-row"))) {
      return live.getBoundingClientRect().top + (anchor.elementOffset ?? 0);
    }
    if (anchor.messageKey) {
      const bubble = this.bubble(element, anchor.messageKey);
      if (bubble) {
        return this.bubbleAnchorTop(bubble, anchor);
      }
      if (isLiveStreamMessageKey(anchor.messageKey)) {
        const replacement = this.resolveRetiredStreamBubble(anchor, element);
        if (replacement) {
          const {
            bubble: replacementBubble,
            rangeTop,
            matchedElement,
            horizontalScrollport,
          } = replacement;
          if (horizontalScrollport && anchor.horizontalScrollLeft) {
            horizontalScrollport.scrollLeft = anchor.horizontalScrollLeft;
          }
          const resolvedTop = rangeTop - anchor.targetRangeInset;
          const replacementKey = replacementBubble.dataset.messageId ?? null;
          const replacementRow = replacementBubble.closest<HTMLElement>(".chat-virtual-row");
          const replacementRowKey = replacementRow?.dataset.virtualRowKey ?? null;
          if (replacementRow && replacementRowKey) {
            anchor.rowKey = replacementRowKey;
            anchor.index = this.host.initialRange.rowIndexes.get(replacementRowKey);
            anchor.rowOffset = resolvedTop - replacementRow.getBoundingClientRect().top;
          }
          const textElement = this.bubbleTextElement(replacementBubble);
          if (matchedElement && matchedElement.isConnected && element.contains(matchedElement)) {
            anchor.element = matchedElement;
            anchor.elementOffset = resolvedTop - matchedElement.getBoundingClientRect().top;
          }
          if (textElement) {
            anchor.textOffset = resolvedTop - textElement.getBoundingClientRect().top;
          }
          if (replacementKey) {
            anchor.messageKey = replacementKey;
            anchor.knownRowMessageKeys = undefined;
            anchor.targetTextMatch = undefined;
            anchor.targetRangeInset = 0;
            anchor.horizontalScrollLeft = undefined;
            anchor.candidateRowKeys = undefined;
          }
          return resolvedTop;
        }
      }
    }
    if (anchor.nextKey) {
      const nextBubble = this.bubble(element, anchor.nextKey);
      if (nextBubble) {
        return nextBubble.getBoundingClientRect().top - anchor.nextOffset;
      }
    }
    const row = anchor.rowKey ? this.host.virtualizer.elementsCache.get(anchor.rowKey) : undefined;
    return painted(row) ? row.getBoundingClientRect().top + anchor.rowOffset : null;
  }

  queueReconcile(): void {
    this.host.renderer.queueAfterCommit(this.reconcile);
  }

  readonly reconcile = (): void => {
    const element = this.host.scrollElement;
    if (!element?.clientHeight) {
      return;
    }
    if (!this.ownsReader) {
      if (!this.anchor?.pinned) {
        this.capture();
      }
      return;
    }
    const anchor = this.anchor;
    if (!anchor) {
      this.capture();
      return;
    }
    const actual = this.resolve(anchor, element);
    if (actual === null) {
      if (!anchor.pinned) {
        this.capture();
      }
      return;
    }
    const pinned = anchor.pinned;
    if (pinned === "message") {
      anchor.logical = this.logicalOffset(element);
      const bubble = anchor.messageKey ? this.bubble(element, anchor.messageKey) : undefined;
      if (bubble && anchor.top + bubble.getBoundingClientRect().height <= 0) {
        anchor.top = 0;
      }
    }
    anchor.pinned = false;
    const top = element.getBoundingClientRect().top;
    const expected = () => top + anchor.top - (this.logicalOffset(element) - anchor.logical);
    const measure = () => actual - expected();
    if (!pinned && Math.min(actual, expected()) - anchor.rowOffset >= top + element.clientHeight) {
      this.capture();
      return;
    }
    if (Math.abs(measure()) < 0.5) {
      if (
        !pinned &&
        ((anchor.awaitingReadingLine && this.host.layout.rowShift === 0) ||
          actual < top - 0.5 ||
          actual >= top + element.clientHeight)
      ) {
        this.capture();
      }
      return;
    }
    const max = this.columnShift ? null : maxTranscriptScrollOffset(element);
    if (max !== null && Math.abs(element.scrollTop - max) <= 1 && anchor.logical > max) {
      anchor.logical = max;
    }
    const drift = measure();
    if (Math.abs(drift) < 0.5) {
      return;
    }
    if (
      drift > 0 &&
      !pinned &&
      element.scrollTop === 0 &&
      !this.columnShift &&
      anchor.index !== undefined &&
      anchor.index === this.host.initialRange.rowIndexes.get(anchor.rowKey ?? "") &&
      anchor.firstMessageKey === this.host.searchReturn.firstMessageKey
    ) {
      this.capture();
      return;
    }
    const logical = this.logicalOffset(element);
    if (
      this.overscrolled() ||
      (this.holdsNativeOffset() && !(drift < 0 && element.scrollTop + drift <= 0))
    ) {
      this.columnShift += drift;
      this.syncColumn();
      this.syncVirtual();
    } else {
      const target = element.scrollTop + drift;
      this.syncVirtual();
      this.scrollTo(target);
    }
    const applied = this.logicalOffset(element) - logical;
    anchor.logical += applied;
    if (Math.abs(drift - applied) >= 1) {
      this.capture();
    }
  };

  syncVirtual(retire = false): void {
    const { virtualizer, layout } = this.host;
    const key = this.anchor?.rowKey;
    const row = key ? virtualizer.elementsCache.get(key) : undefined;
    const items = virtualizer.getVirtualItems();
    const item = items.find((candidate) => candidate.key === key);
    let first: HTMLElement | undefined;
    let firstItem: (typeof items)[number] | undefined;
    for (const candidate of items) {
      const element = virtualizer.elementsCache.get(candidate.key);
      if (inFlow(element)) {
        first = element;
        firstItem = candidate;
        break;
      }
    }
    if (!inFlow(row) || !item || !first || !firstItem) {
      if (retire) {
        this.shiftVirtual(-layout.rowShift);
      }
      return;
    }
    const unlanded =
      row.getBoundingClientRect().top -
      first.getBoundingClientRect().top -
      (item.start - firstItem.start);
    const shift = this.columnShift - unlanded - layout.rowShift;
    if (Math.abs(shift) >= 0.5) {
      this.shiftVirtual(shift);
    }
  }

  onScroll(): void {
    const offset = this.host.scrollElement?.scrollTop;
    const own =
      offset === this.writtenOffset || offset === this.host.offsetState.maintenanceScrollOffset;
    this.writtenOffset = null;
    this.reconcile();
    this.settle();
    if (!own) {
      this.capture();
    }
  }

  settle(force = false): void {
    const shift = this.columnShift;
    if (!shift) {
      return;
    }
    const element = this.host.scrollElement;
    const offset = element?.scrollTop ?? 0;
    const reachesStart = shift < 0 && offset + shift <= 0;
    if (!force && (this.overscrolled() || (this.holdsNativeOffset() && !reachesStart))) {
      if (
        !this.host.virtualizer.isScrolling &&
        !this.host.offsetState.touchActive &&
        this.settleFrame === null
      ) {
        this.settleFrame = requestAnimationFrame(() => {
          this.settleFrame = null;
          this.settle();
        });
      }
      return;
    }
    this.columnShift = 0;
    this.syncColumn();
    this.syncVirtual(true);
    if (shift < 0 || offset > 0 || !this.host.offsetState.inputTargetsStart) {
      this.scrollTo(offset + shift);
    }
  }

  reset(): void {
    this.cancelGrowth();
    this.growth = undefined;
    this.settle(true);
    this.shiftVirtual(-this.host.layout.rowShift);
    if (this.settleFrame !== null) {
      cancelAnimationFrame(this.settleFrame);
      this.settleFrame = null;
    }
    this.anchor = null;
  }

  private shiftVirtual(delta: number): void {
    if (!delta) {
      return;
    }
    const { virtualizer, layout } = this.host;
    layout.rowShift += delta;
    virtualizer.setOptions({
      ...virtualizer.options,
      scrollMargin: virtualizer.options.scrollMargin - delta,
    });
    this.commitRange();
  }

  private commitRange(minimum = 0): void {
    const content = this.host.contentElement;
    if (content) {
      this.host.layout.commitRange(
        content,
        Math.max(this.host.virtualizer.getTotalSize() + this.host.headerHeight, minimum),
      );
    }
  }

  private syncColumn(): void {
    const column = this.host.renderer.columnElement;
    const margin = this.columnShift ? `${-this.columnShift}px` : "";
    if (column && column.style.marginTop !== margin) {
      column.style.marginTop = margin;
    }
  }

  private scrollTo(target: number | "end"): void {
    const element = this.host.scrollElement;
    if (!element) {
      return;
    }
    const before = element.scrollTop;
    if (target !== "end" && target > (maxTranscriptScrollOffset(element) ?? 0)) {
      this.commitRange(target + element.clientHeight + this.host.layout.rowShift);
    }
    writeTranscriptScroll(element, target === "end" ? Number.MAX_SAFE_INTEGER : target, "instant");
    if (target === "end" && element.scrollTop === before) {
      return;
    }
    this.writtenOffset = element.scrollTop;
    this.host.offsetState.recordProgrammaticScroll?.(before, element.scrollTop, true);
    this.host.offsetState.syncNativeOffset?.(target === "end");
  }
}
