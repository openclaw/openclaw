import {
  setMarkdownCodeBlockJsonRaw,
  wrapMarkdownCodeBlock,
} from "../../../components/markdown-code-blocks.ts";
import { codeBlockSignatureMatches } from "./chat-transcript-reply-code.ts";
import {
  collectAncestorClips,
  extractLeadingJsonEntry,
  isLikelyJsonSnippet,
  isMarkdownControlElement,
  isRenderedElement,
  normalizeJsonStructure,
  rangeFitsClips,
} from "./chat-transcript-reply-geometry.ts";
import type {
  CodeBlockSignature,
  CodeNodeOffsetEntry,
  CollapsedSummaryKind,
  JsonStringState,
} from "./chat-transcript-reply-source.ts";

export function findClosedDetailsSummary(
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

export function isRangeVisibleInAncestors(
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

export function countTextRangeMatches(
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
