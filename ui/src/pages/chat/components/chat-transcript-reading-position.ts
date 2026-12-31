import type { Range, Virtualizer } from "@tanstack/virtual-core";
import type { MarkdownIt } from "markdown-it";
import {
  expandMarkdownCodeBlock,
  markdownCodeBlockLayout,
  setMarkdownCodeBlockJsonRaw,
  wrapMarkdownCodeBlock,
} from "../../../components/markdown-code-blocks.ts";
import { CODE_PREVIEW_LINE_COUNT } from "../../../components/markdown-code-highlight-chunks.ts";
import { parseMarkdownJson } from "../../../components/markdown-json.ts";
import { createMarkdownParser } from "../../../components/markdown-parser.ts";
import { MARKDOWN_PARSE_LIMIT } from "../../../components/markdown-render-options.ts";
import { markdownVisibleTexts } from "../../../components/markdown-visible-text.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import {
  maxTranscriptScrollOffset,
  stickTranscriptBlock,
  transcriptRowLayoutHeight,
  transcriptViewportTop,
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
  measureMountedRows(): void;
  readonly renderer: Pick<
    ChatTranscriptRenderer,
    "columnElement" | "layerElement" | "queueAfterCommit"
  >;
  readonly messageElements: {
    readonly elements: ReadonlyMap<string, HTMLElement>;
    readonly textElements?: ReadonlyMap<string, HTMLElement>;
    readonly workingIndicators: ReadonlySet<HTMLElement>;
  };
  readonly initialRange: {
    readonly pending: boolean;
    readonly rowIndexes: ReadonlyMap<string, number>;
  };
  refreshCandidateRange?(): void;
  readonly searchReturn: { readonly firstMessageKey: string | undefined };
  readonly headerHeight: number;
  readonly scrollElement: HTMLDivElement | null;
  readonly contentElement: HTMLDivElement | null;
  readonly followsEnd: boolean;
};

type JsonStringState = boolean | "unknown";
type CollapsedSummaryKind = "json" | "markdown";

type CodeBlockSignature = {
  lang: string;
  totalChars: number;
  h1: number;
  h2: number;
  anchorCharOffset?: number;
  fenceOccurrenceIndex?: number;
  isBareJson?: boolean;
};

type CodeNodeOffsetEntry = {
  base: number;
  crOffsets: number[] | null;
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
  targetRawTextMatch?: string;
  startsInsideJsonString?: JsonStringState;
  liveJsonSource?: boolean;
  liveBubbleElement?: HTMLElement;
  targetRangeInset: number;
  horizontalScrollLeft?: number;
  collapsedSummaryKind?: CollapsedSummaryKind;
  codeBlockExpanded?: boolean;
  codeBlockWrapped?: boolean;
  codeBlockJsonRaw?: boolean;
  codeBlockSourceSignature?: CodeBlockSignature | null;
  codeBlockSourceViewport?: Element;
  codeBlockSourceAnchorNode?: Text;
  codeBlockSourceAnchorOffset?: number;
  codeBlockSourceAnchorTailChars?: number;
  codeBlockSourceAnchorSample?: string;
  codeBlockSourceLineIndex?: number;
  codeBlockSourceAnchorTopOffset?: number;
  codeBlockSourceAnchorLeftOffset?: number;
  sourceTextElement?: HTMLElement;
  sourceAnchorNode?: Text;
  sourceAnchorOffset?: number;
  sourceOccurrenceIndex?: number | null;
  sourceSegmentText?: string | null;
  sourceSegmentOrdinal?: number;
  codeSignatureCache?: Map<Element, CodeBlockSignature | undefined>;
  codePrefixSignatureCache?: Map<Element, CodeBlockSignature | undefined>;
  fragmentCodeFenceBaseOffsets?: ReadonlyMap<string, number>;
  ambiguousSplitTurn?: boolean;
  candidateRowKeys?: readonly string[];
  pendingCandidateRowKeys?: string[];
  matchedVisibleRowKey?: string;
  matchedPrefixRowKey?: string;
  prefixMatchAmbiguous?: boolean;
  evaluatedMissViewportWidth?: number;
  evaluatedNonMatchingExactKeys?: Set<string>;
  evaluatedNonMatchingPrefixKeys?: Set<string>;
  cachedBubbleCodeViewports?: WeakMap<HTMLElement, { childCount: number; viewports: Element[] }>;
  evaluatedProjectedRows?: readonly TranscriptRow[];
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
const MAX_SPLIT_TURN_CANDIDATE_ROWS = 4;
const MAX_LINE_REWIND_STEPS = 16;
const MAX_JSON_QUOTE_SCAN_CHARS = 4096;

function isLiveStreamMessageKey(key: string | null | undefined): boolean {
  return Boolean(key && LIVE_STREAM_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function turnKeyForRowKey(rowKey: string): string {
  const partIndex = rowKey.indexOf(TURN_PART_MARKER);
  return partIndex >= 0 ? rowKey.slice(0, partIndex) : rowKey;
}

const MARKDOWN_CONTROL_SELECTOR =
  ".code-block-header, .code-block-actions, .code-block-expand, .code-block-json-modes, .code-block-copy, .code-block-wrap, .code-block-json-mode, .markdown-table__actions";

function isMarkdownControlElement(el: Element | null): boolean {
  return Boolean(el?.closest(MARKDOWN_CONTROL_SELECTOR));
}

function isRenderedElement(el: Element | null, cache: Map<Element, boolean>): boolean {
  if (!el) {
    return false;
  }
  const cached = cache.get(el);
  if (cached !== undefined) {
    return cached;
  }
  if (isMarkdownControlElement(el)) {
    cache.set(el, false);
    return false;
  }
  let current: Element | null = el;
  let hasRect = false;
  while (current) {
    if (current.hasAttribute("hidden")) {
      cache.set(el, false);
      return false;
    }
    const parent: Element | null = current.parentElement;
    if (parent instanceof HTMLDetailsElement && !parent.open && current.tagName !== "SUMMARY") {
      cache.set(el, false);
      return false;
    }
    if (!hasRect) {
      if (current.getClientRects().length > 0) {
        if (getComputedStyle(current).visibility === "hidden") {
          cache.set(el, false);
          return false;
        }
        hasRect = true;
      } else if (getComputedStyle(current).display !== "contents") {
        cache.set(el, false);
        return false;
      }
    }
    current = parent;
  }
  cache.set(el, hasRect);
  return hasRect;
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

function countNonCrChars(value: string, limit: number): number {
  let count = 0;
  const end = Math.min(limit, value.length);
  for (let i = 0; i < end; i++) {
    if (value.charCodeAt(i) !== 13) {
      count += 1;
    }
  }
  return count;
}

function findCodeOffsetByTopOffset(
  viewport: Element,
  needle: string,
  targetTopOffset: number,
  targetLeftOffset?: number,
): number | undefined {
  if (!needle || !viewport.isConnected) {
    return undefined;
  }
  const viewportRect = viewport.getBoundingClientRect();
  const range = viewport.ownerDocument.createRange();

  const scoreBand = (
    bandNodes: readonly { node: Text; baseOffset: number; startIdx: number; endIdx: number }[],
    pivotCharOffset?: number,
  ): number | undefined => {
    let text = "";
    const map: Array<{ node: Text; offset: number; charOffset: number }> = [];
    for (const entry of bandNodes) {
      const value = entry.node.nodeValue ?? "";
      let charOffset = entry.baseOffset + countNonCrChars(value, entry.startIdx);
      for (let i = entry.startIdx; i < entry.endIdx; i++) {
        if (value.charCodeAt(i) === 13) {
          continue;
        }
        text += value.charAt(i);
        map.push({ node: entry.node, offset: i, charOffset });
        charOffset += 1;
      }
    }
    const matches: number[] = [];
    let searchFrom = 0;
    while (searchFrom <= text.length - needle.length) {
      const start = text.indexOf(needle, searchFrom);
      if (start < 0) {
        break;
      }
      matches.push(start);
      searchFrom = start + 1;
    }
    if (matches.length === 0) {
      return undefined;
    }
    // Order candidate matches outward from pivotCharOffset so densely repeated tokens before the
    // visible reading point never crowd out the actual target hit within the 8-hit layout budget.
    let orderedMatches: number[];
    if (pivotCharOffset !== undefined && matches.length > 8) {
      let pLo = 0;
      let pHi = matches.length - 1;
      while (pLo < pHi) {
        const pMid = (pLo + pHi) >> 1;
        const pos = map[matches[pMid]!];
        if (pos && pos.charOffset < pivotCharOffset) {
          pLo = pMid + 1;
        } else {
          pHi = pMid;
        }
      }
      orderedMatches = [];
      let right = pLo;
      let left = pLo - 1;
      while (orderedMatches.length < 8 && (left >= 0 || right < matches.length)) {
        const rightDist =
          right < matches.length
            ? Math.abs((map[matches[right]!]?.charOffset ?? 0) - pivotCharOffset)
            : Number.POSITIVE_INFINITY;
        const leftDist =
          left >= 0
            ? Math.abs((map[matches[left]!]?.charOffset ?? 0) - pivotCharOffset)
            : Number.POSITIVE_INFINITY;
        if (rightDist <= leftDist) {
          orderedMatches.push(matches[right]!);
          right += 1;
        } else {
          orderedMatches.push(matches[left]!);
          left -= 1;
        }
      }
    } else {
      orderedMatches = matches.slice(0, 8);
    }
    let bestScore = Number.POSITIVE_INFINITY;
    let bestOffset: number | undefined;
    let tied = false;
    for (const start of orderedMatches) {
      const startPos = map[start];
      const endPos = map[start + needle.length - 1];
      if (!startPos || !endPos) {
        continue;
      }
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(endPos.node, endPos.offset + 1);
      const rect =
        Array.from(range.getClientRects()).find((r) => r.height > 0 || r.width > 0) ??
        range.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) {
        continue;
      }
      const topOffset = rect.top - viewportRect.top + viewport.scrollTop;
      const topDelta = Math.abs(topOffset - targetTopOffset);
      if (topDelta > 12) {
        continue;
      }
      const leftOffset = rect.left - viewportRect.left + viewport.scrollLeft;
      const leftDelta =
        targetLeftOffset !== undefined ? Math.abs(leftOffset - targetLeftOffset) : 0;
      if (targetLeftOffset !== undefined && leftDelta > 16) {
        continue;
      }
      const score = topDelta + leftDelta;
      if (score < bestScore - 1) {
        bestScore = score;
        bestOffset = startPos.charOffset;
        tied = false;
      } else if (Math.abs(score - bestScore) <= 1) {
        tied = true;
      }
    }
    return !tied && bestOffset !== undefined ? bestOffset : undefined;
  };

  // Collect Text nodes and their non-\r base offsets in a single layout-free DOM walk.
  const walker = viewport.ownerDocument.createTreeWalker(viewport, NodeFilter.SHOW_TEXT);
  const nodes: Array<{ node: Text; baseOffset: number; len: number }> = [];
  let total = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    const value = current.nodeValue ?? "";
    if (!value) {
      continue;
    }
    nodes.push({ node: current, baseOffset: total, len: value.length });
    total += countNonCrChars(value, value.length);
  }
  if (nodes.length === 0) {
    return undefined;
  }

  // O(1) fast path: hit-test the exact live coordinate with caretRangeFromPoint when onscreen.
  const clientY = viewportRect.top + targetTopOffset - viewport.scrollTop + 4;
  const clientX =
    targetLeftOffset !== undefined
      ? viewportRect.left + targetLeftOffset - viewport.scrollLeft + 2
      : viewportRect.left + 8;
  if (
    typeof viewport.ownerDocument.caretRangeFromPoint === "function" &&
    clientY >= viewportRect.top - 2 &&
    clientY <= viewportRect.bottom + 2 &&
    clientX >= viewportRect.left - 2 &&
    clientX <= viewportRect.right + 2
  ) {
    const caret = viewport.ownerDocument.caretRangeFromPoint(clientX, clientY);
    const caretNode = caret?.startContainer ?? null;
    if (caretNode instanceof Text && viewport.contains(caretNode)) {
      const hitIdx = nodes.findIndex((entry) => entry.node === caretNode);
      if (hitIdx >= 0) {
        const caretOffset = caret?.startOffset ?? 0;
        const margin = needle.length + 64;
        const band: Array<{ node: Text; baseOffset: number; startIdx: number; endIdx: number }> =
          [];
        let startNodeIdx = hitIdx;
        while (startNodeIdx > 0 && hitIdx - startNodeIdx < 4) {
          const prevValue = nodes[startNodeIdx - 1]!.node.nodeValue ?? "";
          if (prevValue.includes("\n")) {
            break;
          }
          startNodeIdx -= 1;
        }
        let afterChars = nodes[hitIdx]!.len;
        let endNodeIdx = hitIdx;
        while (endNodeIdx + 1 < nodes.length && afterChars < margin && endNodeIdx - hitIdx < 24) {
          endNodeIdx += 1;
          afterChars += nodes[endNodeIdx]!.len;
        }
        for (let i = startNodeIdx; i <= endNodeIdx; i++) {
          const entry = nodes[i]!;
          const s = i === hitIdx && startNodeIdx === hitIdx ? Math.max(0, caretOffset - margin) : 0;
          const e =
            i === hitIdx && endNodeIdx === hitIdx
              ? Math.min(entry.len, caretOffset + margin)
              : entry.len;
          band.push({ node: entry.node, baseOffset: entry.baseOffset, startIdx: s, endIdx: e });
        }
        const hitEntry = nodes[hitIdx]!;
        const fastPivot =
          hitEntry.baseOffset + countNonCrChars(hitEntry.node.nodeValue ?? "", caretOffset);
        const fastMatch = scoreBand(band, fastPivot);
        if (fastMatch !== undefined) {
          return fastMatch;
        }
      }
    }
  }

  // O(log N) 2D binary search over Text nodes in reading order (vertical, then horizontal)
  // so both 1,000-line fences and single-line 500-token unwrapped fences do strictly O(log N) layout reads.
  const isRtl = getComputedStyle(viewport).direction === "rtl";
  const measureNodeBox = (
    idx: number,
  ): { top: number; bottom: number; left: number; right: number } => {
    range.selectNodeContents(nodes[idx]!.node);
    const r = range.getBoundingClientRect();
    return {
      top: r.top - viewportRect.top + viewport.scrollTop,
      bottom: r.bottom - viewportRect.top + viewport.scrollTop,
      left: r.left - viewportRect.left + viewport.scrollLeft,
      right: r.right - viewportRect.left + viewport.scrollLeft,
    };
  };
  let lo = 0;
  let hi = nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const b = measureNodeBox(mid);
    const verticallyBefore = b.bottom <= targetTopOffset + 2;
    const horizontallyBefore =
      targetLeftOffset !== undefined &&
      b.top <= targetTopOffset + 12 &&
      (isRtl ? b.left > targetLeftOffset + 16 : b.right < targetLeftOffset - 16);
    if (verticallyBefore || horizontallyBefore) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  // Collect only a bounded local character window starting at `lo`'s line (zero linear geometry sweep!).
  let startNodeIdx = lo;
  while (startNodeIdx > 0 && lo - startNodeIdx < 4) {
    const prevValue = nodes[startNodeIdx - 1]!.node.nodeValue ?? "";
    if (prevValue.includes("\n")) {
      break;
    }
    startNodeIdx -= 1;
  }
  const afterMargin = needle.length + 64;
  let endNodeIdx = lo;
  let afterChars = nodes[lo]!.len;
  while (endNodeIdx + 1 < nodes.length && afterChars < afterMargin && endNodeIdx - lo < 24) {
    endNodeIdx += 1;
    afterChars += nodes[endNodeIdx]!.len;
  }
  const band: Array<{ node: Text; baseOffset: number; startIdx: number; endIdx: number }> = [];
  let pivotCharOffset = nodes[lo]!.baseOffset;
  for (let i = startNodeIdx; i <= endNodeIdx; i++) {
    const entry = nodes[i]!;
    if (i < lo && entry.len > needle.length) {
      // Preceding node is strictly before (targetTopOffset, targetLeftOffset); only keep its trailing
      // slice in case the match starts right before `lo`, without running a character binary search.
      band.push({
        node: entry.node,
        baseOffset: entry.baseOffset,
        startIdx: entry.len - needle.length,
        endIdx: entry.len,
      });
      continue;
    }
    if (i > lo && entry.len > afterMargin) {
      // Following node only needs enough leading chars to complete a match starting in `lo`.
      band.push({
        node: entry.node,
        baseOffset: entry.baseOffset,
        startIdx: 0,
        endIdx: afterMargin,
      });
      continue;
    }
    if (i === lo && entry.len > 1) {
      const b = measureNodeBox(i);
      if (b.bottom - b.top > 24 || b.right - b.left > 240) {
        let cLo = 0;
        let cHi = entry.len - 1;
        while (cLo < cHi) {
          const cMid = (cLo + cHi) >> 1;
          range.setStart(entry.node, cMid);
          range.setEnd(entry.node, Math.min(entry.len, cMid + 1));
          const r = range.getBoundingClientRect();
          const midBottom = r.bottom - viewportRect.top + viewport.scrollTop;
          const midTop = r.top - viewportRect.top + viewport.scrollTop;
          const midLeft = r.left - viewportRect.left + viewport.scrollLeft;
          const midRight = r.right - viewportRect.left + viewport.scrollLeft;
          const cVertBefore = midBottom <= targetTopOffset + 2;
          const cHorizBefore =
            targetLeftOffset !== undefined &&
            midTop <= targetTopOffset + 12 &&
            (isRtl ? midLeft > targetLeftOffset + 16 : midRight < targetLeftOffset - 16);
          if (cVertBefore || cHorizBefore) {
            cLo = cMid + 1;
          } else {
            cHi = cMid;
          }
        }
        pivotCharOffset = entry.baseOffset + countNonCrChars(entry.node.nodeValue ?? "", cLo);
        const margin = Math.max(256, needle.length + 128);
        band.push({
          node: entry.node,
          baseOffset: entry.baseOffset,
          startIdx: Math.max(0, cLo - margin),
          endIdx: Math.min(entry.len, cLo + margin),
        });
        continue;
      }
    }
    band.push({ node: entry.node, baseOffset: entry.baseOffset, startIdx: 0, endIdx: entry.len });
  }
  return scoreBand(band, pivotCharOffset);
}

function readCodeBlockSignature(
  viewport: Element | null,
  cache?: Map<Element, CodeBlockSignature | undefined>,
  maxChars?: number,
  anchorNode?: Text,
  anchorOffset?: number,
  anchorTailChars?: number,
  anchorSample?: string,
  anchorLineIndex?: number,
  anchorTextMatch?: string,
  anchorTopOffset?: number,
  anchorLeftOffset?: number,
): CodeBlockSignature | undefined {
  if (!viewport) {
    return undefined;
  }
  if (cache?.has(viewport)) {
    return cache.get(viewport);
  }
  const code = viewport.firstElementChild?.firstElementChild;
  const lang =
    code instanceof HTMLElement
      ? (Array.from(code.classList).find((cls) => cls.startsWith("language-")) ?? "")
      : "";
  const walker = viewport.ownerDocument.createTreeWalker(viewport, NodeFilter.SHOW_TEXT);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let totalChars = 0;
  let anchorCharOffset: number | undefined;
  let currentLine = 0;
  let targetLineStartChar: number | undefined;
  let targetLineRaw = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text)) {
      continue;
    }
    const value = node.nodeValue ?? "";
    if (anchorNode && node === anchorNode && anchorOffset !== undefined) {
      let resolvedGlobalOffset: number | undefined;
      if (anchorTailChars !== undefined) {
        const tailBasedOffset = value.length - anchorTailChars;
        if (
          tailBasedOffset >= 0 &&
          tailBasedOffset <= value.length &&
          (!anchorSample || value.startsWith(anchorSample, tailBasedOffset))
        ) {
          resolvedGlobalOffset = totalChars + countNonCrChars(value, tailBasedOffset);
        } else if (tailBasedOffset < 0) {
          const globalFromTail =
            totalChars + countNonCrChars(value, value.length) - anchorTailChars;
          if (globalFromTail >= 0) {
            resolvedGlobalOffset = globalFromTail;
          }
        }
      }
      anchorCharOffset = resolvedGlobalOffset ?? totalChars + countNonCrChars(value, anchorOffset);
    }
    for (let i = 0; i < value.length; i++) {
      const cp = value.charCodeAt(i);
      if (cp === 13) {
        continue;
      }
      if (anchorLineIndex !== undefined && currentLine === anchorLineIndex) {
        if (targetLineStartChar === undefined) {
          targetLineStartChar = totalChars;
        }
        if (cp !== 10) {
          targetLineRaw += value.charAt(i);
        }
      }
      h1 = Math.imul(h1 ^ cp, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ cp, 0x85ebca6b) >>> 0;
      totalChars += 1;
      if (cp === 10) {
        currentLine += 1;
      }
      if (maxChars !== undefined && totalChars >= maxChars) {
        break;
      }
    }
    if (maxChars !== undefined && totalChars >= maxChars) {
      break;
    }
  }
  if (anchorCharOffset === undefined && anchorTopOffset !== undefined && anchorTextMatch) {
    anchorCharOffset = findCodeOffsetByTopOffset(
      viewport,
      anchorTextMatch,
      anchorTopOffset,
      anchorLeftOffset,
    );
  }
  if (anchorCharOffset === undefined && targetLineStartChar !== undefined && anchorTextMatch) {
    const idx = targetLineRaw.indexOf(anchorTextMatch);
    if (idx >= 0 && !targetLineRaw.includes(anchorTextMatch, idx + 1)) {
      anchorCharOffset = targetLineStartChar + idx;
    }
  }
  const signature = totalChars === 0 ? undefined : { lang, totalChars, h1, h2, anchorCharOffset };
  cache?.set(viewport, signature);
  return signature;
}

