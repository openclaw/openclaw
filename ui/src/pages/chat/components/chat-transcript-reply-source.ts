import { CODE_PREVIEW_LINE_COUNT } from "../../../components/markdown-code-highlight-chunks.ts";
import { parseMarkdownJson } from "../../../components/markdown-json.ts";
import { MARKDOWN_CONTROL_SELECTOR } from "./chat-transcript-reply-geometry.ts";
import { isRangeVisibleInAncestors } from "./chat-transcript-reply-match.ts";

export type JsonStringState = boolean | "unknown";
export type CollapsedSummaryKind = "json" | "markdown";

export type CodeBlockSignature = {
  lang: string;
  totalChars: number;
  h1: number;
  h2: number;
  anchorCharOffset?: number;
  fenceOccurrenceIndex?: number;
  isBareJson?: boolean;
};

export type CodeNodeOffsetEntry = {
  base: number;
  crOffsets: number[] | null;
};

export type Anchor = {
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
};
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

export function resolveAnchorSourceOccurrenceIndex(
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

export function resolveAnchorLiveJsonSource(anchor: Anchor): boolean {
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
