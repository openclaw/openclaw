import type { messagingApi } from "@line/bot-sdk";
import {
  chunkTextRanges,
  findCodeRegions,
  isInsideCode,
  markdownToIRWithMeta,
  stripMarkdown,
  type MarkdownIR,
  type MarkdownStyle,
  type MarkdownStyleSpan,
  type MarkdownTableCell,
  type MarkdownTableMeta,
} from "openclaw/plugin-sdk/text-chunking";
import { cardBox, cardText } from "./flex-templates/common.js";
import { fitsLineFlexBubble, toFlexMessage } from "./flex-templates/message.js";
import { createReceiptCard } from "./flex-templates/schedule-cards.js";
import type { FlexBubble } from "./flex-templates/types.js";

type FlexMessage = messagingApi.FlexMessage;
type FlexComponent = messagingApi.FlexComponent;
type FlexSpan = messagingApi.FlexSpan;

type LineTextPart = { text: string; literal?: boolean };
type LineTextSegment = { type: "text"; text: string; parts?: LineTextPart[] };
type LineMessageSegment = LineTextSegment | { type: "flex"; message: FlexMessage };

function linePushText(text: string, firstLiteral = text.length, lastLiteral = 0): string {
  const start = Math.min(text.length - text.replace(/^[ \t\r\n]+/u, "").length, firstLiteral);
  const end = Math.max(text.replace(/[ \t\r\n]+$/u, "").length, lastLiteral);
  return text.slice(start, end);
}

function chunkRenderedParagraphs(segment: LineTextSegment, limit: number) {
  const groups: Array<{ start: number; end: number }> = [];
  const literals: Array<{ start: number; end: number }> = [];
  let paragraphStart = 0;
  let offset = 0;
  const packParagraph = (end: number) => {
    if (end <= paragraphStart) {
      return;
    }
    const previous = groups.at(-1);
    if (previous && end - previous.start <= limit) {
      previous.end = end;
    } else {
      groups.push({ start: paragraphStart, end });
    }
  };
  for (const part of segment.parts ?? [{ text: segment.text }]) {
    if (part.literal) {
      literals.push({ start: offset, end: offset + part.text.length });
    } else {
      for (const match of part.text.matchAll(/\n[\t ]*\n+/gu)) {
        const end = offset + match.index;
        packParagraph(end);
        paragraphStart = end + match[0].length;
      }
    }
    offset += part.text.length;
  }
  packParagraph(offset);

  let literalIndex = 0;
  return groups.flatMap((group) => {
    const paragraph = segment.text.slice(group.start, group.end);
    return chunkTextRanges(paragraph, { limit, mode: "preferred" }).map(({ start, end }) => {
      const text = paragraph.slice(start, end);
      const lo = group.start + start;
      const hi = group.start + end;
      let first = text.length;
      let last = 0;
      while (literalIndex < literals.length) {
        const span = literals[literalIndex]!;
        if (span.start >= hi) {
          break;
        }
        if (span.end > lo) {
          first = Math.min(first, Math.max(0, span.start - lo));
          last = Math.min(text.length, span.end - lo);
        }
        if (span.end > hi) {
          break;
        }
        literalIndex++;
      }
      return { text, pushText: linePushText(text, first, last) };
    });
  });
}

export function chunkLineText(
  segment: LineTextSegment,
  limit: number,
  chunkMarkdown: (text: string, limit: number) => string[],
  mode: "length" | "newline" = "length",
): Array<{ text: string; pushText: string }> {
  if (mode === "newline") {
    return chunkRenderedParagraphs(segment, limit);
  }
  if (!segment.parts) {
    return chunkMarkdown(segment.text, limit).map((text) => ({
      text,
      pushText: linePushText(text),
    }));
  }
  const chunks: Array<{ text: string; pushText: string }> = [];
  let text = "";
  let firstLiteral = Infinity;
  let lastLiteral = 0;
  const flush = () => {
    const pushText = linePushText(text, firstLiteral, lastLiteral);
    if (pushText) {
      chunks.push({ text, pushText });
    }
    text = "";
    firstLiteral = Infinity;
    lastLiteral = 0;
  };
  for (const part of segment.parts) {
    const pieces = part.literal
      ? chunkTextRanges(part.text, { limit, mode: "preferred" }).map(({ start, end }) =>
          part.text.slice(start, end),
        )
      : chunkMarkdown(part.text, limit);
    for (const [index, piece] of pieces.entries()) {
      if ((!part.literal && index > 0) || (limit > 0 && text.length + piece.length > limit)) {
        flush();
      }
      if (part.literal) {
        firstLiteral = Math.min(firstLiteral, text.length);
        lastLiteral = text.length + piece.length;
      }
      text += piece;
    }
  }
  flush();
  return chunks;
}