function countLessThan(sorted: readonly number[], limit: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < limit) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function currentCodeBlockCharOffset(
  viewport: Element,
  targetNode: Text,
  targetOffset: number,
  passNodeOffsets?: Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>,
): number | undefined {
  let map = passNodeOffsets?.get(viewport);
  if (!map) {
    map = new WeakMap<Text, CodeNodeOffsetEntry>();
    const walker = viewport.ownerDocument.createTreeWalker(viewport, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node instanceof Text)) {
        continue;
      }
      const value = node.nodeValue ?? "";
      let crOffsets: number[] | null = null;
      for (let i = 0; i < value.length; i++) {
        if (value.charCodeAt(i) === 13) {
          crOffsets ??= [];
          crOffsets.push(i);
        }
      }
      map.set(node, { base: offset, crOffsets });
      offset += value.length - (crOffsets?.length ?? 0);
    }
    passNodeOffsets?.set(viewport, map);
  }
  const entry = map.get(targetNode);
  if (!entry) {
    return undefined;
  }
  const crBefore = entry.crOffsets ? countLessThan(entry.crOffsets, targetOffset) : 0;
  return entry.base + targetOffset - crBefore;
}

function codeBlockSignatureMatches(
  viewport: Element,
  expected: CodeBlockSignature,
  cache?: Map<Element, CodeBlockSignature | undefined>,
  allowExtension = false,
  prefixCache?: Map<Element, CodeBlockSignature | undefined>,
  startNode?: Text,
  startOffset?: number,
  passNodeOffsets?: Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>,
  seenMatchingFences?: Map<Element, number>,
): boolean {
  const actual = readCodeBlockSignature(viewport, cache);
  if (!actual || actual.lang !== expected.lang) {
    return false;
  }
  let matchedSignature = false;
  if (
    actual.totalChars === expected.totalChars &&
    actual.h1 === expected.h1 &&
    actual.h2 === expected.h2
  ) {
    matchedSignature = true;
  } else if (allowExtension && actual.totalChars > expected.totalChars) {
    const prefix = readCodeBlockSignature(viewport, prefixCache, expected.totalChars);
    matchedSignature =
      prefix !== undefined &&
      prefix.totalChars === expected.totalChars &&
      prefix.h1 === expected.h1 &&
      prefix.h2 === expected.h2;
  }
  if (!matchedSignature) {
    return false;
  }
  if (expected.fenceOccurrenceIndex !== undefined && seenMatchingFences) {
    const fenceIdx = seenMatchingFences.get(viewport);
    if (fenceIdx === undefined || fenceIdx !== expected.fenceOccurrenceIndex) {
      return false;
    }
  }
  if (
    expected.anchorCharOffset !== undefined &&
    startNode !== undefined &&
    startOffset !== undefined
  ) {
    const actualCharOffset = currentCodeBlockCharOffset(
      viewport,
      startNode,
      startOffset,
      passNodeOffsets,
    );
    if (actualCharOffset !== expected.anchorCharOffset) {
      return false;
    }
  }
  return true;
}

function isBareJsonCodeViewport(viewport: Element): boolean {
  return Boolean(viewport.closest(".code-block-wrapper--bare-json"));
}

function countPriorMatchingCodeViewports(
  targetViewport: Element,
  earlierTextElements?: readonly Element[],
): number {
  const targetIsBareJson = isBareJsonCodeViewport(targetViewport);
  let count = 0;
  const checkRoot = (root: Element, stopAtTarget: boolean) => {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (!(current instanceof Element)) {
        continue;
      }
      if (stopAtTarget && current === targetViewport) {
        return;
      }
      if (
        current.classList.contains("code-block-viewport") &&
        (targetIsBareJson || !isBareJsonCodeViewport(current))
      ) {
        count += 1;
      }
    }
  };
  if (earlierTextElements) {
    for (const el of earlierTextElements) {
      checkRoot(el, false);
    }
  }
  const containingText = targetViewport.closest(".chat-text");
  if (containingText) {
    checkRoot(containingText, true);
  }
  return count;
}

function mapCodeViewportOrdinals(
  root: HTMLElement,
  baseOrdinal: number,
  out: Map<Element, number>,
  includeBareJson: boolean,
  cache?: WeakMap<HTMLElement, { childCount: number; viewports: Element[] }>,
): number {
  const childCount = root.childElementCount;
  const cached = cache?.get(root);
  let viewports: Element[];
  if (cached && cached.childCount === childCount) {
    viewports = cached.viewports;
  } else {
    viewports = [];
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (
        current instanceof Element &&
        current.classList.contains("code-block-viewport") &&
        (includeBareJson || !isBareJsonCodeViewport(current))
      ) {
        viewports.push(current);
      }
    }
    cache?.set(root, { childCount, viewports });
  }
  let next = baseOrdinal;
  for (const vp of viewports) {
    out.set(vp, next);
    next += 1;
  }
  return next;
}

function messageRendersOrderedMedia(message: unknown): boolean {
  const preparation = prepareChatMessageRender(message);
  if (normalizeRoleForGrouping(preparation.normalizedMessage.role) !== "assistant") {
    return false;
  }
  const projection = projectMessageMedia(
    preparation.message,
    preparation.normalizedMessage.content,
  );
  return projection.orderedContent.some((item) => item.type !== "text");
}

function countCodeFencesInRawMessage(message: unknown, rawText: string): number {
  if (!rawText) {
    return 0;
  }
  if (!messageRendersOrderedMedia(message) && parseMarkdownJson(rawText)) {
    return 0;
  }
  if (rawText.length > MARKDOWN_PARSE_LIMIT) {
    return 0;
  }
  prefilterMarkdownParser ??= createMarkdownParser();
  const tokens = prefilterMarkdownParser.parse(rawText, {});
  let count = 0;
  for (const token of tokens) {
    if (token.type === "fence" || token.type === "code_block") {
      count += 1;
    }
  }
  return count;
}

