import type {
  Anchor,
  CodeBlockSignature,
  CodeNodeOffsetEntry,
} from "./chat-transcript-reply-source.ts";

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
      band.push({
        node: entry.node,
        baseOffset: entry.baseOffset,
        startIdx: entry.len - needle.length,
        endIdx: entry.len,
      });
      continue;
    }
    if (i > lo && entry.len > afterMargin) {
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

export function codeBlockSignatureMatches(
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

export function mapCodeViewportOrdinals(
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

export function resolveAnchorCodeBlockSourceSignature(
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
