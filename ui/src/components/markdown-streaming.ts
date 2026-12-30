import type { Token } from "markdown-it";
import remend, { type RemendOptions } from "remend";
import { isMarkdownFenceOpener } from "../../../packages/markdown-core/src/fences.js";
import {
  findMarkdownCodeSpans,
  findMarkdownCodeRegions,
} from "../../../packages/markdown-core/src/markdown-code-regions.js";
import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";
import {
  consumeMarkdownRawHtmlLine,
  findMarkdownRawHtmlRanges,
  walkMarkdownDisclosureTags,
  type MarkdownDetailsFrame,
  scanMarkdownDisclosureLine,
} from "./markdown-details.ts";
import { displayMathCloser, findUnescapedMathDelimiter, MAX_MATH_SCAN } from "./markdown-math.ts";
import { createMarkdownParser } from "./markdown-parser.ts";
import { MARKDOWN_PARSE_LIMIT } from "./markdown-render-options.ts";
import {
  streamingMarkdownState,
  type FenceMarker,
  type StreamingMarkdownCursor,
  type StreamingMarkdownLinkReferenceCandidate,
  type StreamingMarkdownSplit,
  type StreamingMarkdownState,
} from "./markdown-streaming-state.ts";

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FENCE_CONTAINER_PREFIX_RE = /^[ \t]{0,3}(?:(?:>\s?)|(?:(?:[-+*]|\d{1,9}[.)])[ \t]+))/;
const LIST_ITEM_OPEN_RE = /^[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/u;
const THEMATIC_BREAK_RE = /^ ?([-*_])(?:[ \t]*\1){2,}[ \t]*$/u;
const ROOT_LIST_MARKER_RE = /^ ?(?:([-+*])|(\d{1,9})([.)]))(?=[ \t]+\S)/u;
const ROOT_LIST_CONTENT_RE = /^ ?(?:[-+*]|\d{1,9}[.)]) {1,4}(?=\S)/u;
const LINK_REFERENCE_START_RE = /^[ \t]*\[/u;
// CommonMark labels allow at most 999 code points; UTF-16 can use two units each.
const MAX_LINK_REFERENCE_LABEL_LENGTH = 2_000;
const DISCLOSURE_LINE_CANDIDATE_RE = /^[ \t]*<\/?(?:details|summary)(?=[\s>])/iu;
const STREAMING_CONTAINER_TYPES = new Set([
  "bullet_list_open",
  "ordered_list_open",
  "blockquote_open",
]);

type StrippedMarkdownLine = { content: string; offset: number };

function scanLinkReferenceLabel(
  content: string,
  initialLength: number,
  openEnded: boolean,
): { closed: boolean; definition: boolean; labelLength: number } | null {
  let escaped = false;
  let labelLength = initialLength;
  for (let index = 0; index < content.length; index += 1) {
    const char = content.charAt(index);
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "[") {
      return null;
    } else if (char === "]") {
      const next = content.charAt(index + 1);
      if (next === ":") {
        return { closed: true, definition: true, labelLength };
      }
      if (next !== "" || !openEnded) {
        return { closed: true, definition: false, labelLength };
      }
      return { closed: false, definition: false, labelLength };
    }
    labelLength += 1;
    if (labelLength > MAX_LINK_REFERENCE_LABEL_LENGTH) {
      return null;
    }
  }
  return { closed: false, definition: false, labelLength };
}

function scanLinkReferenceCandidate(
  content: string,
  pending: StreamingMarkdownLinkReferenceCandidate | null,
  openEnded: boolean,
): { definition: boolean; pending: StreamingMarkdownLinkReferenceCandidate | null } {
  let state = pending && scanLinkReferenceLabel(content, pending.labelLength, openEnded);
  if (!state) {
    // A broken label can be followed by a definition after an intervening block.
    const start = LINK_REFERENCE_START_RE.exec(content)?.[0];
    if (start === undefined) {
      return { definition: false, pending: null };
    }
    state = scanLinkReferenceLabel(content.slice(start.length), 0, openEnded);
  }
  return {
    definition: Boolean(state?.closed && state.definition),
    pending: state && !state.closed ? { labelLength: state.labelLength } : null,
  };
}

