import { buildCodeSpanIndex } from "../../packages/markdown-core/src/code-spans.js";
import { isSafeFenceBreak, type FenceSpan } from "../../packages/markdown-core/src/fences.js";
import { findMarkdownTableRanges } from "../../packages/markdown-core/src/ir.js";

export type BreakSpan = Pick<FenceSpan, "start" | "end">;
type TableSpan = BreakSpan & { header?: string };

export type BreakSpans = {
  fences: FenceSpan[];
  tables: TableSpan[];
  unsafe: BreakSpan[];
};

const HTML_ISLAND_TAG_RE =
  /<(\/?)(details|table|ul|ol|dl|aside|blockquote|figure|tg-collage|tg-slideshow)(?=[\s/>])[^<>]*>/gi;

export function findHtmlIslandSpans(
  source: string,
  atLineStart: boolean,
  maxChars: number,
  streaming: boolean,
): BreakSpan[] {
  const spans: BreakSpan[] = [];
  const open: string[] = [];
  let start = 0;
  let isInsideCode: ((index: number) => boolean) | undefined;
  for (const match of source.matchAll(HTML_ISLAND_TAG_RE)) {
    isInsideCode ??= buildCodeSpanIndex(source, undefined, { atLineStart }).isInside;
    if (isInsideCode(match.index)) {
      continue;
    }
    const name = (match[2] ?? "").toLowerCase();
    if (!match[1]) {
      if (open.push(name) === 1) {
        start = match.index;
      }
      continue;
    }
    const depth = open.lastIndexOf(name);
    if (depth < 0) {
      continue;
    }
    open.length = depth;
    const end = match.index + match[0].length;
    if (depth === 0 && end - start <= maxChars) {
      spans.push({ start, end });
    }
  }
  if (streaming && open.length > 0 && source.length - start <= maxChars) {
    spans.push({ start, end: source.length + 1 });
  }
  return spans;
}

export function mergeBreakSpans(spans: readonly BreakSpan[]): BreakSpan[] {
  const merged: BreakSpan[] = [];
  for (const span of spans.toSorted((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

function canRenderIndependently(source: string, table: BreakSpan): boolean {
  if (table.start === 0) {
    return true;
  }
  const standalone = findMarkdownTableRanges(source.slice(table.start, table.end))[0];
  return standalone?.start === 0 && standalone.end === table.end - table.start;
}

function continuationHeader(source: string, table: BreakSpan, maxChars: number): string {
  if (!canRenderIndependently(source, table)) {
    return "";
  }
  const headerEnd = source.indexOf("\n", source.indexOf("\n", table.start) + 1) + 1;
  const header = source.slice(table.start, headerEnd);
  return headerEnd > table.start &&
    headerEnd < table.end &&
    header.length < maxChars &&
    source
      .slice(headerEnd, table.end)
      .split("\n")
      .every((row) => header.length + row.length <= maxChars)
    ? header
    : "";
}

export function findTableSpans(
  source: string,
  fenceSpans: FenceSpan[],
  maxChars: number,
  streaming: boolean,
): TableSpan[] {
  const parsed: TableSpan[] = findMarkdownTableRanges(source);
  const fits = (table: BreakSpan) =>
    table.end - table.start <= maxChars && isSafeFenceBreak(fenceSpans, table.start);
  const tables = parsed.filter((table) => {
    if (fits(table)) {
      return true;
    }
    if (!isSafeFenceBreak(fenceSpans, table.start)) {
      return false;
    }
    const header = continuationHeader(source, table, maxChars);
    if (!header) {
      return false;
    }
    table.header = header;
    return true;
  });
  if (!streaming || !source.includes("|")) {
    return tables;
  }
  const last = parsed.at(-1);
  if (last && !/\n[^\n]*\n/.test(source.slice(last.end))) {
    if (tables.at(-1) === last && !last.header) {
      last.end = source.length;
    }
    return tables;
  }
  const lineStart = source.lastIndexOf("\n") + 1;
  const line = source.slice(lineStart);
  const headerStart = source.lastIndexOf("\n", lineStart - 2) + 1;
  const pending = {
    start:
      lineStart > 0 &&
      /^[\s>|:-]*$/.test(line) &&
      source.slice(headerStart, lineStart).includes("|")
        ? headerStart
        : line.includes("|")
          ? lineStart
          : source.length,
    end: source.length,
  };
  if (pending.start < source.length && fits(pending)) {
    tables.push(pending);
  }
  return tables;
}

export function findTableContinuationAtBoundary(source: string, maxChars: number): string {
  const table = findMarkdownTableRanges(source).at(-1);
  return table && /^\r?\n?$/.test(source.slice(table.end))
    ? continuationHeader(source, table, maxChars)
    : "";
}

export function resolveTableContinuation(header: string, pending: string, force: boolean): string {
  if (!header) {
    return "";
  }
  const table = findMarkdownTableRanges(header + pending)[0];
  return (table?.start === 0 && table.end > header.length) || (!force && !pending.includes("\n"))
    ? header
    : "";
}

export function findTableContinuationHeader(
  source: string,
  cut: number,
  nextStart: number,
  tables: TableSpan[],
  streaming: boolean,
): string {
  return (
    tables.find(
      (table) =>
        table.header &&
        cut > table.start + table.header.length &&
        source.charAt(cut) === "\n" &&
        ((cut < table.end && nextStart <= table.end) ||
          (cut >= table.end && streaming && /^\r?\n?$/.test(source.slice(table.end)))),
    )?.header ?? ""
  );
}

export function findTableBreakIndex(
  buffer: string,
  offset: number,
  windowLength: number,
  spans: BreakSpans,
): number | undefined {
  const cut = offset + windowLength;
  const table = spans.tables.find((span) => span.start < cut && cut <= span.end);
  if (!table) {
    return undefined;
  }
  if (table.start > offset) {
    const tableBreak = buffer.slice(0, table.start - offset).trimEnd().length;
    if (tableBreak > 0 && isSafeFenceBreak(spans.fences, offset + tableBreak)) {
      return tableBreak;
    }
  }
  if (table.header) {
    const lineBreak = buffer.lastIndexOf("\n", windowLength);
    return lineBreak > 0 && offset + lineBreak > table.start + table.header.length
      ? lineBreak
      : undefined;
  }
  return table.start <= offset &&
    table.end === offset + buffer.length &&
    /^\r?\n?$/.test(buffer.slice(windowLength))
    ? -1
    : undefined;
}