function resolveAnchorCodeBlockSourceSignature(
  anchor: Anchor,
  earlierTextElements?: readonly Element[],
): CodeBlockSignature | undefined {
  if (anchor.codeBlockSourceSignature !== undefined) {
    return anchor.codeBlockSourceSignature ?? undefined;
  }
  const viewport = anchor.codeBlockSourceViewport;
  if (!viewport) {
    return undefined;
  }
  const anchorNode = anchor.codeBlockSourceAnchorNode;
  const anchorOffset = anchor.codeBlockSourceAnchorOffset;
  const anchorTailChars = anchor.codeBlockSourceAnchorTailChars;
  const anchorSample = anchor.codeBlockSourceAnchorSample;
  const anchorLineIndex = anchor.codeBlockSourceLineIndex;
  const anchorTopOffset = anchor.codeBlockSourceAnchorTopOffset;
  const anchorLeftOffset = anchor.codeBlockSourceAnchorLeftOffset;
  const anchorTextMatch = anchor.targetRawTextMatch ?? anchor.targetTextMatch;
  anchor.codeBlockSourceViewport = undefined;
  anchor.codeBlockSourceAnchorNode = undefined;
  anchor.codeBlockSourceAnchorOffset = undefined;
  anchor.codeBlockSourceAnchorTailChars = undefined;
  anchor.codeBlockSourceAnchorSample = undefined;
  anchor.codeBlockSourceLineIndex = undefined;
  anchor.codeBlockSourceAnchorTopOffset = undefined;
  anchor.codeBlockSourceAnchorLeftOffset = undefined;
  const signature =
    readCodeBlockSignature(
      viewport,
      undefined,
      undefined,
      anchorNode,
      anchorOffset,
      anchorTailChars,
      anchorSample,
      anchorLineIndex,
      anchorTextMatch,
      anchorTopOffset,
      anchorLeftOffset,
    ) ?? null;
  if (signature) {
    signature.isBareJson = isBareJsonCodeViewport(viewport);
    signature.fenceOccurrenceIndex = countPriorMatchingCodeViewports(viewport, earlierTextElements);
  }
  anchor.codeBlockSourceSignature = signature;
  return signature ?? undefined;
}

function isDetachedEligibleTextParent(parent: Element | null, boundary: Element): boolean {
  if (!parent || parent.closest(MARKDOWN_CONTROL_SELECTOR)) {
    return false;
  }
  let current: Element | null = parent;
  while (current && current !== boundary) {
    if (current instanceof HTMLElement && (current.hidden || current.style.display === "none")) {
      return false;
    }
    const p: Element | null = current.parentElement;
    if (p instanceof HTMLDetailsElement && !p.open && current.tagName !== "SUMMARY") {
      return false;
    }
    if (current.classList.contains("code-block-viewport")) {
      const wrapper = current.closest(".code-block-wrapper--json");
      if (wrapper && !wrapper.classList.contains("is-json-raw")) {
        return false;
      }
    }
    if (current.classList.contains("code-block-json-tree")) {
      const wrapper = current.closest(".code-block-wrapper--json");
      if (wrapper && wrapper.classList.contains("is-json-raw")) {
        return false;
      }
    }
    current = p;
  }
  return true;
}

function normalizeDetachedEligibleText(root: Element): string {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let normalized = "";
  let inWhitespace = true;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    if (!isDetachedEligibleTextParent(current.parentElement, root)) {
      continue;
    }
    const value = current.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      const ch = value.charAt(i);
      if (/\s/.test(ch)) {
        if (!inWhitespace) {
          normalized += " ";
          inWhitespace = true;
        }
      } else {
        normalized += ch;
        inWhitespace = false;
      }
    }
  }
  return normalized.trim();
}

function resolveAnchorSourceOccurrenceIndex(
  anchor: Anchor,
  needle: string,
  siblingLiveTextElements?: { earlier: readonly Element[]; hasLater: boolean },
):
  | {
      occurrenceIndex: number;
      segmentText: string;
      segmentOrdinal: number;
    }
  | undefined {
  if (anchor.sourceOccurrenceIndex !== undefined) {
    return anchor.sourceOccurrenceIndex !== null && anchor.sourceSegmentText
      ? {
          occurrenceIndex: anchor.sourceOccurrenceIndex,
          segmentText: anchor.sourceSegmentText,
          segmentOrdinal: anchor.sourceSegmentOrdinal ?? 0,
        }
      : undefined;
  }
  const sourceTextElement = anchor.sourceTextElement;
  const sourceAnchorNode = anchor.sourceAnchorNode;
  const sourceAnchorOffset = anchor.sourceAnchorOffset;
  anchor.sourceTextElement = undefined;
  anchor.sourceAnchorNode = undefined;
  anchor.sourceAnchorOffset = undefined;
  if (!sourceTextElement || !sourceAnchorNode || sourceAnchorOffset === undefined || !needle) {
    anchor.sourceOccurrenceIndex = null;
    anchor.sourceSegmentText = null;
    return undefined;
  }
  const walker = sourceTextElement.ownerDocument.createTreeWalker(
    sourceTextElement,
    NodeFilter.SHOW_TEXT,
  );
  let normalized = "";
  const map: Array<{ node: Text; offset: number; collapsedClipped: boolean }> = [];
  let inWhitespace = true;
  let collapsedViewport: Element | null = null;
  let collapsedLineCount = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    const parent = current.parentElement;
    if (!isDetachedEligibleTextParent(parent, sourceTextElement)) {
      continue;
    }
    const codeViewport = parent?.closest(".code-block-viewport") ?? null;
    const isCollapsedCode =
      codeViewport !== null &&
      Boolean(codeViewport.closest(".code-block-wrapper.is-collapsible:not(.is-expanded)"));
    if (isCollapsedCode) {
      if (codeViewport !== collapsedViewport) {
        collapsedViewport = codeViewport;
        collapsedLineCount = 0;
      }
    } else {
      collapsedViewport = null;
      collapsedLineCount = 0;
    }
    const value = current.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      const ch = value.charAt(i);
      const clipped = isCollapsedCode && collapsedLineCount >= CODE_PREVIEW_LINE_COUNT;
      if (/\s/.test(ch)) {
        if (!inWhitespace) {
          normalized += " ";
          map.push({ node: current, offset: i, collapsedClipped: clipped });
          inWhitespace = true;
        }
      } else {
        normalized += ch;
        map.push({ node: current, offset: i, collapsedClipped: clipped });
        inWhitespace = false;
      }
      if (isCollapsedCode && ch === "\n") {
        collapsedLineCount += 1;
      }
    }
  }
  if (normalized.endsWith(" ")) {
    normalized = normalized.slice(0, -1);
    map.pop();
  }
  const sourceConnected = sourceTextElement.isConnected;
  let sourceRange: ReturnType<Document["createRange"]> | undefined;
  let total = 0;
  let matchedIndex: number | undefined;
  let searchFrom = 0;
  while (searchFrom <= normalized.length - needle.length) {
    const start = normalized.indexOf(needle, searchFrom);
    if (start < 0) {
      break;
    }
    searchFrom = start + 1;
    const pos = map[start];
    const endPos = map[start + needle.length - 1];
    if (!pos || !endPos) {
      continue;
    }
    if (sourceConnected) {
      sourceRange ??= sourceTextElement.ownerDocument.createRange();
      sourceRange.setStart(pos.node, pos.offset);
      sourceRange.setEnd(endPos.node, endPos.offset + 1);
      if (
        !isRangeVisibleInAncestors(sourceRange, pos.node.parentElement, sourceTextElement).visible
      ) {
        continue;
      }
    } else if (pos.collapsedClipped || endPos.collapsedClipped) {
      continue;
    }
    if (pos.node === sourceAnchorNode && Math.abs(pos.offset - sourceAnchorOffset) <= 1) {
      matchedIndex = total;
    }
    total += 1;
  }
  if (total >= 1 && matchedIndex !== undefined) {
    let priorSegmentMatches = 0;
    if (siblingLiveTextElements && normalized) {
      for (const earlierEl of siblingLiveTextElements.earlier) {
        const earlierNormalized = normalizeDetachedEligibleText(earlierEl);
        let pos = 0;
        while (pos <= earlierNormalized.length - normalized.length) {
          const idx = earlierNormalized.indexOf(normalized, pos);
          if (idx < 0) {
            break;
          }
          priorSegmentMatches += 1;
          pos = idx + normalized.length;
        }
      }
    }
    const segmentOrdinal = priorSegmentMatches;
    anchor.sourceOccurrenceIndex = matchedIndex;
    anchor.sourceSegmentText = normalized;
    anchor.sourceSegmentOrdinal = segmentOrdinal;
    return {
      occurrenceIndex: matchedIndex,
      segmentText: normalized,
      segmentOrdinal,
    };
  }
  anchor.sourceOccurrenceIndex = null;
  anchor.sourceSegmentText = null;
  anchor.sourceSegmentOrdinal = undefined;
  return undefined;
}

