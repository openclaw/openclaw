import type { JsonStringState } from "./chat-transcript-reply-source.ts";

export const MAX_LINE_REWIND_STEPS = 16;
const MAX_JSON_QUOTE_SCAN_CHARS = 4096;
export const MARKDOWN_CONTROL_SELECTOR =
  ".code-block-header, .code-block-actions, .code-block-expand, .code-block-json-modes, .code-block-copy, .code-block-wrap, .code-block-json-mode, .markdown-table__actions";

export function isMarkdownControlElement(el: Element | null): boolean {
  return Boolean(el?.closest(MARKDOWN_CONTROL_SELECTOR));
}

export function isRenderedElement(el: Element | null, cache: Map<Element, boolean>): boolean {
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

export type ClipBox = {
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

export function collectAncestorClips(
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

export function rangeFitsClips(range: globalThis.Range, clips: readonly ClipBox[]): boolean {
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.height > 0 || rect.width > 0,
  );
  return rects.length > 0 && rects.every((rect) => rectFitsClips(rect, clips));
}

export function findVisibleEndOffset(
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

export function isLikelyJsonSnippet(text: string): boolean {
  return text.includes('"') && /[:{}[\],]/.test(text);
}

export function extractLeadingJsonEntry(compactJson: string): string | null {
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

export function isInsideJsonStringAtOffset(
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

export function isLiveJsonCaptureSource(firstNode: Text): boolean {
  return Boolean(
    firstNode.parentElement?.closest(
      ".code-block-json-tree, code.language-json, [data-reading-json-source='true']",
    ),
  );
}

export function normalizeJsonStructure(text: string, initialInString = false): string {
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

export function findVisibleStartOffset(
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