function stripMarkdownContainerPrefixes(line: string): StrippedMarkdownLine {
  let current = line;
  let offset = 0;
  for (let index = 0; index < 8; index += 1) {
    const match = FENCE_CONTAINER_PREFIX_RE.exec(current)?.[0];
    if (!match) {
      return { content: current, offset };
    }
    current = current.slice(match.length);
    offset += match.length;
  }
  return { content: current, offset };
}

function getFenceMarker(line: string): FenceMarker | null {
  const { content, offset } = stripMarkdownContainerPrefixes(line);
  const match = FENCE_OPEN_RE.exec(content);
  const fence = match?.[1];
  if (!match || !fence || (fence.startsWith("`") && content.slice(match[0].length).includes("`"))) {
    return null;
  }
  return {
    length: fence.length,
    marker: fence.startsWith("`") ? "`" : "~",
    container: offset,
    quoted: /^ {0,3}>/u.test(line),
  };
}

function leavesFenceContainer(line: string, fence: FenceMarker): boolean {
  if (!fence.container || !line.trim()) {
    return false;
  }
  return fence.quoted ? !/^ {0,3}>/u.test(line) : line.search(/[^ \t]/u) < fence.container;
}

function isFenceClose(line: string, fence: FenceMarker): boolean {
  const trimmed = (fence.container ? stripMarkdownContainerPrefixes(line).content : line).replace(
    /[ \t]+$/u,
    "",
  );
  const match = FENCE_OPEN_RE.exec(trimmed);
  const marker = match?.[1];
  if (!match || !marker) {
    return false;
  }
  return (
    marker.charAt(0) === fence.marker &&
    marker.length >= fence.length &&
    trimmed.length === match[0].length
  );
}

function updateDetailsStack(
  line: string,
  stack: MarkdownDetailsFrame[],
  allowPendingSummary: boolean,
  codeSpans: ReadonlyArray<readonly [number, number]>,
  lineOffset: number,
): boolean {
  const stripped = stripMarkdownContainerPrefixes(line);
  const tags = scanMarkdownDisclosureLine(
    stripped.content,
    codeSpans,
    lineOffset + stripped.offset,
  );
  return tags ? walkMarkdownDisclosureTags(tags, stack, { allowPendingSummary }) : false;
}

export function hasStreamingMarkdownHtml(markdown: string): boolean {
  let index = markdown.indexOf("<");
  if (index === -1) {
    return false;
  }
  for (const [start, end] of findMarkdownCodeSpans(markdown)) {
    if (index < start) {
      return true;
    }
    if (index < end) {
      index = markdown.indexOf("<", end);
    }
    if (index === -1) {
      return false;
    }
  }
  return true;
}

function findStreamingCodeSpans(markdown: string, start: number): Array<[number, number]> {
  return findMarkdownCodeSpans(markdown.slice(start)).map(([from, to]) => [
    from + start,
    to + start,
  ]);
}

let streamingBlockParser: ReturnType<typeof createMarkdownParser> | undefined;