function collectAncestorClips(
  startEl: Element | null,
  boundary: Element,
  cache?: Map<Element, ClipBox[]>,
  horizontalScrollLeft = 0,
  allowCollapsedCodeExpansion = false,
): ClipBox[] {
  if (!startEl) {
    return [];
  }
  const cached = cache?.get(startEl);
  if (cached) {
    return cached;
  }
  const insideCollapsibleCodeViewport =
    allowCollapsedCodeExpansion && Boolean(startEl.closest(".code-block-viewport"));
  const clips: ClipBox[] = [];
  let appliedShiftX = 0;
  let current: Element | null = startEl;
  while (current && current !== boundary) {
    const style = getComputedStyle(current);
    const bypassCollapsedCodeClipY =
      insideCollapsibleCodeViewport &&
      Boolean(current.closest(".code-block-wrapper.is-collapsible:not(.is-expanded)"));
    const clipY = !bypassCollapsedCodeClipY && isClipOverflow(style.overflowY);
    const clipX = isClipOverflow(style.overflowX);
    if (clipY || clipX) {
      const rect = current.getBoundingClientRect();
      const scrollableX = isScrollableOverflow(style.overflowX);
      if (
        appliedShiftX === 0 &&
        Math.abs(horizontalScrollLeft) > 0.5 &&
        scrollableX &&
        Math.abs(current.scrollLeft) <= 0.5 &&
        current.scrollWidth > current.clientWidth
      ) {
        const maxScrollX = current.scrollWidth - current.clientWidth;
        appliedShiftX =
          horizontalScrollLeft > 0
            ? Math.min(horizontalScrollLeft, maxScrollX)
            : Math.max(horizontalScrollLeft, -maxScrollX);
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

function isLikelyJsonSnippet(text: string): boolean {
  return text.includes('"') && /[:{}[\],]/.test(text);
}

function extractLeadingJsonEntry(compactJson: string): string | null {
  let start = 0;
  while (start < compactJson.length && (compactJson[start] === "," || compactJson[start] === "{")) {
    start += 1;
  }
  let inString = false;
  let escaped = false;
  for (let i = start; i < compactJson.length; i++) {
    const ch = compactJson[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "," || ch === "}" || ch === "]") {
      const entry = compactJson.slice(start, i);
      return entry.length >= 6 && entry.length < compactJson.length ? entry : null;
    }
  }
  return null;
}

function isInsideJsonStringAtOffset(
  root: Element,
  firstNode: Text,
  firstOffset: number,
): JsonStringState {
  if (firstOffset > MAX_JSON_QUOTE_SCAN_CHARS) {
    return "unknown";
  }
  const parts: string[] = [];
  let totalChars = 0;
  const head = firstNode.data.slice(0, firstOffset);
  parts.push(head);
  totalChars += head.length;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  walker.currentNode = firstNode;
  let reachedStart = false;
  for (
    let steps = 0;
    steps < MAX_LINE_REWIND_STEPS && totalChars < MAX_JSON_QUOTE_SCAN_CHARS;
    steps++
  ) {
    const prev = walker.previousNode();
    if (!(prev instanceof Text)) {
      reachedStart = true;
      break;
    }
    const chunk = prev.data;
    if (totalChars + chunk.length > MAX_JSON_QUOTE_SCAN_CHARS) {
      return "unknown";
    }
    parts.push(chunk);
    totalChars += chunk.length;
  }
  if (!reachedStart && walker.previousNode() instanceof Text) {
    return "unknown";
  }
  let inString = false;
  let escaped = false;
  for (let p = parts.length - 1; p >= 0; p--) {
    const chunk = parts[p]!;
    for (const ch of chunk) {
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else if (ch === '"') {
        inString = true;
      }
    }
  }
  return inString;
}

function isLiveJsonCaptureSource(firstNode: Text): boolean {
  return Boolean(
    firstNode.parentElement?.closest(
      ".code-block-json-tree, code.language-json, [data-reading-json-source='true']",
    ),
  );
}

function resolveAnchorLiveJsonSource(anchor: Anchor): boolean {
  if (anchor.liveJsonSource !== undefined) {
    return anchor.liveJsonSource;
  }
  const bubble = anchor.liveBubbleElement;
  anchor.liveBubbleElement = undefined;
  const messageText = bubble?.dataset.messageText;
  const isJson = Boolean(messageText && parseMarkdownJson(messageText));
  anchor.liveJsonSource = isJson;
  return isJson;
}

let prefilterMarkdownParser: MarkdownIt | undefined;

function stripCollapsedFencedCodeTail(rawText: string): string {
  if (
    rawText.length > MARKDOWN_PARSE_LIMIT ||
    (!rawText.includes("```") && !rawText.includes("~~~"))
  ) {
    return rawText;
  }
  const md = (prefilterMarkdownParser ??= createMarkdownParser());
  const tokens = md.parse(rawText, {});
  const lines = rawText.split("\n");
  const dropped = new Set<number>();
  for (const token of tokens) {
    if (token.type !== "fence" || !token.map) {
      continue;
    }
    const lang = token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    const isJsonFence = lang === "json" || lang === "jsonc" || lang === "json5";
    if (isJsonFence) {
      continue;
    }
    if (markdownCodeBlockLayout("1\n2\n3\n4\n5\n6\n7\n8", lang).hiddenLineCount <= 0) {
      continue;
    }
    const firstDroppedLine = token.map[0] + 1 + CODE_PREVIEW_LINE_COUNT;
    const lastLine = token.map[1] - 1;
    const hasClosingFence =
      lastLine > token.map[0] && /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(lines[lastLine] ?? "");
    const dropEnd = hasClosingFence ? lastLine : token.map[1];
    for (let i = firstDroppedLine; i < dropEnd; i++) {
      dropped.add(i);
    }
  }
  if (dropped.size === 0) {
    return rawText;
  }
  return lines.filter((_, idx) => !dropped.has(idx)).join("\n");
}

function stripHtmlTagsForPrefilter(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function candidateMayMatchRawText(
  message: unknown,
  rawText: string,
  expected: string,
  collapsedSummaryKind?: CollapsedSummaryKind,
  codeBlockExpanded = false,
): boolean {
  if (collapsedSummaryKind === "json") {
    return rawText.includes("{") || rawText.includes("[");
  }
  const candidateText = codeBlockExpanded ? rawText : stripCollapsedFencedCodeTail(rawText);
  if (candidateText.includes("&#")) {
    return true;
  }
  const cacheOwner = candidateText === rawText ? message : null;
  const tokens = expected.match(/[\p{L}\p{N}]{3,}/gu);
  if (!tokens || tokens.length === 0) {
    if (expected.length < 2 || candidateText.includes(expected)) {
      return true;
    }
    const visible = markdownVisibleTexts(cacheOwner, candidateText, { assistant: true });
    if (normalizeMatchText(visible.texts.join("\n")).includes(expected)) {
      return true;
    }
    if (candidateText.includes("<")) {
      return normalizeMatchText(stripHtmlTagsForPrefilter(candidateText)).includes(expected);
    }
    return false;
  }
  const unique = [...new Set(tokens)].toSorted((a, b) => b.length - a.length).slice(0, 3);
  if (unique.every((tok) => candidateText.includes(tok))) {
    return true;
  }
  const visible = markdownVisibleTexts(cacheOwner, candidateText, { assistant: true });
  const visibleHaystack = normalizeMatchText(visible.texts.join("\n"));
  if (unique.every((tok) => visibleHaystack.includes(tok))) {
    return true;
  }
  if (candidateText.includes("<")) {
    const tagStripped = normalizeMatchText(stripHtmlTagsForPrefilter(candidateText));
    return unique.every((tok) => tagStripped.includes(tok));
  }
  return false;
}

function candidateIsScrollableContainerOnly(
  rawText: string,
  expected: string,
  horizontalScrollLeft: number,
): boolean {
  if (
    Math.abs(horizontalScrollLeft) > 0.5 ||
    (!rawText.includes("```") && !rawText.includes("~~~") && !rawText.includes("|"))
  ) {
    return false;
  }
  const tokens = expected.match(/[\p{L}\p{N}]{3,}/gu);
  const probe =
    tokens && tokens.length > 0 ? tokens.toSorted((a, b) => b.length - a.length)[0]! : expected;
  if (!probe) {
    return false;
  }
  const lines = rawText.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let foundInScrollableContainer = false;
  for (const line of lines) {
    if (fenceChar === null) {
      const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        const marker = open[1] ?? "";
        const info = (open[2] ?? "").trim().toLowerCase();
        if (!(marker[0] === "`" && info.includes("`"))) {
          fenceChar = marker[0] === "~" ? "~" : "`";
          fenceLen = marker.length;
          continue;
        }
      }
      const trimmed = line.trim();
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        const cells = trimmed.slice(1, -1).split("|");
        if (cells.length >= 5) {
          if (line.includes(probe) || line.includes("&")) {
            foundInScrollableContainer = true;
          }
          continue;
        }
      }
      if (line.includes(probe) || line.includes("&")) {
        return false;
      }
      continue;
    }
    const trimmedEnd = line.trimEnd();
    const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})$/.exec(trimmedEnd);
    if (
      closeMatch &&
      closeMatch[1]?.[0] === fenceChar &&
      (closeMatch[1]?.length ?? 0) >= fenceLen
    ) {
      fenceChar = null;
      fenceLen = 0;
      continue;
    }
    if (line.includes(probe) || line.includes("&")) {
      foundInScrollableContainer = true;
    }
  }
  return foundInScrollableContainer;
}

function normalizeJsonStructure(text: string, initialInString = false): string {
  let out = "";
  let inString = initialInString;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      continue;
    }
    out += ch;
    if (ch === '"') {
      inString = true;
    }
  }
  return out;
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
  let minClipRight: number | null = null;
  for (const clip of clips) {
    if (clip.clipX) {
      if (maxClipLeft === null || clip.left > maxClipLeft) {
        maxClipLeft = clip.left;
      }
      if (minClipRight === null || clip.right < minClipRight) {
        minClipRight = clip.right;
      }
    }
  }
  if ((maxClipLeft !== null || minClipRight !== null) && start < length) {
    const newlineIndex = value.indexOf("\n", start);
    const lineEnd = newlineIndex >= 0 ? Math.max(start, newlineIndex - 1) : length - 1;
    probeRange.setStart(textNode, start);
    probeRange.setEnd(textNode, start + 1);
    const startRect = probeRange.getBoundingClientRect();
    let isRtlLine = false;
    if (lineEnd > start) {
      probeRange.setStart(textNode, lineEnd);
      probeRange.setEnd(textNode, lineEnd + 1);
      const endRect = probeRange.getBoundingClientRect();
      isRtlLine = endRect.left < startRect.left - 0.5;
    }
    if (isRtlLine && minClipRight !== null && startRect.right > minClipRight + 0.5) {
      let hLo = start;
      let hHi = lineEnd;
      while (hLo < hHi) {
        const mid = (hLo + hHi) >> 1;
        probeRange.setStart(textNode, mid);
        probeRange.setEnd(textNode, mid + 1);
        const rect = probeRange.getBoundingClientRect();
        if (rect.right > minClipRight + 0.5) {
          hLo = mid + 1;
        } else {
          hHi = mid;
        }
      }
      start = hLo;
    } else if (!isRtlLine && maxClipLeft !== null && startRect.left < maxClipLeft - 0.5) {
      let hLo = start;
      let hHi = lineEnd;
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

function widenCaptureRoot(target: Element, boundary: Element): Element {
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
  if (widened !== target) {
    return widened;
  }
  current = target;
  while (current && current !== boundary) {
    const display = getComputedStyle(current).display;
    if (!display.startsWith("inline") && display !== "contents") {
      return current;
    }
    current = current.parentElement;
  }
  return target;
}

function captureVisibleTextPrefix(
  root: Element,
  maxChars: number,
  readingEdge: number,
  boundary: Element,
  startHint?: Element | null,
): {
  text: string;
  rawText: string;
  startsInsideJsonString: JsonStringState;
  liveJsonSource: boolean;
  firstRangeTop: number | null;
  horizontalScrollLeft: number;
  collapsedSummaryKind?: CollapsedSummaryKind;
  codeBlockExpanded: boolean;
  codeBlockWrapped: boolean;
  codeBlockJsonRaw: boolean;
  codeBlockSourceViewport?: Element;
  codeBlockSourceAnchorNode?: Text;
  codeBlockSourceAnchorOffset?: number;
  codeBlockSourceAnchorTailChars?: number;
  codeBlockSourceAnchorSample?: string;
  codeBlockSourceLineIndex?: number;
  codeBlockSourceAnchorTopOffset?: number;
  codeBlockSourceAnchorLeftOffset?: number;
  firstAnchorNode?: Text;
  firstAnchorOffset?: number;
} {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const visibility = new Map<Element, boolean>();
  const clipsCache = new Map<Element, ClipBox[]>();
  const rootRect = root.getBoundingClientRect();
  const skipAboveEdge = rootRect.top < readingEdge - 0.5;
  let probeRange: globalThis.Range | null = null;
  const getProbeRange = () => (probeRange ??= root.ownerDocument.createRange());
  let initialNode: Node | null = null;
  const rootClips = collectAncestorClips(root, boundary, clipsCache);
  const horizontalClip =
    rootClips.find(
      (clip) =>
        clip.clipX &&
        clip.scrollableX &&
        clip.element instanceof HTMLElement &&
        Math.abs(clip.element.scrollLeft) > 0.5,
    ) ?? null;
  const jumpToTextNode = (seed: Text, lineTop: number) => {
    walker.currentNode = seed;
    let best: Text = seed;
    for (let steps = 0; steps < MAX_LINE_REWIND_STEPS; steps++) {
      const prev = walker.previousNode();
      if (!(prev instanceof Text)) {
        break;
      }
      const range = getProbeRange();
      range.selectNodeContents(prev);
      const prevRect = range.getBoundingClientRect();
      if (prevRect.bottom <= readingEdge + 0.5 || prevRect.bottom < lineTop + 1) {
        break;
      }
      if (
        horizontalClip &&
        (prevRect.right <= horizontalClip.left + 0.5 || prevRect.left >= horizontalClip.right - 0.5)
      ) {
        break;
      }
      best = prev;
    }
    walker.currentNode = best;
    initialNode = best;
  };
  const tryCaretJump = (
    probeX: number,
    probeY: number,
    requireHorizontalVisible: boolean,
  ): boolean => {
    if (typeof root.ownerDocument.caretRangeFromPoint !== "function") {
      return false;
    }
    const caret = root.ownerDocument.caretRangeFromPoint(probeX, probeY);
    const caretNode = caret?.startContainer ?? null;
    if (!caretNode || !root.contains(caretNode)) {
      return false;
    }
    let seed: Text | null = null;
    if (caretNode instanceof Text) {
      seed = caretNode;
    } else if (!requireHorizontalVisible) {
      walker.currentNode = caretNode;
      const firstInCaret = walker.nextNode();
      if (firstInCaret instanceof Text) {
        seed = firstInCaret;
      } else {
        walker.currentNode = root;
      }
    }
    if (!seed) {
      return false;
    }
    const range = getProbeRange();
    range.selectNodeContents(seed);
    const seedRect = range.getBoundingClientRect();
    if (
      requireHorizontalVisible &&
      horizontalClip &&
      (seedRect.right <= horizontalClip.left + 0.5 || seedRect.left >= horizontalClip.right - 0.5)
    ) {
      return false;
    }
    jumpToTextNode(seed, seedRect.top);
    return true;
  };
  let jumped = false;
  const jumpedScrollports = new Set<Element>();
  const jumpWithinHorizontalClip = (
    hClip: ClipBox,
    scopeRoot: Element,
    scopeRect: DOMRect,
  ): Text | null => {
    if (jumpedScrollports.has(hClip.element)) {
      return null;
    }
    jumpedScrollports.add(hClip.element);
    const isRtl = getComputedStyle(hClip.element).direction === "rtl";
    const minProbeY = Math.max(scopeRect.top + 2, hClip.top + 2);
    const maxProbeY = Math.min(scopeRect.bottom - 2, hClip.bottom - 2);
    const baseProbeY =
      maxProbeY - minProbeY <= 36
        ? (minProbeY + maxProbeY) / 2
        : Math.max(minProbeY, Math.min(maxProbeY, readingEdge + 8));
    for (const dx of [6, 16, 32]) {
      const probeX = isRtl
        ? Math.max(hClip.left + 2, hClip.right - dx)
        : Math.min(hClip.right - 2, hClip.left + dx);
      if (tryCaretJump(probeX, baseProbeY, true)) {
        return initialNode instanceof Text ? initialNode : null;
      }
    }
    let searchParent: Element = scopeRoot;
    while (searchParent.children.length === 1 && searchParent.firstElementChild) {
      searchParent = searchParent.firstElementChild;
    }
    if (searchParent.children.length > MAX_LINE_REWIND_STEPS) {
      let lo = 0;
      let hi = searchParent.children.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const midRect = searchParent.children[mid]!.getBoundingClientRect();
        const beforeClip = isRtl
          ? midRect.left >= hClip.right - 0.5
          : midRect.right <= hClip.left + 0.5;
        if (beforeClip) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const candidateEl = searchParent.children[lo];
      if (candidateEl) {
        const candRect = candidateEl.getBoundingClientRect();
        if (candRect.right > hClip.left + 0.5 && candRect.left < hClip.right - 0.5) {
          walker.currentNode = candidateEl;
          const firstInCandidate = walker.nextNode();
          if (firstInCandidate instanceof Text) {
            jumpToTextNode(firstInCandidate, candRect.top);
            return initialNode instanceof Text ? initialNode : null;
          }
          walker.currentNode = root;
        }
      }
    }
    return null;
  };
  if (horizontalClip) {
    jumped = jumpWithinHorizontalClip(horizontalClip, root, rootRect) !== null;
  }
  if (!jumped && startHint && startHint !== root && root.contains(startHint)) {
    const hintRect = startHint.getBoundingClientRect();
    const hintHorizontallyVisible =
      !horizontalClip ||
      (hintRect.right > horizontalClip.left + 0.5 && hintRect.left < horizontalClip.right - 0.5);
    if (hintHorizontallyVisible) {
      walker.currentNode = startHint;
      const firstInHint = walker.nextNode();
      if (firstInHint instanceof Text) {
        jumpToTextNode(firstInHint, hintRect.top);
        jumped = true;
      } else {
        walker.currentNode = root;
      }
    }
  }
  if (!jumped && skipAboveEdge) {
    const probeX = Math.max(rootRect.left + 4, Math.min(rootRect.right - 4, rootRect.left + 16));
    tryCaretJump(probeX, readingEdge + 2, false);
  }
  let reachedReadingLine = !skipAboveEdge;
  let normalized = "";
  let raw = "";
  let inWhitespace = true;
  let firstNode: Text | null = null;
  let firstOffset = 0;
  let lastNode: Text | null = null;
  let lastOffset = 0;
  let horizontalScrollLeft = 0;
  let scrolledLineTop: number | null = null;
  let scrolledLineBottom: number | null = null;
  for (
    let current: Node | null = initialNode ?? walker.nextNode();
    current;
    current = walker.nextNode()
  ) {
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
      if (
        hasClipX &&
        ((maxClipLeft !== null && nodeRect.right <= maxClipLeft + 0.5) ||
          (minClipRight !== null && nodeRect.left >= minClipRight - 0.5))
      ) {
        if (firstNode !== null && Math.abs(horizontalScrollLeft) > 0.5) {
          break;
        }
        const activeHClip = clips.find(
          (clip) =>
            clip.clipX &&
            clip.scrollableX &&
            clip.element instanceof HTMLElement &&
            Math.abs(clip.element.scrollLeft) > 0.5,
        );
        if (activeHClip && !jumpedScrollports.has(activeHClip.element)) {
          const jumpedNode = jumpWithinHorizontalClip(
            activeHClip,
            activeHClip.element,
            activeHClip.element.getBoundingClientRect(),
          );
          if (jumpedNode && jumpedNode !== current) {
            walker.currentNode = jumpedNode;
            if (walker.previousNode() === null) {
              walker.currentNode = root;
            }
          }
        }
        continue;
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
        if (firstNode) {
          raw += ch;
        }
        if (!inWhitespace) {
          normalized += " ";
          inWhitespace = true;
        }
      } else {
        if (!firstNode) {
          firstNode = current;
          firstOffset = i;
          for (const clip of clips) {
            if (clip.scrollableX && Math.abs(clip.element.scrollLeft) > 0.5) {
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
        raw += ch;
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
    return {
      text: "",
      rawText: "",
      startsInsideJsonString: false,
      liveJsonSource: false,
      firstRangeTop: null,
      horizontalScrollLeft: 0,
      collapsedSummaryKind: undefined,
      codeBlockExpanded: false,
      codeBlockWrapped: false,
      codeBlockJsonRaw: false,
      codeBlockSourceViewport: undefined,
      codeBlockSourceAnchorNode: undefined,
      codeBlockSourceAnchorOffset: undefined,
      codeBlockSourceAnchorTailChars: undefined,
      codeBlockSourceAnchorSample: undefined,
      codeBlockSourceLineIndex: undefined,
      codeBlockSourceAnchorTopOffset: undefined,
      codeBlockSourceAnchorLeftOffset: undefined,
      firstAnchorNode: undefined,
      firstAnchorOffset: undefined,
    };
  }
  const range = root.ownerDocument.createRange();
  range.setStart(firstNode, firstOffset);
  range.setEnd(lastNode, lastOffset + 1);
  const firstRect =
    Array.from(range.getClientRects()).find((rect) => rect.height > 0 || rect.width > 0) ??
    range.getBoundingClientRect();
  const codeWrapper = firstNode.parentElement?.closest(".code-block-wrapper");
  const codeBlockExpanded = Boolean(codeWrapper?.matches(".is-collapsible.is-expanded"));
  const codeBlockWrapped = Boolean(codeWrapper?.classList.contains("is-wrapped"));
  const codeBlockJsonRaw = Boolean(codeWrapper?.matches(".code-block-wrapper--json.is-json-raw"));
  const codeBlockSourceViewport =
    codeBlockExpanded || codeBlockWrapped || codeBlockJsonRaw
      ? (firstNode.parentElement?.closest(".code-block-viewport") ?? undefined)
      : undefined;
  let codeBlockSourceLineIndex: number | undefined;
  let codeBlockSourceAnchorTopOffset: number | undefined;
  let codeBlockSourceAnchorLeftOffset: number | undefined;
  if (codeBlockSourceViewport) {
    const viewportRect = codeBlockSourceViewport.getBoundingClientRect();
    codeBlockSourceAnchorTopOffset =
      firstRect.top - viewportRect.top + codeBlockSourceViewport.scrollTop;
    codeBlockSourceAnchorLeftOffset =
      firstRect.left - viewportRect.left + codeBlockSourceViewport.scrollLeft;
    if (!codeBlockWrapped) {
      const codeEl = codeBlockSourceViewport.firstElementChild?.firstElementChild;
      const refEl = codeEl instanceof HTMLElement ? codeEl : codeBlockSourceViewport;
      const refTop = refEl.getBoundingClientRect().top;
      const lineHeight =
        Number.parseFloat(getComputedStyle(refEl).lineHeight) || firstRect.height || 18;
      codeBlockSourceLineIndex = Math.max(0, Math.round((firstRect.top - refTop) / lineHeight));
    }
  }
  return {
    text,
    rawText: raw.trim(),
    startsInsideJsonString: isInsideJsonStringAtOffset(root, firstNode, firstOffset),
    liveJsonSource: isLiveJsonCaptureSource(firstNode),
    firstRangeTop: firstRect.height > 0 || firstRect.width > 0 ? firstRect.top : null,
    horizontalScrollLeft,
    collapsedSummaryKind: findClosedDetailsSummary(firstNode.parentElement, boundary)?.kind,
    codeBlockExpanded,
    codeBlockWrapped,
    codeBlockJsonRaw,
    codeBlockSourceViewport,
    codeBlockSourceAnchorNode: codeBlockSourceViewport ? firstNode : undefined,
    codeBlockSourceAnchorOffset: codeBlockSourceViewport ? firstOffset : undefined,
    codeBlockSourceAnchorTailChars: codeBlockSourceViewport
      ? firstNode.data.length - firstOffset
      : undefined,
    codeBlockSourceAnchorSample: codeBlockSourceViewport
      ? firstNode.data.slice(firstOffset, firstOffset + 24)
      : undefined,
    codeBlockSourceLineIndex,
    codeBlockSourceAnchorTopOffset,
    codeBlockSourceAnchorLeftOffset,
    firstAnchorNode: firstNode,
    firstAnchorOffset: firstOffset,
  };
}

function findClosedDetailsSummary(
  node: Element | null,
  boundary: Element,
): { details: HTMLDetailsElement; summary: HTMLElement; kind: CollapsedSummaryKind } | null {
  let current: Element | null = node;
  while (current && boundary.contains(current)) {
    if (
      current instanceof HTMLElement &&
      current.tagName === "SUMMARY" &&
      current.parentElement instanceof HTMLDetailsElement &&
      !current.parentElement.open
    ) {
      return {
        details: current.parentElement,
        summary: current,
        kind: current.parentElement.classList.contains("code-block-json-node")
          ? "json"
          : "markdown",
      };
    }
    if (current === boundary) {
      break;
    }
    current = current.parentElement;
  }
  return null;
}

function findOpenJsonSummaryDetails(
  el: Element | null,
  boundary: Element,
  visibility: Map<Element, boolean>,
): { details: HTMLDetailsElement; summary: HTMLElement } | null {
  let current: Element | null = el;
  let inSummaryLabel = false;
  while (current && boundary.contains(current)) {
    if (current.classList.contains("code-block-json-node-summary")) {
      inSummaryLabel = true;
    }
    if (
      inSummaryLabel &&
      current instanceof HTMLElement &&
      current.tagName === "SUMMARY" &&
      current.parentElement instanceof HTMLDetailsElement &&
      current.parentElement.open
    ) {
      return isRenderedElement(current, visibility)
        ? { details: current.parentElement, summary: current }
        : null;
    }
    if (current === boundary) {
      break;
    }
    current = current.parentElement;
  }
  return null;
}

function isOpenJsonSummaryOpening(el: Element | null): boolean {
  if (!el?.classList.contains("code-block-json-node-opening")) {
    return false;
  }
  const summary = el.parentElement;
  return (
    summary?.tagName === "SUMMARY" &&
    summary.parentElement instanceof HTMLDetailsElement &&
    summary.parentElement.open
  );
}

function collectVisibleText(
  root: Element,
  includeCollapsedSummary = false,
  includeHiddenJsonRaw = false,
): {
  normalized: string;
  map: Array<{ node: Text; offset: number }>;
  jsonRaw: string;
  jsonRawMap: Array<{ node: Text; offset: number }>;
  visibility: Map<Element, boolean>;
} {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const visibility = new Map<Element, boolean>();
  let normalized = "";
  const map: Array<{ node: Text; offset: number }> = [];
  let jsonRaw = "";
  const jsonRawMap: Array<{ node: Text; offset: number }> = [];
  let inWhitespace = true;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) {
      continue;
    }
    const parent: Element | null = current.parentElement;
    if (includeCollapsedSummary && isOpenJsonSummaryOpening(parent)) {
      continue;
    }
    if (
      !isRenderedElement(parent, visibility) &&
      !(includeCollapsedSummary && findOpenJsonSummaryDetails(parent, root, visibility)) &&
      !(
        includeHiddenJsonRaw &&
        parent?.closest(".code-block-viewport") &&
        parent.closest(".code-block-wrapper--json:not(.is-json-raw)")
      )
    ) {
      continue;
    }
    const inJsonTree = Boolean(parent?.closest(".code-block-json-tree"));
    const value = current.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (inJsonTree) {
        jsonRaw += ch;
        jsonRawMap.push({ node: current, offset: i });
      }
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
  return { normalized, map, jsonRaw, jsonRawMap, visibility };
}

function isRangeVisibleInAncestors(
  range: globalThis.Range,
  startEl: Element | null,
  boundary: Element,
  horizontalScrollLeft = 0,
  codeBlockSourceSignature?: CodeBlockSignature,
  codeBlockExpanded = false,
  codeBlockWrapped = false,
  codeSignatureCache?: Map<Element, CodeBlockSignature | undefined>,
  temporarilyWrapped?: Set<Element>,
  allowCodeExtension = false,
  codePrefixSignatureCache?: Map<Element, CodeBlockSignature | undefined>,
  startNode?: Text,
  startOffset?: number,
  passNodeOffsets?: Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>,
  codeBlockJsonRaw = false,
  temporarilyJsonRaw?: Set<Element>,
  seenMatchingFences?: Map<Element, number>,
): {
  visible: boolean;
  horizontalScrollport: HTMLElement | null;
  expandCodeViewport: Element | null;
  wrapCodeViewport: Element | null;
  jsonRawCodeViewport: Element | null;
} {
  let expandCodeViewport: Element | null = null;
  let wrapCodeViewport: Element | null = null;
  let jsonRawCodeViewport: Element | null = null;
  if (codeBlockSourceSignature) {
    const viewport = startEl?.closest(".code-block-viewport") ?? null;
    if (
      !viewport ||
      !codeBlockSignatureMatches(
        viewport,
        codeBlockSourceSignature,
        codeSignatureCache,
        allowCodeExtension,
        codePrefixSignatureCache,
        startNode,
        startOffset,
        passNodeOffsets,
        seenMatchingFences,
      )
    ) {
      return {
        visible: false,
        horizontalScrollport: null,
        expandCodeViewport: null,
        wrapCodeViewport: null,
        jsonRawCodeViewport: null,
      };
    }
    if (codeBlockJsonRaw) {
      const jsonWrapper = viewport.closest<HTMLElement>(".code-block-wrapper--json");
      if (jsonWrapper && !jsonWrapper.classList.contains("is-json-raw")) {
        if (setMarkdownCodeBlockJsonRaw(viewport, true)) {
          temporarilyJsonRaw?.add(viewport);
        }
      }
      if (jsonWrapper) {
        jsonRawCodeViewport = viewport;
      }
    }
    if (
      codeBlockExpanded &&
      startEl?.closest(".code-block-wrapper.is-collapsible:not(.is-expanded)")
    ) {
      expandCodeViewport = viewport;
    }
    if (codeBlockWrapped) {
      const wrapper = viewport.closest<HTMLElement>(".code-block-wrapper");
      if (wrapper && !wrapper.classList.contains("is-wrapped")) {
        if (wrapMarkdownCodeBlock(viewport, true)) {
          temporarilyWrapped?.add(viewport);
        }
      }
      wrapCodeViewport = viewport;
    }
  }
  const clips = collectAncestorClips(
    startEl,
    boundary,
    undefined,
    horizontalScrollLeft,
    expandCodeViewport !== null,
  );
  if (clips.length === 0) {
    const rect = range.getBoundingClientRect();
    return {
      visible: rect.height > 0 || rect.width > 0,
      horizontalScrollport: null,
      expandCodeViewport,
      wrapCodeViewport,
      jsonRawCodeViewport,
    };
  }
  if (!rangeFitsClips(range, clips)) {
    return {
      visible: false,
      horizontalScrollport: null,
      expandCodeViewport: null,
      wrapCodeViewport: null,
      jsonRawCodeViewport: null,
    };
  }
  let horizontalScrollport: HTMLElement | null = null;
  if (Math.abs(horizontalScrollLeft) > 0.5) {
    for (const clip of clips) {
      if (
        clip.scrollableX &&
        clip.element instanceof HTMLElement &&
        Math.abs(clip.element.scrollLeft) <= 0.5 &&
        clip.element.scrollWidth > clip.element.clientWidth
      ) {
        horizontalScrollport = clip.element;
        break;
      }
    }
  }
  return {
    visible: true,
    horizontalScrollport,
    expandCodeViewport,
    wrapCodeViewport,
    jsonRawCodeViewport,
  };
}

function findVisibleClosedDetailsSummary(
  el: Element | null,
  boundary: Element,
  visibility: Map<Element, boolean>,
): HTMLElement | null {
  let outermost: HTMLElement | null = null;
  let current: Element | null = el;
  while (current && boundary.contains(current)) {
    const parent: Element | null = current.parentElement;
    if (parent instanceof HTMLDetailsElement && !parent.open && current.tagName !== "SUMMARY") {
      for (const child of Array.from(parent.children)) {
        if (
          child instanceof HTMLElement &&
          child.tagName === "SUMMARY" &&
          isRenderedElement(child, visibility)
        ) {
          outermost = child;
          break;
        }
      }
    }
    if (current === boundary) {
      break;
    }
    current = parent;
  }
  return outermost;
}

function countTextRangeMatches(
  root: Element,
  needle: string,
  horizontalScrollLeft = 0,
  collapsedSummaryKind?: CollapsedSummaryKind,
  rawNeedle?: string,
  startsInsideJsonString: JsonStringState = false,
  liveJsonSource = false,
  codeBlockSourceSignature?: CodeBlockSignature,
  codeBlockExpanded = false,
  codeBlockWrapped = false,
  codeSignatureCache?: Map<Element, CodeBlockSignature | undefined>,
  temporarilyWrapped?: Set<Element>,
  allowCodeExtension = false,
  codePrefixSignatureCache?: Map<Element, CodeBlockSignature | undefined>,
  targetOccurrenceIndex?: number,
  sourceSegmentText?: string,
  sourceSegmentOrdinal?: number,
  passNodeOffsets?: Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>,
  codeBlockJsonRaw = false,
  temporarilyJsonRaw?: Set<Element>,
  seenMatchingFences?: Map<Element, number>,
): {
  count: number;
  firstTop: number | null;
  firstElement: Element | null;
  firstHorizontalScrollport: HTMLElement | null;
  firstCollapsedDetails: HTMLDetailsElement | null;
  firstExpandCodeViewport: Element | null;
  firstWrapCodeViewport?: Element | null;
  firstJsonRawCodeViewport?: Element | null;
} {
  if (!needle) {
    return {
      count: 0,
      firstTop: null,
      firstElement: null,
      firstHorizontalScrollport: null,
      firstCollapsedDetails: null,
      firstExpandCodeViewport: null,
    };
  }
  const isCollapsedJsonSummary = collapsedSummaryKind === "json";
  const isCollapsedMarkdownSummary = collapsedSummaryKind === "markdown";
  const {
    normalized,
    map,
    jsonRaw,
    jsonRawMap,
    visibility: elementVisibility,
  } = collectVisibleText(root, isCollapsedJsonSummary, codeBlockJsonRaw);
  const range = root.ownerDocument.createRange();
  let count = 0;
  let firstTop: number | null = null;
  let firstElement: Element | null = null;
  let firstHorizontalScrollport: HTMLElement | null = null;
  let firstCollapsedDetails: HTMLDetailsElement | null = null;
  let firstExpandCodeViewport: Element | null = null;
  let firstWrapCodeViewport: Element | null = null;
  let firstJsonRawCodeViewport: Element | null = null;
  let effectiveOccurrenceIndex = targetOccurrenceIndex;
  let segmentStartChar = 0;
  if (effectiveOccurrenceIndex !== undefined && sourceSegmentText) {
    const firstSeg = normalized.indexOf(sourceSegmentText);
    if (firstSeg < 0) {
      effectiveOccurrenceIndex = undefined;
    } else if (normalized.includes(sourceSegmentText, firstSeg + 1)) {
      const ordinal = sourceSegmentOrdinal ?? 0;
      let nthPos = -1;
      let from = 0;
      for (let k = 0; k <= ordinal; k++) {
        const found = normalized.indexOf(sourceSegmentText, from);
        if (found < 0) {
          nthPos = -1;
          break;
        }
        nthPos = found;
        from = found + sourceSegmentText.length;
      }
      if (nthPos >= 0) {
        segmentStartChar = nthPos;
      } else {
        effectiveOccurrenceIndex = undefined;
      }
    } else {
      segmentStartChar = firstSeg;
    }
  }
  let visibleOccurrenceIndex = 0;
  let searchFrom = 0;
  while (searchFrom <= normalized.length - needle.length) {
    const start = normalized.indexOf(needle, searchFrom);
    if (start < 0) {
      break;
    }
    searchFrom = start + 1;
    if (effectiveOccurrenceIndex !== undefined && start < segmentStartChar) {
      continue;
    }
    const startPos = map[start];
    const endPos = map[start + needle.length - 1];
    if (!startPos || !endPos) {
      continue;
    }
    const openSummary = isCollapsedJsonSummary
      ? findOpenJsonSummaryDetails(startPos.node.parentElement, root, elementVisibility)
      : null;
    if (openSummary) {
      range.selectNode(openSummary.summary);
      const summaryVisibility = isRangeVisibleInAncestors(
        range,
        openSummary.summary,
        root,
        horizontalScrollLeft,
      );
      if (!summaryVisibility.visible) {
        continue;
      }
      count += 1;
      if (count > 1) {
        return {
          count: 2,
          firstTop: null,
          firstElement: null,
          firstHorizontalScrollport: null,
          firstCollapsedDetails: null,
          firstExpandCodeViewport: null,
        };
      }
      firstTop = openSummary.summary.getBoundingClientRect().top;
      firstElement = openSummary.summary;
      firstHorizontalScrollport = summaryVisibility.horizontalScrollport;
      firstCollapsedDetails = openSummary.details;
      continue;
    }
    let markdownDetailsToClose: HTMLDetailsElement | null = null;
    if (isCollapsedJsonSummary) {
      const summaryEl = startPos.node.parentElement?.closest("summary");
      if (!summaryEl || !summaryEl.parentElement?.classList.contains("code-block-json-node")) {
        continue;
      }
    } else if (isCollapsedMarkdownSummary) {
      const summaryEl = startPos.node.parentElement?.closest("summary");
      const detailsEl =
        summaryEl?.parentElement instanceof HTMLDetailsElement ? summaryEl.parentElement : null;
      if (!detailsEl || detailsEl.classList.contains("code-block-json-node")) {
        continue;
      }
      if (detailsEl.open) {
        markdownDetailsToClose = detailsEl;
      }
    }
    if (!collapsedSummaryKind && startPos.node.parentElement?.closest(".code-block-json-tree")) {
      continue;
    }
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset + 1);
    const visibility = isRangeVisibleInAncestors(
      range,
      startPos.node.parentElement,
      root,
      horizontalScrollLeft,
      codeBlockSourceSignature,
      codeBlockExpanded,
      codeBlockWrapped,
      codeSignatureCache,
      temporarilyWrapped,
      allowCodeExtension,
      codePrefixSignatureCache,
      startPos.node,
      startPos.offset,
      passNodeOffsets,
      codeBlockJsonRaw,
      temporarilyJsonRaw,
      seenMatchingFences,
    );
    if (!visibility.visible) {
      continue;
    }
    const occurrenceIndex = visibleOccurrenceIndex;
    visibleOccurrenceIndex += 1;
    if (effectiveOccurrenceIndex !== undefined && occurrenceIndex !== effectiveOccurrenceIndex) {
      continue;
    }
    const rect = range.getBoundingClientRect();
    count += 1;
    if (count > 1) {
      return {
        count: 2,
        firstTop: null,
        firstElement: null,
        firstHorizontalScrollport: null,
        firstCollapsedDetails: null,
        firstExpandCodeViewport: null,
      };
    }
    firstTop = rect.top;
    firstHorizontalScrollport = visibility.horizontalScrollport;
    firstExpandCodeViewport = visibility.expandCodeViewport;
    firstWrapCodeViewport = visibility.wrapCodeViewport;
    firstJsonRawCodeViewport = visibility.jsonRawCodeViewport;
    if (markdownDetailsToClose) {
      firstCollapsedDetails = markdownDetailsToClose;
    }
    const rawEl = startPos.node.parentElement;
    const summaryEl = collapsedSummaryKind ? rawEl?.closest("summary") : null;
    const blockEl =
      summaryEl ?? rawEl?.closest("p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, div");
    firstElement =
      blockEl && blockEl !== root && root.contains(blockEl)
        ? blockEl
        : rawEl && rawEl !== root && root.contains(rawEl)
          ? rawEl
          : null;
  }
  if (!collapsedSummaryKind && !codeBlockSourceSignature && jsonRaw.length > 0) {
    const jsonNeedleSource = rawNeedle ?? needle;
    const useJsonCompact = startsInsideJsonString !== "unknown" && jsonNeedleSource.includes('"');
    const compactNeedle = useJsonCompact
      ? normalizeJsonStructure(jsonNeedleSource, startsInsideJsonString)
      : jsonNeedleSource;
    if (compactNeedle.length >= 2) {
      let searchText = jsonRaw;
      let searchMap: readonly { node: Text; offset: number }[] = jsonRawMap;
      if (useJsonCompact) {
        let compact = "";
        const compactMap: Array<{ node: Text; offset: number }> = [];
        let inString = false;
        let escaped = false;
        for (let i = 0; i < jsonRaw.length; i++) {
          const ch = jsonRaw[i]!;
          const entry = jsonRawMap[i]!;
          if (inString) {
            compact += ch;
            compactMap.push(entry);
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inString = false;
            }
            continue;
          }
          if (/\s/.test(ch)) {
            continue;
          }
          compact += ch;
          compactMap.push(entry);
          if (ch === '"') {
            inString = true;
          }
        }
        searchText = compact;
        searchMap = compactMap;
      }
      const tryCompactMatch = (needleText: string): boolean => {
        let compactFrom = 0;
        while (compactFrom <= searchText.length - needleText.length) {
          const start = searchText.indexOf(needleText, compactFrom);
          if (start < 0) {
            break;
          }
          compactFrom = start + 1;
          const startPos = searchMap[start];
          const endPos = searchMap[start + needleText.length - 1];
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
            return true;
          }
          firstTop = rect.top;
          firstHorizontalScrollport = visibility.horizontalScrollport;
          const rawEl = startPos.node.parentElement;
          const blockEl = rawEl?.closest(
            "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, div",
          );
          firstElement =
            blockEl && blockEl !== root && root.contains(blockEl)
              ? blockEl
              : rawEl && rawEl !== root && root.contains(rawEl)
                ? rawEl
                : null;
        }
        return false;
      };
      if (tryCompactMatch(compactNeedle)) {
        return {
          count: 2,
          firstTop: null,
          firstElement: null,
          firstHorizontalScrollport: null,
          firstCollapsedDetails: null,
          firstExpandCodeViewport: null,
        };
      }
      if (count === 0) {
        const leadingEntry = extractLeadingJsonEntry(compactNeedle);
        if (leadingEntry && tryCompactMatch(leadingEntry)) {
          return {
            count: 2,
            firstTop: null,
            firstElement: null,
            firstHorizontalScrollport: null,
            firstCollapsedDetails: null,
            firstExpandCodeViewport: null,
          };
        }
      }
      if (count === 0 && liveJsonSource && isLikelyJsonSnippet(jsonNeedleSource)) {
        // Fallback for nested JSON fields that collapsed into a depth >= 2 summary on save:
        // resolve to the outermost visible collapsed <summary> containing the matched branch.
        const nestedWalker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let nestedCompact = "";
        const nestedSummaries: Array<HTMLElement | null> = [];
        let nestedInString = false;
        let nestedEscaped = false;
        for (let node = nestedWalker.nextNode(); node; node = nestedWalker.nextNode()) {
          if (!(node instanceof Text)) {
            continue;
          }
          const parent = node.parentElement;
          if (!parent?.closest(".code-block-json-tree") || isMarkdownControlElement(parent)) {
            continue;
          }
          if (parent.classList.contains("code-block-json-node-summary")) {
            continue;
          }
          const summary = findVisibleClosedDetailsSummary(parent, root, elementVisibility);
          const value = node.nodeValue ?? "";
          for (let i = 0; i < value.length; i++) {
            const ch = value.charAt(i);
            if (nestedInString) {
              nestedCompact += ch;
              nestedSummaries.push(summary);
              if (nestedEscaped) {
                nestedEscaped = false;
              } else if (ch === "\\") {
                nestedEscaped = true;
              } else if (ch === '"') {
                nestedInString = false;
              }
              continue;
            }
            if (/\s/.test(ch)) {
              continue;
            }
            nestedCompact += ch;
            nestedSummaries.push(summary);
            if (ch === '"') {
              nestedInString = true;
            }
          }
        }
        let nestedFrom = 0;
        while (nestedFrom <= nestedCompact.length - compactNeedle.length) {
          const start = nestedCompact.indexOf(compactNeedle, nestedFrom);
          if (start < 0) {
            break;
          }
          nestedFrom = start + 1;
          const summary = nestedSummaries[start];
          if (!summary) {
            continue;
          }
          range.selectNode(summary);
          const summaryVis = isRangeVisibleInAncestors(range, summary, root, horizontalScrollLeft);
          if (!summaryVis.visible) {
            continue;
          }
          count += 1;
          if (count > 1) {
            return {
              count: 2,
              firstTop: null,
              firstElement: null,
              firstHorizontalScrollport: null,
              firstCollapsedDetails: null,
              firstExpandCodeViewport: null,
            };
          }
          firstTop = summary.getBoundingClientRect().top;
          firstElement = summary;
          firstHorizontalScrollport = summaryVis.horizontalScrollport;
        }
      }
    }
  }
  return {
    count,
    firstTop,
    firstElement,
    firstHorizontalScrollport,
    firstCollapsedDetails,
    firstExpandCodeViewport,
    firstWrapCodeViewport,
    firstJsonRawCodeViewport,
  };
}

const mounted = (row: Element | null | undefined): row is HTMLElement =>
  row instanceof HTMLElement && row.isConnected;

// Matches the rule in chat/layout.css that holds the indicator still while the column moves.
const HELD_INDICATOR = ".chat-virtual-row[data-streaming-row] .chat-agent-run-body > :last-child";

const FOLLOW_TIMING = { duration: 116, easing: "cubic-bezier(0.24, 0.48, 0.36, 1)" };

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
    const command = this.host.offsetState.scrollCommand;
    const revealed = command?.target === "message-offset" ? command.anchor?.rowKey : null;
    const candidateKeys =
      anchor && this.ownsReader && isLiveStreamMessageKey(anchor.messageKey)
        ? (anchor.candidateRowKeys ?? [])
        : [];
    return extractTranscriptRange(readerRange, indexes, [
      this.focusedRowKey,
      retainAnchor,
      revealed ?? null,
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
        !mounted(row)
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

  holdEnd(): void {
    this.commitRange();
    this.scrollTo("end");
  }

  private growth?: Animation;
  private growthOffset = 0;
  private growthCompanions: Animation[] = [];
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
    this.growthOffset = offset;
    this.growth = this.follow(column);
    this.growthCompanions = [
      ...revealed.map((element) =>
        element.animate({ clipPath: [`inset(0 0 ${offset}px)`, "inset(0 0 0px)"] }, FOLLOW_TIMING),
      ),
      ...Array.from(this.host.messageElements.workingIndicators, (indicator) =>
        this.follow(indicator),
      ),
    ];
  }

  private follow(element: HTMLElement): Animation {
    return element.animate(
      { "--chat-follow-offset": [`${this.growthOffset}px`, "0px"] },
      FOLLOW_TIMING,
    );
  }

  holdIndicator(indicator: HTMLElement): void {
    if (this.growth?.playState !== "running") {
      return;
    }
    const hold = this.follow(indicator);
    if (this.growth.startTime !== null) {
      hold.startTime = this.growth.startTime;
    }
    this.growthCompanions.push(hold);
  }

  private cancelGrowth(): void {
    this.growth?.cancel();
    for (const companion of this.growthCompanions) {
      companion.cancel();
    }
    this.growthCompanions = [];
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
    const top = transcriptViewportTop(element, this.host.renderer);
    const bottom = top + element.clientHeight;
    const { virtualizer } = this.host;
    const current = this.anchor?.rowKey
      ? virtualizer.elementsCache.get(this.anchor.rowKey)
      : undefined;
    const currentRect = mounted(current) ? current.getBoundingClientRect() : undefined;
    const needsVisibleAnchor =
      !currentRect || currentRect.top >= bottom || currentRect.bottom <= top;
    const unanchored =
      !this.anchor ||
      !this.ownsReader ||
      Math.abs(this.logicalOffset(element) - this.anchor.logical) >= 2 * element.clientHeight;
    const rows = [...virtualizer.elementsCache.values()]
      .filter(
        (row) =>
          mounted(row) &&
          element.contains(row) &&
          (unanchored ||
            row === current ||
            needsVisibleAnchor ||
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
    const fallback = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= top && rect.top < bottom && rect.height > 0;
    });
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
    if (!element || !mounted(row)) {
      return;
    }
    const top = transcriptViewportTop(element, this.host.renderer);
    const rect = target.getBoundingClientRect();
    if (!rect.height || rect.bottom <= top || rect.top >= top + element.clientHeight) {
      return;
    }
    this.anchor = { ...this.locate(row, row, top, element), pinned: "control" };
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
    if (anchor && isLiveStreamMessageKey(anchor.messageKey)) {
      if (anchor.codeBlockSourceViewport) {
        const siblings = this.liveSegmentSiblings(
          anchor,
          anchor.codeBlockSourceViewport.closest<HTMLElement>(".chat-text") ?? undefined,
        );
        resolveAnchorCodeBlockSourceSignature(anchor, siblings?.earlier);
      }
      if (anchor.targetTextMatch && !anchor.codeBlockSourceSignature && anchor.sourceTextElement) {
        resolveAnchorSourceOccurrenceIndex(
          anchor,
          anchor.targetTextMatch,
          this.liveSegmentSiblings(anchor),
        );
      }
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
        if (anchor.evaluatedProjectedRows === projectedRows) {
          return;
        }
        anchor.evaluatedProjectedRows = projectedRows;
        const expected = anchor.targetTextMatch;
        const horizontalScrollLeft = anchor.horizontalScrollLeft ?? 0;
        const collapsedSummaryKind = anchor.collapsedSummaryKind;
        const codeBlockExpanded = Boolean(anchor.codeBlockExpanded);
        const tier1Keys: string[] = [];
        const tier2Keys: string[] = [];
        const tier1Set = new Set<string>();
        const tier2Set = new Set<string>();
        const fragmentCodeFenceBaseOffsets = anchor.codeBlockSourceSignature
          ? new Map<string, number>()
          : undefined;
        let runningFenceCount = 0;
        for (const fragment of turnFragments) {
          fragmentCodeFenceBaseOffsets?.set(fragment.key, runningFenceCount);
          let matchedTier1 = false;
          let matchedTier2 = false;
          for (const entry of projectedRowSavedMessages(fragment)) {
            if (
              entry.key.startsWith(EPHEMERAL_REASONING_PREFIX) ||
              isLiveStreamMessageKey(entry.key) ||
              anchor.knownRowMessageKeys?.has(entry.key)
            ) {
              continue;
            }
            const rawText = extractTextCached(entry.message);
            if (fragmentCodeFenceBaseOffsets && rawText) {
              runningFenceCount += countCodeFencesInRawMessage(entry.message, rawText);
            }
            if (
              !rawText ||
              !candidateMayMatchRawText(
                entry.message,
                rawText,
                expected,
                collapsedSummaryKind,
                codeBlockExpanded,
              )
            ) {
              continue;
            }
            if (
              !collapsedSummaryKind &&
              candidateIsScrollableContainerOnly(rawText, expected, horizontalScrollLeft)
            ) {
              matchedTier2 = true;
            } else {
              matchedTier1 = true;
              if (!fragmentCodeFenceBaseOffsets) {
                break;
              }
            }
          }
          if (matchedTier1 && !tier1Set.has(fragment.key)) {
            tier1Set.add(fragment.key);
            tier1Keys.push(fragment.key);
          } else if (matchedTier2 && !tier2Set.has(fragment.key)) {
            tier2Set.add(fragment.key);
            tier2Keys.push(fragment.key);
          }
        }
        if (fragmentCodeFenceBaseOffsets) {
          anchor.fragmentCodeFenceBaseOffsets = fragmentCodeFenceBaseOffsets;
        }
        const orderedKeys = [...tier1Keys, ...tier2Keys];
        if (orderedKeys.length > 0) {
          anchor.candidateRowKeys = orderedKeys.slice(0, MAX_SPLIT_TURN_CANDIDATE_ROWS);
          anchor.pendingCandidateRowKeys =
            orderedKeys.length > MAX_SPLIT_TURN_CANDIDATE_ROWS
              ? orderedKeys.slice(MAX_SPLIT_TURN_CANDIDATE_ROWS)
              : undefined;
          anchor.matchedVisibleRowKey = undefined;
          anchor.ambiguousSplitTurn = undefined;
        } else {
          anchor.candidateRowKeys = undefined;
          anchor.pendingCandidateRowKeys = undefined;
          anchor.matchedVisibleRowKey = undefined;
          anchor.ambiguousSplitTurn = undefined;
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

  refreshNestedScroll(scrollTarget: HTMLElement): void {
    const anchor = this.anchor;
    const element = this.host.scrollElement;
    if (
      !element ||
      !this.ownsReader ||
      !anchor ||
      !isLiveStreamMessageKey(anchor.messageKey) ||
      !element.contains(scrollTarget)
    ) {
      return;
    }
    const liveBubble = anchor.messageKey ? this.bubble(element, anchor.messageKey) : undefined;
    const touchesAnchor =
      (anchor.element !== null &&
        (scrollTarget.contains(anchor.element) || anchor.element.contains(scrollTarget))) ||
      (liveBubble !== undefined && liveBubble.contains(scrollTarget));
    if (!touchesAnchor) {
      return;
    }
    this.capture();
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
    let targetRawTextMatch: string | undefined;
    let startsInsideJsonString: JsonStringState | undefined;
    let liveJsonSource: boolean | undefined;
    let targetRangeInset = 0;
    let horizontalScrollLeft: number | undefined;
    let collapsedSummaryKind: CollapsedSummaryKind | undefined;
    let codeBlockExpanded: boolean | undefined;
    let codeBlockWrapped: boolean | undefined;
    let codeBlockJsonRaw: boolean | undefined;
    let codeBlockSourceViewport: Element | undefined;
    let codeBlockSourceAnchorNode: Text | undefined;
    let codeBlockSourceAnchorOffset: number | undefined;
    let codeBlockSourceAnchorTailChars: number | undefined;
    let codeBlockSourceAnchorSample: string | undefined;
    let codeBlockSourceLineIndex: number | undefined;
    let codeBlockSourceAnchorTopOffset: number | undefined;
    let codeBlockSourceAnchorLeftOffset: number | undefined;
    let sourceTextElement: HTMLElement | undefined;
    let sourceAnchorNode: Text | undefined;
    let sourceAnchorOffset: number | undefined;
    let knownRowMessageKeys: Set<string> | undefined;
    if (this.ownsReader && isLiveStreamMessageKey(messageKey)) {
      const boundary = textElement ?? target;
      let captureRoot: Element = widenCaptureRoot(target, boundary);
      let prefix = captureVisibleTextPrefix(
        captureRoot,
        MAX_ANCHOR_TEXT_CHARS,
        readingLine,
        boundary,
        target,
      );
      if (!prefix.text && readingLine > edge) {
        prefix = captureVisibleTextPrefix(
          captureRoot,
          MAX_ANCHOR_TEXT_CHARS,
          edge,
          boundary,
          target,
        );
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
      if (targetTextMatch && prefix.rawText && prefix.rawText !== targetTextMatch) {
        targetRawTextMatch = prefix.rawText;
      }
      if (targetTextMatch && prefix.startsInsideJsonString) {
        startsInsideJsonString = prefix.startsInsideJsonString;
      }
      if (targetTextMatch && prefix.liveJsonSource) {
        liveJsonSource = true;
      }
      if (targetTextMatch && prefix.firstRangeTop !== null) {
        targetRangeInset = prefix.firstRangeTop - top;
      }
      if (Math.abs(prefix.horizontalScrollLeft) > 0.5) {
        horizontalScrollLeft = prefix.horizontalScrollLeft;
      }
      if (prefix.collapsedSummaryKind) {
        collapsedSummaryKind = prefix.collapsedSummaryKind;
      }
      if (prefix.codeBlockExpanded) {
        codeBlockExpanded = true;
      }
      if (prefix.codeBlockWrapped) {
        codeBlockWrapped = true;
      }
      if (prefix.codeBlockJsonRaw) {
        codeBlockJsonRaw = true;
      }
      if (prefix.codeBlockSourceViewport) {
        codeBlockSourceViewport = prefix.codeBlockSourceViewport;
        codeBlockSourceAnchorNode = prefix.codeBlockSourceAnchorNode;
        codeBlockSourceAnchorOffset = prefix.codeBlockSourceAnchorOffset;
        codeBlockSourceAnchorTailChars = prefix.codeBlockSourceAnchorTailChars;
        codeBlockSourceAnchorSample = prefix.codeBlockSourceAnchorSample;
        codeBlockSourceLineIndex = prefix.codeBlockSourceLineIndex;
        codeBlockSourceAnchorTopOffset = prefix.codeBlockSourceAnchorTopOffset;
        codeBlockSourceAnchorLeftOffset = prefix.codeBlockSourceAnchorLeftOffset;
      } else if (
        textElement &&
        prefix.firstAnchorNode &&
        prefix.firstAnchorOffset !== undefined &&
        !collapsedSummaryKind
      ) {
        sourceTextElement = textElement;
        sourceAnchorNode = prefix.firstAnchorNode;
        sourceAnchorOffset = prefix.firstAnchorOffset;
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
      targetRawTextMatch,
      startsInsideJsonString,
      liveJsonSource,
      liveBubbleElement:
        targetTextMatch && liveJsonSource === undefined && bubbleInRow ? bubbleInRow : undefined,
      targetRangeInset,
      horizontalScrollLeft,
      collapsedSummaryKind,
      codeBlockExpanded,
      codeBlockWrapped,
      codeBlockJsonRaw,
      codeBlockSourceViewport,
      codeBlockSourceAnchorNode,
      codeBlockSourceAnchorOffset,
      codeBlockSourceAnchorTailChars,
      codeBlockSourceAnchorSample,
      codeBlockSourceLineIndex,
      codeBlockSourceAnchorTopOffset,
      codeBlockSourceAnchorLeftOffset,
      sourceTextElement,
      sourceAnchorNode,
      sourceAnchorOffset,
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
        mounted(bubble.closest(".chat-virtual-row"))
      ) {
        return bubble;
      }
    }
    return undefined;
  }

  private liveSegmentSiblings(
    anchor: Anchor,
    sourceTextOverride?: HTMLElement,
  ): { earlier: HTMLElement[]; hasLater: boolean } | undefined {
    const sourceText = sourceTextOverride ?? anchor.sourceTextElement;
    const baseTurnKey = anchor.rowKey ? turnKeyForRowKey(anchor.rowKey) : null;
    if (!sourceText?.isConnected || !baseTurnKey) {
      return undefined;
    }
    const element = this.host.scrollElement;
    if (!element) {
      return undefined;
    }
    const turnRows: HTMLElement[] = [];
    for (const [key, candidateRow] of this.host.virtualizer.elementsCache) {
      if (
        typeof key === "string" &&
        turnKeyForRowKey(key) === baseTurnKey &&
        mounted(candidateRow) &&
        element.contains(candidateRow)
      ) {
        turnRows.push(candidateRow);
      }
    }
    if (turnRows.length === 0) {
      return undefined;
    }
    const earlier: HTMLElement[] = [];
    let hasLater = false;
    for (const bubble of this.bubbles(element)) {
      const key = bubble.dataset.messageId;
      if (
        !key ||
        !isLiveStreamMessageKey(key) ||
        !turnRows.some((turnRow) => turnRow.contains(bubble))
      ) {
        continue;
      }
      const textEl = this.bubbleTextElement(bubble);
      if (!textEl || textEl === sourceText) {
        continue;
      }
      const pos = sourceText.compareDocumentPosition(textEl);
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
        earlier.push(textEl);
      } else if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        hasLater = true;
      }
    }
    return { earlier, hasLater };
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
        collapsedDetails: HTMLDetailsElement | null;
        expandCodeViewport: Element | null;
      }
    | undefined {
    if (anchor.ambiguousSplitTurn) {
      return undefined;
    }
    const baseTurnKey = anchor.rowKey ? turnKeyForRowKey(anchor.rowKey) : null;
    if (!baseTurnKey) {
      return undefined;
    }
    const turnRows: HTMLElement[] = [];
    for (const [key, candidateRow] of this.host.virtualizer.elementsCache) {
      if (
        typeof key === "string" &&
        turnKeyForRowKey(key) === baseTurnKey &&
        mounted(candidateRow) &&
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
    const collapsedSummaryKind = anchor.collapsedSummaryKind;
    const codeBlockExpanded = Boolean(anchor.codeBlockExpanded);
    const codeBlockWrapped = Boolean(anchor.codeBlockWrapped);
    const codeBlockJsonRaw = Boolean(anchor.codeBlockJsonRaw);
    const codeBlockSourceSignature = resolveAnchorCodeBlockSourceSignature(anchor);
    const codeSignatureCache = codeBlockSourceSignature
      ? (anchor.codeSignatureCache ??= new Map<Element, CodeBlockSignature | undefined>())
      : undefined;
    const codePrefixSignatureCache = codeBlockSourceSignature
      ? (anchor.codePrefixSignatureCache ??= new Map<Element, CodeBlockSignature | undefined>())
      : undefined;
    const passNodeOffsets = codeBlockSourceSignature
      ? new Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>()
      : undefined;
    const temporarilyWrapped = codeBlockWrapped ? new Set<Element>() : undefined;
    const temporarilyJsonRaw = codeBlockJsonRaw ? new Set<Element>() : undefined;
    const revertTemporaryWraps = (keepWrap?: Element | null, keepJsonRaw?: Element | null) => {
      if (temporarilyWrapped) {
        for (const vp of temporarilyWrapped) {
          if (vp !== keepWrap) {
            wrapMarkdownCodeBlock(vp, false);
          }
        }
      }
      if (temporarilyJsonRaw) {
        for (const vp of temporarilyJsonRaw) {
          if (vp !== keepJsonRaw) {
            setMarkdownCodeBlockJsonRaw(vp, false);
          }
        }
      }
    };
    const viewportWidth = element.clientWidth;
    if (anchor.evaluatedMissViewportWidth !== viewportWidth) {
      anchor.evaluatedNonMatchingExactKeys?.clear();
      anchor.evaluatedNonMatchingPrefixKeys?.clear();
      if (anchor.evaluatedMissViewportWidth !== undefined) {
        anchor.matchedVisibleRowKey = undefined;
        anchor.matchedPrefixRowKey = undefined;
        anchor.prefixMatchAmbiguous = undefined;
      }
      anchor.evaluatedMissViewportWidth = viewportWidth;
    }
    const liveJsonSource = resolveAnchorLiveJsonSource(anchor);
    const sourceOccurrence = codeBlockSourceSignature
      ? undefined
      : resolveAnchorSourceOccurrenceIndex(anchor, expected);
    const evaluateCandidates = (allowCodeExtension: boolean, skipMatchedRowKey?: string) => {
      const structuralFenceOrdinals =
        codeBlockSourceSignature?.fenceOccurrenceIndex !== undefined
          ? new Map<Element, number>()
          : undefined;
      const rowNextFenceOrdinal = structuralFenceOrdinals ? new Map<string, number>() : undefined;
      const bubbleViewportCache = structuralFenceOrdinals
        ? (anchor.cachedBubbleCodeViewports ??= new WeakMap())
        : undefined;
      let totalMatches = skipMatchedRowKey ? 1 : 0;
      let matchedRowKey: string | undefined = skipMatchedRowKey;
      let matched:
        | {
            bubble: HTMLElement;
            rangeTop: number;
            matchedElement: Element | null;
            horizontalScrollport: HTMLElement | null;
            collapsedDetails: HTMLDetailsElement | null;
            expandCodeViewport: Element | null;
            wrapCodeViewport: Element | null;
            jsonRawCodeViewport: Element | null;
          }
        | undefined;
      for (const bubble of added) {
        const textElement = this.bubbleTextElement(bubble);
        if (!textElement) {
          continue;
        }
        const bubbleKey = bubble.dataset.messageId;
        const bRowKey =
          bubble.closest<HTMLElement>(".chat-virtual-row")?.dataset.virtualRowKey ?? "";
        const nonMatchingCache = allowCodeExtension
          ? anchor.evaluatedNonMatchingPrefixKeys
          : anchor.evaluatedNonMatchingExactKeys;
        if (structuralFenceOrdinals && rowNextFenceOrdinal) {
          const startOrdinal =
            rowNextFenceOrdinal.get(bRowKey) ??
            anchor.fragmentCodeFenceBaseOffsets?.get(bRowKey) ??
            0;
          const endOrdinal = mapCodeViewportOrdinals(
            textElement,
            startOrdinal,
            structuralFenceOrdinals,
            Boolean(codeBlockSourceSignature?.isBareJson),
            bubbleViewportCache,
          );
          rowNextFenceOrdinal.set(bRowKey, endOrdinal);
        }
        if (skipMatchedRowKey && bRowKey === skipMatchedRowKey) {
          continue;
        }
        if (bubbleKey && nonMatchingCache?.has(bubbleKey)) {
          continue;
        }
        const {
          count,
          firstTop,
          firstElement,
          firstHorizontalScrollport,
          firstCollapsedDetails,
          firstExpandCodeViewport,
          firstWrapCodeViewport,
          firstJsonRawCodeViewport,
        } = countTextRangeMatches(
          textElement,
          expected,
          horizontalScrollLeft,
          collapsedSummaryKind,
          anchor.targetRawTextMatch,
          anchor.startsInsideJsonString ?? false,
          liveJsonSource,
          codeBlockSourceSignature,
          codeBlockExpanded,
          codeBlockWrapped,
          codeSignatureCache,
          temporarilyWrapped,
          allowCodeExtension,
          codePrefixSignatureCache,
          sourceOccurrence?.occurrenceIndex,
          sourceOccurrence?.segmentText,
          sourceOccurrence?.segmentOrdinal,
          passNodeOffsets,
          codeBlockJsonRaw,
          temporarilyJsonRaw,
          structuralFenceOrdinals,
        );
        if (count === 0) {
          if (bubbleKey) {
            if (allowCodeExtension) {
              (anchor.evaluatedNonMatchingPrefixKeys ??= new Set()).add(bubbleKey);
            } else {
              (anchor.evaluatedNonMatchingExactKeys ??= new Set()).add(bubbleKey);
            }
          }
          continue;
        }
        totalMatches += count;
        if (totalMatches > 1) {
          return { totalMatches: 2, matchedRowKey: undefined, matched: undefined };
        }
        if (firstTop !== null) {
          matchedRowKey =
            bubble.closest<HTMLElement>(".chat-virtual-row")?.dataset.virtualRowKey ?? undefined;
          matched = {
            bubble,
            rangeTop: firstTop,
            matchedElement: firstElement,
            horizontalScrollport: firstHorizontalScrollport,
            collapsedDetails: firstCollapsedDetails,
            expandCodeViewport: firstExpandCodeViewport,
            wrapCodeViewport: firstWrapCodeViewport ?? null,
            jsonRawCodeViewport: firstJsonRawCodeViewport ?? null,
          };
        }
      }
      return { totalMatches, matchedRowKey, matched };
    };
    const activeCandidates = anchor.candidateRowKeys ?? [];
    const activeMounted = activeCandidates.every((key) => {
      const row = this.host.virtualizer.elementsCache.get(key);
      return mounted(row) && element.contains(row);
    });
    const hasMorePending = Boolean(
      anchor.pendingCandidateRowKeys && anchor.pendingCandidateRowKeys.length > 0,
    );
    if (activeCandidates.length > 0 && !activeMounted) {
      return undefined;
    }
    let result = evaluateCandidates(
      false,
      hasMorePending ? anchor.matchedVisibleRowKey : undefined,
    );
    if (result.totalMatches > 1) {
      revertTemporaryWraps();
      anchor.ambiguousSplitTurn = true;
      anchor.candidateRowKeys = undefined;
      anchor.pendingCandidateRowKeys = undefined;
      anchor.matchedVisibleRowKey = undefined;
      anchor.matchedPrefixRowKey = undefined;
      anchor.prefixMatchAmbiguous = undefined;
      this.host.refreshCandidateRange?.();
      return undefined;
    }
    if (hasMorePending) {
      if (result.totalMatches === 1 && result.matchedRowKey) {
        anchor.matchedVisibleRowKey = result.matchedRowKey;
        anchor.matchedPrefixRowKey = undefined;
        anchor.prefixMatchAmbiguous = undefined;
      } else if (
        result.totalMatches === 0 &&
        codeBlockSourceSignature &&
        !anchor.matchedVisibleRowKey &&
        !anchor.prefixMatchAmbiguous
      ) {
        const prefixResult = evaluateCandidates(true);
        if (prefixResult.totalMatches > 1) {
          anchor.prefixMatchAmbiguous = true;
          anchor.matchedPrefixRowKey = undefined;
        } else if (prefixResult.totalMatches === 1 && prefixResult.matchedRowKey) {
          anchor.matchedPrefixRowKey = prefixResult.matchedRowKey;
        }
      }
      revertTemporaryWraps();
      const keepKey =
        anchor.matchedVisibleRowKey ??
        (!anchor.prefixMatchAmbiguous ? anchor.matchedPrefixRowKey : undefined);
      const keepKeys = keepKey ? [keepKey] : [];
      const slots = Math.max(1, MAX_SPLIT_TURN_CANDIDATE_ROWS - keepKeys.length);
      const nextSlice = anchor.pendingCandidateRowKeys!.splice(0, slots);
      if (anchor.pendingCandidateRowKeys!.length === 0) {
        anchor.pendingCandidateRowKeys = undefined;
      }
      anchor.candidateRowKeys = [...keepKeys, ...nextSlice];
      if (this.host.refreshCandidateRange) {
        this.host.refreshCandidateRange();
      } else {
        this.host.virtualizer.options.onChange?.(this.host.virtualizer, false);
      }
      return undefined;
    }
    if (result.totalMatches === 0 && codeBlockSourceSignature && !anchor.prefixMatchAmbiguous) {
      result = evaluateCandidates(true);
    }
    const { totalMatches, matched } = result;
    if (totalMatches > 1) {
      revertTemporaryWraps();
      anchor.ambiguousSplitTurn = true;
      anchor.candidateRowKeys = undefined;
      anchor.pendingCandidateRowKeys = undefined;
      anchor.matchedVisibleRowKey = undefined;
      anchor.matchedPrefixRowKey = undefined;
      anchor.prefixMatchAmbiguous = undefined;
      this.host.refreshCandidateRange?.();
      return undefined;
    }
    if (totalMatches === 1 && matched) {
      revertTemporaryWraps(matched.wrapCodeViewport, matched.jsonRawCodeViewport);
      return matched;
    }
    revertTemporaryWraps();
    anchor.candidateRowKeys = undefined;
    anchor.matchedVisibleRowKey = undefined;
    anchor.matchedPrefixRowKey = undefined;
    anchor.prefixMatchAmbiguous = undefined;
    return undefined;
  }

  private hasPendingCandidateMount(anchor: Anchor, element: HTMLDivElement): boolean {
    if (!isLiveStreamMessageKey(anchor.messageKey)) {
      return false;
    }
    if (anchor.pendingCandidateRowKeys && anchor.pendingCandidateRowKeys.length > 0) {
      return true;
    }
    const active = anchor.candidateRowKeys;
    if (!active || active.length === 0) {
      return false;
    }
    return active.some((key) => {
      const row = this.host.virtualizer.elementsCache.get(key);
      return !mounted(row) || !element.contains(row);
    });
  }

  private resolve(anchor: Anchor, element: HTMLDivElement): number | null {
    const live = anchor.element;
    if (live?.isConnected && element.contains(live) && mounted(live.closest(".chat-virtual-row"))) {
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
            collapsedDetails,
            expandCodeViewport,
          } = replacement;
          if (expandCodeViewport) {
            expandMarkdownCodeBlock(expandCodeViewport);
            const currentLogical = this.logicalOffset(element);
            if (currentLogical < anchor.logical) {
              anchor.logical = currentLogical;
            }
          }
          if (collapsedDetails) {
            collapsedDetails.open = false;
          }
          if (horizontalScrollport && anchor.horizontalScrollLeft) {
            horizontalScrollport.scrollLeft = anchor.horizontalScrollLeft;
          }
          const resolvedTop =
            collapsedDetails && matchedElement
              ? matchedElement.getBoundingClientRect().top
              : rangeTop - anchor.targetRangeInset;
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
            anchor.targetRawTextMatch = undefined;
            anchor.startsInsideJsonString = undefined;
            anchor.liveJsonSource = undefined;
            anchor.targetRangeInset = 0;
            anchor.horizontalScrollLeft = undefined;
            anchor.collapsedSummaryKind = undefined;
            anchor.codeBlockExpanded = undefined;
            anchor.codeBlockWrapped = undefined;
            anchor.codeBlockJsonRaw = undefined;
            anchor.codeBlockSourceSignature = undefined;
            anchor.codeBlockSourceViewport = undefined;
            anchor.codeBlockSourceAnchorNode = undefined;
            anchor.codeBlockSourceAnchorOffset = undefined;
            anchor.codeBlockSourceAnchorTailChars = undefined;
            anchor.codeBlockSourceAnchorSample = undefined;
            anchor.codeBlockSourceLineIndex = undefined;
            anchor.codeBlockSourceAnchorTopOffset = undefined;
            anchor.codeBlockSourceAnchorLeftOffset = undefined;
            anchor.sourceTextElement = undefined;
            anchor.sourceAnchorNode = undefined;
            anchor.sourceAnchorOffset = undefined;
            anchor.sourceOccurrenceIndex = undefined;
            anchor.sourceSegmentText = undefined;
            anchor.sourceSegmentOrdinal = undefined;
            anchor.codeSignatureCache = undefined;
            anchor.codePrefixSignatureCache = undefined;
            anchor.fragmentCodeFenceBaseOffsets = undefined;
            anchor.candidateRowKeys = undefined;
            anchor.pendingCandidateRowKeys = undefined;
            anchor.matchedVisibleRowKey = undefined;
            anchor.matchedPrefixRowKey = undefined;
            anchor.prefixMatchAmbiguous = undefined;
            anchor.evaluatedMissViewportWidth = undefined;
            anchor.evaluatedNonMatchingExactKeys = undefined;
            anchor.evaluatedNonMatchingPrefixKeys = undefined;
            anchor.cachedBubbleCodeViewports = undefined;
          }
          return resolvedTop;
        }
        if (this.hasPendingCandidateMount(anchor, element)) {
          return null;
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
    return mounted(row) ? row.getBoundingClientRect().top + anchor.rowOffset : null;
  }

  queueReconcile(): void {
    this.host.renderer.queueAfterCommit(this.reconcile);
  }

  readonly reconcile = (): void => {
    const element = this.host.scrollElement;
    if (!element?.clientHeight) {
      return;
    }
    this.host.measureMountedRows();
    stickTranscriptBlock(element, this.host.renderer);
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
      if (!anchor.pinned && !this.hasPendingCandidateMount(anchor, element)) {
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
    const top = transcriptViewportTop(element, this.host.renderer);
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
    const { virtualizer, layout, scrollElement } = this.host;
    if (!retire && !scrollElement?.clientHeight) {
      return;
    }
    const key = this.anchor?.rowKey;
    const row = key ? virtualizer.elementsCache.get(key) : undefined;
    const items = virtualizer.getVirtualItems();
    const item = items.find((candidate) => candidate.key === key);
    let first: HTMLElement | undefined;
    let firstItem: (typeof items)[number] | undefined;
    for (const candidate of items) {
      const element = virtualizer.elementsCache.get(candidate.key);
      if (mounted(element)) {
        first = element;
        firstItem = candidate;
        break;
      }
    }
    if (!mounted(row) || !item || !first || !firstItem) {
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
    const element = this.host.scrollElement;
    const offset = element?.scrollTop;
    const own =
      offset === this.writtenOffset || offset === this.host.offsetState.maintenanceScrollOffset;
    this.writtenOffset = null;
    this.reconcile();
    this.settle();
    const currentAnchor = this.anchor;
    let pendingClamp = false;
    if (
      !own &&
      element !== null &&
      currentAnchor !== null &&
      !this.host.offsetState.touchActive &&
      offset !== undefined &&
      this.hasPendingCandidateMount(currentAnchor, element)
    ) {
      const maxOffset = maxTranscriptScrollOffset(element);
      pendingClamp = maxOffset !== null && offset >= maxOffset - 0.5;
    }
    if (pendingClamp && currentAnchor && element) {
      currentAnchor.logical = this.logicalOffset(element);
    } else if (!own) {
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
    const atRequestedStart = shift > 0 && offset <= 0 && this.host.offsetState.inputTargetsStart;
    const reachesStart = atRequestedStart || (shift < 0 && offset + shift <= 0);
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
    if (!atRequestedStart) {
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
    const { columnElement: column } = this.host.renderer;
    const margin = this.columnShift ? `${-this.columnShift}px` : "";
    if (!column || column.style.marginTop === margin) {
      return;
    }
    column.style.marginTop = margin;
    if (this.host.scrollElement) {
      stickTranscriptBlock(this.host.scrollElement, this.host.renderer);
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