const LINE_MARKDOWN_OPTIONS = {
  assistantTranscriptRoleHeaders: true,
  autolink: false,
  blockquotePrefix: "",
  headingStyle: "none",
  horizontalRuleText: "",
  linkify: false,
  preserveSourceBlockSpacing: true,
} as const;
const TRANSCRIPT_ROLE_PREFIX = "[assistant-authored transcript] ";
const LINE_FLEX_CODE_CARD_MAX_CHARS = 2000;

function parseLineMarkdown(text: string, tableMode: "block" | "bullets" = "block") {
  return markdownToIRWithMeta(text, { ...LINE_MARKDOWN_OPTIONS, tableMode });
}

type PlainTextInsertion =
  | { position: number; text: string }
  | { position: number; blockText: string; literal: boolean; sourceEnd?: number }
  | { position: number; literalText: string }
  | { position: number; message: FlexMessage };

function rangesOverlap(
  left: { start: number; end: number },
  right: { start: number; end: number },
): boolean {
  return left.start < right.end && right.start < left.end;
}

function linkAddsHref(rawLabel: string, href: string): boolean {
  const label = rawLabel.trim();
  return Boolean(href && label && label !== href && `mailto:${label}` !== href);
}

function trimOutsideInlineCode(
  text: string,
  ir: MarkdownIR,
  codeSpans: MarkdownStyleSpan[],
): string {
  const first = codeSpans[0];
  const last = codeSpans.at(-1);
  if (!first || !last) {
    return text.trim();
  }
  const before = ir.text.slice(0, first.start).replace(/<\/?u>/gi, "");
  const after = ir.text.slice(last.end).replace(/<\/?u>/gi, "");
  const start = Math.min(before.length, text.length - text.trimStart().length);
  const end = text.length - Math.min(after.length, text.length - text.trimEnd().length);
  return text.slice(start, end);
}

