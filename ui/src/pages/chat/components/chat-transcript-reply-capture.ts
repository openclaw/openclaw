import {
  type ClipBox,
  MAX_LINE_REWIND_STEPS,
  collectAncestorClips,
  findVisibleEndOffset,
  findVisibleStartOffset,
  isInsideJsonStringAtOffset,
  isLiveJsonCaptureSource,
  isRenderedElement,
  rangeFitsClips,
} from "./chat-transcript-reply-geometry.ts";
import { findClosedDetailsSummary } from "./chat-transcript-reply-match.ts";
import type { CollapsedSummaryKind, JsonStringState } from "./chat-transcript-reply-source.ts";

export function widenCaptureRoot(target: Element, boundary: Element): Element {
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

export function captureVisibleTextPrefix(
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
