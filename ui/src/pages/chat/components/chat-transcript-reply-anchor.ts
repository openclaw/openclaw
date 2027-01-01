import {
  expandMarkdownCodeBlock,
  setMarkdownCodeBlockJsonRaw,
  wrapMarkdownCodeBlock,
} from "../../../components/markdown-code-blocks.ts";
import { captureVisibleTextPrefix, widenCaptureRoot } from "./chat-transcript-reply-capture.ts";
import {
  mapCodeViewportOrdinals,
  resolveAnchorCodeBlockSourceSignature,
} from "./chat-transcript-reply-code.ts";
import { countTextRangeMatches } from "./chat-transcript-reply-match.ts";
import {
  type Anchor,
  type CodeBlockSignature,
  type CodeNodeOffsetEntry,
  resolveAnchorLiveJsonSource,
  resolveAnchorSourceOccurrenceIndex,
} from "./chat-transcript-reply-source.ts";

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

export type ReplyAnchor = {
  turn: string;
  width: number;
  known: Set<string>;
  siblings: { earlier: HTMLElement[]; hasLater: boolean };
  source: Anchor;
};

function turnBubbles(content: HTMLElement, turn: string): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const row of content.children) {
    if (
      !(row instanceof HTMLElement) ||
      row.dataset.retained !== undefined ||
      !row.dataset.virtualRowKey ||
      turnKeyForRowKey(row.dataset.virtualRowKey) !== turn
    ) {
      continue;
    }
    for (const bubble of row.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const key = bubble.dataset.messageId;
      if (
        key &&
        !key.startsWith(EPHEMERAL_REASONING_PREFIX) &&
        !bubble.parentElement?.closest("[data-message-id]")
      ) {
        result.push(bubble);
      }
    }
  }
  return result;
}

export function captureReplyAnchor(
  target: HTMLElement,
  content: HTMLElement,
  line: number,
): ReplyAnchor | undefined {
  const bubble = target.closest<HTMLElement>("[data-message-id]");
  if (!bubble || !isLiveStreamMessageKey(bubble.dataset.messageId)) {
    return undefined;
  }
  const rowKey = bubble.closest<HTMLElement>("[data-virtual-row-key]")?.dataset.virtualRowKey;
  const textElement =
    target.closest<HTMLElement>(".chat-text") ?? bubble.querySelector<HTMLElement>(".chat-text");
  if (!rowKey || !textElement || !textElement.contains(target)) {
    return undefined;
  }
  const root = widenCaptureRoot(target, textElement);
  const hit = captureVisibleTextPrefix(root, MAX_ANCHOR_TEXT_CHARS, line, textElement, target);
  if (!hit.text || hit.firstRangeTop === null) {
    return undefined;
  }
  const turn = turnKeyForRowKey(rowKey);
  const known = new Set<string>();
  const earlier: HTMLElement[] = [];
  let hasLater = false;
  for (const other of turnBubbles(content, turn)) {
    const key = other.dataset.messageId;
    if (!key || bubble === other) {
      continue;
    }
    if (!isLiveStreamMessageKey(key)) {
      known.add(key);
      continue;
    }
    const text = other.querySelector<HTMLElement>(".chat-text");
    if (!text) {
      continue;
    }
    if (bubble.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING) {
      earlier.push(text);
    } else {
      hasLater = true;
    }
  }
  const source: Anchor = {
    ...hit,
    targetTextMatch: hit.text,
    targetRawTextMatch: hit.rawText,
    targetRangeInset: hit.firstRangeTop - target.getBoundingClientRect().top,
    liveBubbleElement: bubble,
    liveJsonSource: hit.liveJsonSource || undefined,
    sourceTextElement: textElement,
    sourceAnchorNode: hit.firstAnchorNode,
    sourceAnchorOffset: hit.firstAnchorOffset,
  };
  return { turn, width: content.clientWidth, known, siblings: { earlier, hasLater }, source };
}

export function resolveReplyAnchor(
  reply: ReplyAnchor,
  content: HTMLElement,
): { element: HTMLElement; top: number } | undefined {
  const { source: anchor, turn, siblings, known } = reply;
  const expected = anchor.targetTextMatch;
  const added = turnBubbles(content, turn).filter((bubble) => {
    const key = bubble.dataset.messageId;
    return key && !isLiveStreamMessageKey(key) && !known.has(key);
  });
  if (!expected || !added.length) {
    return undefined;
  }
  const {
    horizontalScrollLeft = 0,
    collapsedSummaryKind,
    codeBlockExpanded = false,
    codeBlockWrapped = false,
    codeBlockJsonRaw = false,
  } = anchor;
  const codeBlockSourceSignature = resolveAnchorCodeBlockSourceSignature(anchor, siblings.earlier);
  const sourceOccurrence = codeBlockSourceSignature
    ? undefined
    : resolveAnchorSourceOccurrenceIndex(anchor, expected, siblings);
  const liveJsonSource = resolveAnchorLiveJsonSource(anchor);
  const codeSignatureCache = new Map<Element, CodeBlockSignature | undefined>();
  const codePrefixSignatureCache = new Map<Element, CodeBlockSignature | undefined>();
  const passNodeOffsets = new Map<Element, WeakMap<Text, CodeNodeOffsetEntry>>();
  const temporarilyWrapped = codeBlockWrapped ? new Set<Element>() : undefined;
  const temporarilyJsonRaw = codeBlockJsonRaw ? new Set<Element>() : undefined;
  const evaluate = (allowCodeExtension: boolean) => {
    const structuralFenceOrdinals =
      codeBlockSourceSignature?.fenceOccurrenceIndex !== undefined
        ? new Map<Element, number>()
        : undefined;
    let ordinal = 0;
    let found: ReturnType<typeof countTextRangeMatches> | undefined;
    for (const bubble of added) {
      const textElement = bubble.querySelector<HTMLElement>(".chat-text");
      if (!textElement) {
        continue;
      }
      if (structuralFenceOrdinals) {
        ordinal = mapCodeViewportOrdinals(
          textElement,
          ordinal,
          structuralFenceOrdinals,
          Boolean(codeBlockSourceSignature?.isBareJson),
        );
      }
      const match = countTextRangeMatches(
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

      if (!match.count) {
        continue;
      }
      if (found || match.count > 1) {
        return null;
      }
      found = { ...match, firstElement: match.firstElement ?? textElement };
    }
    return found;
  };
  const exact = evaluate(false);
  const match = exact === undefined && codeBlockSourceSignature ? evaluate(true) : exact;
  for (const viewport of temporarilyWrapped ?? []) {
    if (viewport !== match?.firstWrapCodeViewport) {
      wrapMarkdownCodeBlock(viewport, false);
    }
  }
  for (const viewport of temporarilyJsonRaw ?? []) {
    if (viewport !== match?.firstJsonRawCodeViewport) {
      setMarkdownCodeBlockJsonRaw(viewport, false);
    }
  }
  if (!match || match.firstTop === null || !(match.firstElement instanceof HTMLElement)) {
    return undefined;
  }
  if (match.firstExpandCodeViewport) {
    expandMarkdownCodeBlock(match.firstExpandCodeViewport);
  }
  if (match.firstCollapsedDetails) {
    match.firstCollapsedDetails.open = false;
  }
  if (match.firstHorizontalScrollport && horizontalScrollLeft) {
    match.firstHorizontalScrollport.scrollLeft = horizontalScrollLeft;
  }
  const top = match.firstCollapsedDetails
    ? match.firstElement.getBoundingClientRect().top
    : match.firstTop - anchor.targetRangeInset;
  return { element: match.firstElement, top };
}