function projectPlainText(
  ir: MarkdownIR,
  omitted: MarkdownStyleSpan[] = [],
  additionalInsertions: PlainTextInsertion[] = [],
  onSegment?: (segment: LineMessageSegment) => void,
): string {
  const insertions: PlainTextInsertion[] = [...additionalInsertions];
  for (const link of ir.links) {
    if (omitted.some((range) => rangesOverlap(range, link))) {
      continue;
    }
    const href = link.href.trim();
    if (linkAddsHref(ir.text.slice(link.start, link.end), href)) {
      insertions.push({ position: link.end, text: ` (${href})` });
    }
  }
  for (const annotation of ir.annotations ?? []) {
    if (
      annotation.type === "assistant_transcript_role" &&
      !omitted.some((range) => rangesOverlap(range, annotation))
    ) {
      insertions.push({
        position: annotation.start,
        text: TRANSCRIPT_ROLE_PREFIX,
      });
    }
  }
  const inlineCodeSpans = ir.styles.filter(
    (span) => span.style === "code" && !omitted.some((range) => rangesOverlap(range, span)),
  );
  for (const span of inlineCodeSpans) {
    const code = ir.text.slice(span.start, span.end);
    if (
      stripMarkdown(code, { assistantTranscriptRoleHeaders: true }).startsWith(
        TRANSCRIPT_ROLE_PREFIX,
      )
    ) {
      insertions.push({ position: span.start, text: TRANSCRIPT_ROLE_PREFIX });
    }
  }
  const literalSpans = onSegment
    ? inlineCodeSpans.filter(({ start, end }) => /\s/u.test(ir.text.slice(start, end)))
    : [];
  for (const span of literalSpans) {
    insertions.push({ position: span.start, literalText: ir.text.slice(span.start, span.end) });
  }
  insertions.sort((left, right) => left.position - right.position);

  const underlineTags = [...ir.text.matchAll(/<\/?u>/gi)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }))
    .filter(
      (tag) =>
        !inlineCodeSpans.some((span) => rangesOverlap(tag, span)) &&
        !omitted.some((span) => rangesOverlap(tag, span)),
    );
  const removed = [...omitted, ...literalSpans, ...underlineTags].toSorted(
    (left, right) => left.start - right.start,
  );

  let output = "";
  let parts: LineTextPart[] = [];
  const flushText = () => {
    const tail = parts.length ? output.trimEnd() : output.trim();
    if (parts.length && tail) {
      parts.push({ text: tail });
    }
    const text = parts.length ? parts.map((part) => part.text).join("") : tail;
    if (text) {
      onSegment?.({ type: "text", text, ...(parts.some((part) => part.literal) ? { parts } : {}) });
    }
    output = "";
    parts = [];
  };
  let cursor = 0;
  let insertionIndex = 0;
  const appendRange = (end: number) => {
    while (insertionIndex < insertions.length) {
      const insertion = insertions[insertionIndex];
      if (!insertion || insertion.position > end) {
        break;
      }
      if (insertion.position >= cursor) {
        output += ir.text.slice(cursor, insertion.position);
        if ("text" in insertion) {
          output += insertion.text;
        } else if ("blockText" in insertion || "literalText" in insertion) {
          const block = "blockText" in insertion;
          const padding = block ? "\n\n" : "";
          const prefix = output + padding;
          const preceding = parts.length ? prefix : prefix.trimStart();
          if (preceding) {
            parts.push({ text: preceding });
          }
          const value = block ? insertion.blockText : insertion.literalText;
          if (value) {
            parts.push({ text: value, literal: !block || insertion.literal });
          }
          output =
            block && insertion.sourceEnd !== undefined && ir.text[insertion.sourceEnd] === "\n"
              ? "\n"
              : padding;
        } else if (onSegment) {
          flushText();
          onSegment({ type: "flex", message: insertion.message });
        }
        cursor = insertion.position;
      }
      insertionIndex += 1;
    }
    output += ir.text.slice(cursor, end);
    cursor = end;
  };

  for (const range of removed) {
    appendRange(range.start);
    cursor = Math.max(cursor, range.end);
    while (
      insertionIndex < insertions.length &&
      (insertions[insertionIndex]?.position ?? cursor) < cursor
    ) {
      insertionIndex += 1;
    }
  }
  appendRange(ir.text.length);
  if (onSegment) {
    flushText();
    return "";
  }
  return trimOutsideInlineCode(output, ir, inlineCodeSpans);
}

type RenderedCell = {
  text: string;
  contents?: FlexSpan[];
  hasMarkup: boolean;
};