function findCompletedStreamingContainerBoundary(
  markdown: string,
  start: number,
  end: number,
): { boundary: number; containerOffset: number | null } | undefined {
  const source = markdown.slice(start, markdown.lastIndexOf("\n", end - 1) + 1);
  const rawHtmlLine = /^(?:[ \t]{0,3}<)/mu.exec(source);
  const containerSource = rawHtmlLine ? source.slice(0, rawHtmlLine.index) : source;
  if (!containerSource || containerSource.includes("<") || /\$\$|\\\[/u.test(containerSource)) {
    return undefined;
  }
  if (containerSource.length > MARKDOWN_PARSE_LIMIT) {
    return undefined;
  }
  const parser = (streamingBlockParser ??= createMarkdownParser());
  const tokens: Token[] = [];
  parser.block.parse(containerSource, parser, {}, tokens);
  const blocks = tokens.filter((token) => token.level === 0 && token.map);
  const first = blocks[0];
  const last = blocks.at(-1);
  if (!first || !STREAMING_CONTAINER_TYPES.has(first.type) || !last?.map || first === last) {
    return undefined;
  }
  let offset = start;
  for (let line = 0; line < last.map[0]; line++) {
    offset = markdown.indexOf("\n", offset) + 1;
  }
  if (STREAMING_CONTAINER_TYPES.has(last.type)) {
    return { boundary: offset, containerOffset: offset };
  }
  // A list past the unparsed raw HTML keeps the boundary pinned until it closes too.
  const laterList = new RegExp(LIST_ITEM_OPEN_RE, "mu").test(
    markdown.slice(start + containerSource.length),
  );
  return { boundary: offset, containerOffset: laterList ? offset : null };
}

function createStreamingRawHtmlScanner(
  markdown: string,
  start: number,
  getCodeSpans: () => ReadonlyArray<readonly [number, number]>,
  resumesRawHtml = false,
) {
  let ranges: Array<[number, number]> | undefined;
  let current = 0;
  return (line: string, index: number) => {
    const stripped = stripMarkdownContainerPrefixes(line);
    if (
      !ranges &&
      (resumesRawHtml ||
        (stripped.content.trimStart().startsWith("<") &&
          consumeMarkdownRawHtmlLine(
            stripped.content,
            { context: null },
            getCodeSpans(),
            index + stripped.offset,
          )))
    ) {
      ranges = findMarkdownRawHtmlRanges(
        markdown.slice(start),
        (streamingBlockParser ??= createMarkdownParser()),
      ).map(([from, to]) => [from + start, to + start]);
    }
    let range = ranges?.[current];
    while (range && range[1] <= index) {
      current += 1;
      range = ranges?.[current];
    }
    return range && range[0] <= index && index < range[1] ? range : undefined;
  };
}

const ROOT_HEADING_OR_QUOTE_RE = /^ ?(?:#{1,6}(?:[ \t]|$)|>)/u;
const PARTIAL_INTERRUPTING_MARKER_RE = /^ ?(?:#{1,6}|`{1,2}|`{3,}[^`]*|~{1,2})$/u;

function interruptsRootParagraph(line: string): boolean {
  return (
    ROOT_HEADING_OR_QUOTE_RE.test(line) || (/^ ?[`~]/u.test(line) && Boolean(getFenceMarker(line)))
  );
}

function followsClosedBlock(
  markdown: string,
  lineStart: number,
  lastLiteralOffset: number,
): boolean {
  if (lineStart === 0) {
    return false;
  }
  if (lastLiteralOffset === lineStart) {
    return true;
  }
  const previousStart = markdown.lastIndexOf("\n", lineStart - 2) + 1;
  const previous = stripMarkdownContainerPrefixes(markdown.slice(previousStart, lineStart - 1));
  return /^ {0,3}#{1,6}(?:[ \t]|$)/u.test(previous.content);
}

function rootListMarker(line: string): string | null {
  const match = ROOT_LIST_MARKER_RE.exec(line);
  return match ? (match[1] ?? match[3]!) : null;
}

function openingListMarker(markdown: string, lineStart: number, line: string): string | null {
  const order = ROOT_LIST_MARKER_RE.exec(line)?.[2];
  return order && order !== "1" && !followsBlankLine(markdown, lineStart)
    ? null
    : rootListMarker(line);
}

function scanStableStreamingMarkdown(
  markdownLocal: string,
  cursor: StreamingMarkdownCursor = {
    boundary: 0,
    containerOffset: null,
    hasLinkReferenceDefinition: false,
    index: 0,
    inRawHtml: false,
    lastLiteralOffset: 0,
    lineMode: null,
    listIndent: 0,
    listMarker: null,
    openFence: null,
    mathCloser: null,
    mathScanEnd: 0,
    mathStart: null,
    pendingLinkReference: null,
  },
): { cursor: StreamingMarkdownCursor; rawTail: boolean; result: StreamingMarkdownSplit } {
  let { boundary, containerOffset, hasLinkReferenceDefinition, index, lastLiteralOffset } = cursor;
  let lineMode = cursor.lineMode;
  let listMarker = cursor.listMarker;
  let listIndent = cursor.listIndent;
  let openFence = cursor.openFence;
  let mathCloser = cursor.mathCloser;
  let mathScanEnd = cursor.mathScanEnd;
  let mathStart = cursor.mathStart;
  let pendingLinkReference = cursor.pendingLinkReference;
  const detailsStack: MarkdownDetailsFrame[] = [];
  const codeStart = cursor.openFence
    ? 0
    : Math.min(cursor.lastLiteralOffset, cursor.containerOffset ?? cursor.lastLiteralOffset);
  const codeInput = markdownLocal.slice(codeStart);
  const codeRegions = / {4}|\t/u.test(codeInput)
    ? findMarkdownCodeRegions(codeInput).map((region) => ({
        start: region.start + codeStart,
        end: region.end + codeStart,
        block: region.block,
      }))
    : [];
  let codeSpans: ReturnType<typeof findMarkdownCodeSpans> | undefined = codeRegions.length
    ? codeRegions.map(({ start, end }) => [start, end])
    : undefined;
  const findRawHtmlRange = createStreamingRawHtmlScanner(
    markdownLocal,
    Math.min(cursor.boundary, cursor.containerOffset ?? cursor.boundary),
    () => (codeSpans ??= findStreamingCodeSpans(markdownLocal, containerOffset ?? boundary)),
    cursor.inRawHtml,
  );
  let inRawHtml = cursor.inRawHtml;
  let resumeCursor = cursor;
  let rawTail = false;
  let openMathStart = cursor.mathStart;

  while (index < markdownLocal.length) {
    const nextLineBreak = markdownLocal.indexOf("\n", index);
    const lineEnd = nextLineBreak === -1 ? markdownLocal.length : nextLineBreak + 1;
    if (lineMode) {
      index = lineEnd;
      lineMode = nextLineBreak === -1 ? lineMode : null;
      resumeCursor = {
        boundary,
        containerOffset,
        hasLinkReferenceDefinition,
        index,
        inRawHtml,
        lastLiteralOffset,
        lineMode,
        listIndent,
        listMarker,
        openFence,
        mathCloser,
        mathScanEnd,
        mathStart,
        pendingLinkReference,
      };
      continue;
    }
    const line = markdownLocal.slice(index, nextLineBreak === -1 ? lineEnd : nextLineBreak);
    if (mathCloser && (index >= mathScanEnd || isMarkdownFenceOpener(line))) {
      mathCloser = null;
      mathStart = null;
    }
    if (openFence && leavesFenceContainer(line, openFence)) {
      openFence = null;
      lastLiteralOffset = index;
    }
    const lineFence = openFence;
    const lineMath = mathCloser;
    let rawHtmlLine = false;

    if (openFence) {
      pendingLinkReference = null;
      if (isFenceClose(line, openFence)) {
        openFence = null;
        lastLiteralOffset = lineEnd;
        if (detailsStack.length === 0) {
          boundary = lineEnd;
        }
      }
    } else if (mathCloser && !findRawHtmlRange(line, index)) {
      pendingLinkReference = null;
      const content = line.trimStart();
      const closeIndex = findUnescapedMathDelimiter(content, mathCloser, 0);
      if (
        closeIndex >= 0 &&
        index + line.length - content.length + closeIndex < mathScanEnd &&
        !content.slice(closeIndex + 2).trim()
      ) {
        mathCloser = null;
        mathStart = null;
        if (detailsStack.length === 0 && nextLineBreak !== -1) {
          boundary = lineEnd;
        }
      }
    } else {
      const strippedLine = stripMarkdownContainerPrefixes(line);
      const rawHtmlRange = findRawHtmlRange(line, index);
      rawHtmlLine = rawHtmlRange !== undefined;
      const thematicBreak = nextLineBreak !== -1 && THEMATIC_BREAK_RE.test(line);
      const startsListItem = !thematicBreak && LIST_ITEM_OPEN_RE.test(line);
      const oversized =
        containerOffset !== null && markdownLocal.length - containerOffset > MARKDOWN_PARSE_LIMIT;
      const marker =
        oversized && startsListItem && nextLineBreak !== -1 ? rootListMarker(line) : null;
      if (marker !== null && marker === listMarker) {
        listIndent = ROOT_LIST_CONTENT_RE.exec(line)?.[0].length ?? listIndent;
      }
      const indent = /^ {0,3}/u.exec(line)![0].length;
      const outdentedBlock =
        oversized &&
        !startsListItem &&
        nextLineBreak !== -1 &&
        indent > 1 &&
        indent < listIndent &&
        (THEMATIC_BREAK_RE.test(line.slice(indent)) || interruptsRootParagraph(line.slice(indent)));
      if (
        containerOffset !== null &&
        !rawHtmlLine &&
        detailsStack.length === 0 &&
        ((!startsListItem &&
          /^ ?[^\s<]/u.test(line) &&
          (nextLineBreak !== -1 || !/^ ?[-+*_\d]/u.test(line)) &&
          ((line[0] !== " " && followsBlankLine(markdownLocal, index)) ||
            (oversized &&
              (thematicBreak ||
                interruptsRootParagraph(line) ||
                followsClosedBlock(markdownLocal, index, lastLiteralOffset))))) ||
          outdentedBlock ||
          (marker !== null && listMarker !== null && marker !== listMarker))
      ) {
        containerOffset = null;
        boundary = Math.max(boundary, index);
      }
      if (
        containerOffset === null &&
        startsListItem &&
        (!rawHtmlRange || rawHtmlRange[0] === index)
      ) {
        containerOffset = boundary;
        listMarker = openingListMarker(markdownLocal, index, line);
        listIndent = ROOT_LIST_CONTENT_RE.exec(line)?.[0].length ?? 0;
      }
      if (rawHtmlLine) {
        pendingLinkReference = null;
        lastLiteralOffset = lineEnd;
        const content = strippedLine.content.trimStart();
        rawTail = nextLineBreak === -1 && content.length > 0 && !content.startsWith("<");
      } else {
        const openingFence = getFenceMarker(line);
        if (openingFence) {
          pendingLinkReference = null;
          openFence = openingFence;
          lastLiteralOffset = lineEnd;
        } else {
          const content = line.trimStart();
          const closer = displayMathCloser(content);
          if (closer && findUnescapedMathDelimiter(content, closer, 2) < 0) {
            pendingLinkReference = null;
            mathCloser = closer;
            mathStart = index;
            mathScanEnd = index + line.length - content.length + 2 + MAX_MATH_SCAN;
          }
          if (DISCLOSURE_LINE_CANDIDATE_RE.test(strippedLine.content)) {
            pendingLinkReference = null;
            updateDetailsStack(
              line,
              detailsStack,
              false,
              (codeSpans ??= findStreamingCodeSpans(markdownLocal, containerOffset ?? boundary)),
              index,
            );
          }
          // Definitions inside disclosures resolve references anywhere in the reply.
          if (startsListItem) {
            pendingLinkReference = null;
          }
          const linkReference = scanLinkReferenceCandidate(
            strippedLine.content,
            pendingLinkReference,
            nextLineBreak === -1,
          );
          pendingLinkReference = linkReference.pending;
          if (linkReference.definition) {
            hasLinkReferenceDefinition = true;
            pendingLinkReference = null;
          }
          if (/^[ \t]*$/u.test(strippedLine.content)) {
            pendingLinkReference = null;
          }
          if (detailsStack.length === 0 && /^[ \t]*$/u.test(line)) {
            boundary = lineEnd;
          }
        }
      }
    }
    inRawHtml = rawHtmlLine;
    if (nextLineBreak !== -1 || !lineMath) {
      openMathStart = mathStart;
    }
    index = lineEnd;
    const settledBudget =
      containerOffset === null || markdownLocal.length - containerOffset > MARKDOWN_PARSE_LIMIT;
    if (
      detailsStack.length === 0 &&
      !rawHtmlLine &&
      (nextLineBreak !== -1 ||
        (settledBudget &&
          pendingLinkReference === null &&
          !mathCloser &&
          !lineMath &&
          !PARTIAL_INTERRUPTING_MARKER_RE.test(line) &&
          canResumeStreamingLine(line, lineFence)))
    ) {
      lineMode = nextLineBreak === -1 ? (lineFence ? "fence" : "plain") : null;
      resumeCursor = {
        boundary,
        containerOffset,
        hasLinkReferenceDefinition,
        index,
        inRawHtml,
        lastLiteralOffset,
        lineMode,
        listIndent,
        listMarker,
        openFence,
        mathCloser,
        mathScanEnd,
        mathStart,
        pendingLinkReference,
      };
    }
  }

  // Unclosed math parses as ordinary blocks, which must not retire the surrounding list.
  if (containerOffset !== null && !hasLinkReferenceDefinition) {
    const retired = findCompletedStreamingContainerBoundary(
      markdownLocal,
      containerOffset,
      openMathStart ?? markdownLocal.length,
    );
    if (retired) {
      containerOffset = retired.containerOffset;
      boundary = Math.max(boundary, retired.boundary);
      resumeCursor = {
        ...resumeCursor,
        containerOffset,
        boundary: Math.max(resumeCursor.boundary, retired.boundary),
      };
    }
  }

  if (hasLinkReferenceDefinition) {
    boundary = 0;
  } else if (containerOffset !== null) {
    boundary = Math.min(boundary, containerOffset);
  }

  let lastLiteralEnd = lastLiteralOffset;
  for (const region of codeRegions) {
    if (!region.block) {
      continue;
    }
    if (region.start < boundary && boundary < region.end) {
      boundary = region.start;
    }
    lastLiteralEnd = Math.max(lastLiteralEnd, region.end);
  }

  return {
    cursor: resumeCursor,
    rawTail,
    result: {
      boundary,
      tailRepairStart: openFence || mathCloser ? null : Math.max(boundary, lastLiteralEnd),
      requiresWholeReplyParse: hasLinkReferenceDefinition,
    },
  };
}

function followsBlankLine(markdown: string, lineStart: number): boolean {
  const previousStart = markdown.lastIndexOf("\n", lineStart - 2) + 1;
  return lineStart > 0 && !markdown.slice(previousStart, lineStart).trim();
}

const HTML_CLASSIFICATION_LIMIT = 32;
const htmlClassifications = new Map<string, boolean>();

function rememberStreamingMarkdownHtml(markdown: string, html: boolean): boolean {
  htmlClassifications.delete(markdown);
  htmlClassifications.set(markdown, html);
  pruneMapToMaxSize(htmlClassifications, HTML_CLASSIFICATION_LIMIT);
  return html;
}

/** Whether rendering the appendix on its own yields the same blocks as rendering both together. */
export function canAppendStreamingMarkdown(previous: string, next: string): boolean {
  if (!previous.endsWith("\n") || !next.startsWith(previous)) {
    return false;
  }
  const previousHtml = rememberStreamingMarkdownHtml(
    previous,
    htmlClassifications.get(previous) ?? hasStreamingMarkdownHtml(previous),
  );
  const html = rememberStreamingMarkdownHtml(
    next,
    previousHtml || hasStreamingMarkdownHtml(next.slice(previous.length)),
  );
  if (
    !/^(?: {4}| {0,3}[\t>])/mu.test(next) &&
    !/^ {0,3}(?:[-+*]|\d{1,9}[.)])$/mu.test(next) &&
    !html
  ) {
    return true;
  }
  // Quotes, indented code, and disclosures cannot continue into an unindented block.
  const lastLineStart = previous.lastIndexOf("\n", previous.length - 2) + 1;
  const lastLine = previous.slice(lastLineStart);
  return (
    (!lastLine.trim() || (/^(?:`{3,}|~{3,})[ \t]*\n$/u.test(lastLine) && !previousHtml)) &&
    /^\n*(?![-+*][ \t]|\d{1,9}[.)][ \t])\S/u.test(next.slice(previous.length))
  );
}

function canResumeStreamingLine(line: string, fence: FenceMarker | null): boolean {
  const content = stripMarkdownContainerPrefixes(line).content;
  // An indented closer can arrive after its indentation.
  const first = (fence ? content.trimStart() : content).charAt(0);
  // Retiring the previous list must rescan a partial item that opens the next one.
  if (!first || (!fence && (content === "$" || content === "\\" || LIST_ITEM_OPEN_RE.test(line)))) {
    return false;
  }
  return fence ? first !== fence.marker : !/[\s`~<[\]*+_\-\d>$\\]/u.test(first);
}

export function streamingTailParseLimit(parseLimit: number, unstableTailLength: number): number {
  return parseLimit > MARKDOWN_PARSE_LIMIT && unstableTailLength > MARKDOWN_PARSE_LIMIT
    ? MARKDOWN_PARSE_LIMIT
    : parseLimit;
}

export function splitStableStreamingMarkdown(
  markdownLocal: string,
  streamKey?: string | StreamingMarkdownState,
  stablePrefixLength = markdownLocal.length,
): StreamingMarkdownSplit {
  const state = typeof streamKey === "object" ? streamKey : streamingMarkdownState(streamKey);
  if (!state) {
    return scanStableStreamingMarkdown(markdownLocal).result;
  }
  const stableMarkdown = markdownLocal.slice(0, stablePrefixLength);
  const cached = state.split;
  const append = cached && stableMarkdown.startsWith(cached.markdown);
  const scanned =
    append && cached.rawTail && !/[\r\n]/u.test(stableMarkdown.slice(cached.markdown.length))
      ? {
          cursor: cached.cursor,
          rawTail: true,
          result: {
            boundary: cached.result.boundary,
            tailRepairStart: stableMarkdown.length,
            requiresWholeReplyParse: cached.result.requiresWholeReplyParse,
          },
        }
      : scanStableStreamingMarkdown(stableMarkdown, append ? cached.cursor : undefined);
  state.split = { ...scanned, markdown: stableMarkdown };
  return stablePrefixLength === markdownLocal.length
    ? scanned.result
    : scanStableStreamingMarkdown(markdownLocal, scanned.cursor).result;
}

const streamingRemendOptions = { katex: false, linkMode: "text-only" } satisfies RemendOptions;

export function repairStreamingMarkdownTail(tail: string, repairStart: number): string {
  if (repairStart === tail.length) {
    return tail;
  }
  const repaired =
    tail.slice(0, repairStart) + remend(tail.slice(repairStart), streamingRemendOptions);
  if (!repaired.includes("<")) {
    return repaired;
  }
  const detailsStack: MarkdownDetailsFrame[] = [];
  const codeSpans = findMarkdownCodeSpans(repaired);
  const findRawHtmlRange = createStreamingRawHtmlScanner(
    tail.slice(0, repairStart),
    0,
    () => codeSpans,
  );
  let openFence: FenceMarker | null = null;
  let pendingSummary = false;
  let index = 0;
  while (index < repaired.length) {
    const nextLineBreak = repaired.indexOf("\n", index);
    const lineEnd = nextLineBreak === -1 ? repaired.length : nextLineBreak + 1;
    const line = repaired.slice(index, nextLineBreak === -1 ? lineEnd : nextLineBreak);
    if (openFence && leavesFenceContainer(line, openFence)) {
      openFence = null;
    }
    if (openFence) {
      if (isFenceClose(line, openFence)) {
        openFence = null;
      }
    } else if (!findRawHtmlRange(line, index)) {
      openFence = getFenceMarker(line);
      if (!openFence) {
        pendingSummary = updateDetailsStack(
          line,
          detailsStack,
          nextLineBreak === -1,
          codeSpans,
          index,
        );
      }
    }
    index = lineEnd;
  }
  return pendingSummary ? `${repaired}</summary>` : repaired;
}