function renderTableCell(cell: MarkdownTableCell): RenderedCell {
  if (!cell.text) {
    return { text: "-", hasMarkup: false };
  }

  const codeSpans = cell.styles.filter((span) => span.style === "code");
  const tags = [...cell.text.matchAll(/<\/?u>/gi)]
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      closing: match[0][1] === "/",
    }))
    .filter((tag) => !codeSpans.some((span) => rangesOverlap(tag, span)));
  const boundaries = new Set([0, cell.text.length]);
  for (const style of cell.styles) {
    boundaries.add(style.start);
    boundaries.add(style.end);
  }
  for (const link of cell.links) {
    boundaries.add(link.end);
  }
  for (const tag of tags) {
    boundaries.add(tag.start);
    boundaries.add(tag.end);
  }
  const sortedBoundaries = [...boundaries].toSorted((left, right) => left - right);
  const spans: FlexSpan[] = [];
  let underlineDepth = 0;
  let hasMarkup = false;

  const appendSpan = (span: FlexSpan) => {
    const previous = spans.at(-1);
    if (
      previous &&
      previous.weight === span.weight &&
      previous.style === span.style &&
      previous.decoration === span.decoration
    ) {
      previous.text = `${previous.text ?? ""}${span.text ?? ""}`;
    } else {
      spans.push(span);
    }
  };

  for (let index = 0; index < sortedBoundaries.length - 1; index += 1) {
    const start = sortedBoundaries[index];
    const end = sortedBoundaries[index + 1];
    if (start === undefined || end === undefined) {
      continue;
    }
    const tag = tags.find((candidate) => candidate.start === start);
    if (tag) {
      underlineDepth += tag.closing ? -1 : 1;
      hasMarkup = true;
      continue;
    }
    const text = cell.text.slice(start, end);
    if (text) {
      const active = new Set<MarkdownStyle>(
        cell.styles
          .filter((style) => style.start <= start && style.end >= end)
          .map((style) => style.style),
      );
      const weight = active.has("bold") ? "bold" : undefined;
      const style = active.has("italic") ? "italic" : undefined;
      const decoration = active.has("strikethrough")
        ? "line-through"
        : underlineDepth > 0
          ? "underline"
          : undefined;
      hasMarkup ||= weight !== undefined || style !== undefined || decoration !== undefined;
      appendSpan({ type: "span", text, weight, style, decoration });
    }
    for (const link of cell.links.filter((candidate) => candidate.end === end)) {
      const href = link.href.trim();
      if (linkAddsHref(cell.text.slice(link.start, link.end), href)) {
        appendSpan({ type: "span", text: ` (${href})` });
        hasMarkup = true;
      }
    }
  }

  const renderedText = trimOutsideInlineCode(
    spans.map((span) => span.text ?? "").join(""),
    cell,
    codeSpans,
  );
  return {
    text: renderedText || "-",
    ...(hasMarkup ? { contents: spans } : {}),
    hasMarkup,
  };
}

function convertTableToFlexBubble(table: MarkdownTableMeta): FlexBubble | undefined {
  const requiresPlainCells = table.rowCells.length > 10;
  if (requiresPlainCells && (table.headers.length !== 2 || table.rowCells.length > 12)) {
    return undefined;
  }
  let hasInlineMarkup = false;
  const renderCells = (cells: MarkdownTableCell[]): RenderedCell[] | undefined => {
    const rendered: RenderedCell[] = [];
    for (const cell of cells) {
      const prepared = renderTableCell(cell);
      if (requiresPlainCells && prepared.hasMarkup) {
        return undefined;
      }
      hasInlineMarkup ||= prepared.hasMarkup;
      rendered.push(prepared);
    }
    return rendered;
  };
  const headerCells = renderCells(table.headerCells);
  if (!headerCells) {
    return undefined;
  }
  const rowCells: RenderedCell[][] = [];
  for (const row of table.rowCells) {
    const cells = renderCells(row);
    if (!cells) {
      return undefined;
    }
    rowCells.push(cells);
  }

  if (table.headers.length === 2 && !hasInlineMarkup) {
    return createReceiptCard({
      title: headerCells.map((cell) => cell.text).join(" / "),
      items: rowCells.map((row) => ({
        name: row[0]?.text ?? "-",
        value: row[1]?.text ?? "-",
      })),
    });
  }

  const renderRow = (
    cells: RenderedCell[],
    textStyle: Pick<messagingApi.FlexText, "color" | "weight">,
    rowStyle: Pick<messagingApi.FlexBox, "paddingBottom" | "margin">,
  ): FlexComponent =>
    cardBox(
      "horizontal",
      cells.map((cell) =>
        cardText(cell.text, {
          contents: cell.contents,
          ...textStyle,
          size: "sm",
          flex: 1,
          wrap: true,
        }),
      ),
      rowStyle,
    );
  const headerRow = renderRow(
    headerCells,
    { weight: "bold", color: "#333333" },
    { paddingBottom: "sm" },
  );
  const dataRows = rowCells.map((row, rowIndex) =>
    renderRow(
      table.headers.map((_, colIndex) => row[colIndex] ?? { text: "-", hasMarkup: false }),
      { color: "#666666" },
      { margin: rowIndex === 0 ? "md" : "sm" },
    ),
  );

  return {
    type: "bubble",
    body: cardBox("vertical", [headerRow, { type: "separator", margin: "sm" }, ...dataRows], {
      paddingAll: "lg",
    }),
  };
}

function normalizeLineParagraphSeparators(text: string): string {
  if (!/[\u2028\u2029]/u.test(text)) {
    return text;
  }
  const code = findCodeRegions(text);
  return text.replace(/[\u2028\u2029]/gu, (separator, index: number) =>
    isInsideCode(index, code) ? separator : separator === "\u2029" ? "\n\n" : "\n",
  );
}

export function processLineMessage(
  text: string,
  mode: "length" | "newline" = "length",
): LineMessageSegment[] {
  const { ir, tables } = parseLineMarkdown(
    mode === "newline" ? normalizeLineParagraphSeparators(text) : text,
  );
  const codeSpans = ir.styles.filter((span) => span.style === "code_block");
  const plainTextInsertions: PlainTextInsertion[] = [];

  for (const table of tables) {
    const bubble = convertTableToFlexBubble(table);
    if (!bubble || !fitsLineFlexBubble(bubble)) {
      const hasPaddedCode = (cell: MarkdownTableCell) =>
        cell.styles.some(
          ({ style, start, end }) =>
            style === "code" && /^\s|\s$/u.test(cell.text.slice(start, end)),
        );
      const markdownCell = (cell: MarkdownTableCell) =>
        projectPlainText(cell)
          .replace(/[\\|`*_[\]~<>&]/gu, "\\$&")
          .replace(/\r?\n/gu, " ")
          .replace(
            /^\s+|(?<=\S)\s+$/gu,
            (edge) => "`" + (/[^ ]/u.test(edge) ? ` ${edge} ` : edge) + "`",
          );
      const markdownRow = (cells: MarkdownTableCell[]) =>
        `| ${cells.map(markdownCell).join(" | ")} |`;
      const markdown = [
        markdownRow(table.headerCells),
        `| ${table.headerCells.map(() => "---").join(" | ")} |`,
        ...table.rowCells.map(markdownRow),
      ].join("\n");

      plainTextInsertions.push({
        position: table.placeholderOffset,
        blockText: projectPlainText(parseLineMarkdown(markdown, "bullets").ir),
        literal:
          table.headerCells.some(hasPaddedCode) ||
          table.rowCells.some((row) => row.some(hasPaddedCode)),
      });
      continue;
    }
    const message = toFlexMessage("Table", bubble);
    plainTextInsertions.push({ position: table.placeholderOffset, message });
  }

  for (const span of codeSpans) {
    const code = ir.text.slice(span.start, span.end);
    const cardCode = code.trimEnd();
    if (!cardCode) {
      continue;
    }
    if (cardCode.length > LINE_FLEX_CODE_CARD_MAX_CHARS) {
      plainTextInsertions.push({
        position: span.start,
        sourceEnd: span.end,
        blockText: code.replace(/\n$/u, ""),
        literal: true,
      });
      continue;
    }
    const titleText = span.language ? `Code (${span.language})` : "Code";
    plainTextInsertions.push({
      position: span.start,
      message: toFlexMessage("Code", {
        type: "bubble",
        body: cardBox(
          "vertical",
          [
            cardText(titleText, { weight: "bold", size: "sm", color: "#666666" }),
            cardBox(
              "vertical",
              [cardText(cardCode, { size: "xs", color: "#333333", wrap: true })],
              {
                backgroundColor: "#F5F5F5",
                paddingAll: "md",
                cornerRadius: "md",
                margin: "sm",
              },
            ),
          ],
          { paddingAll: "lg" },
        ),
      }),
    });
  }

  const segments: LineMessageSegment[] = [];
  projectPlainText(ir, codeSpans, plainTextInsertions, (segment) => segments.push(segment));
  return segments;
}
