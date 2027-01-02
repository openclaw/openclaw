import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import {
  FormatCapabilityProfile,
  isAutoLinkedFileRef,
  markdownToIRWithMeta,
  renderMarkdownWithMarkers,
  sliceMarkdownIR,
  type MarkdownIR,
  type MarkdownLinkSpan,
  type MarkdownStyle,
  type MarkdownTableCell,
  type MarkdownTableMeta,
} from "openclaw/plugin-sdk/text-chunking";
import {
  inputRichBlocksToPlainText,
  MAX_RICH_BLOCK_NESTING,
  measureInputRichBlocks,
  normalizeInputRichBlocks,
  normalizeRichText,
  richTextLink,
  type InputRichBlock,
  type InputRichBlockListItem,
  type InputRichBlockParagraph,
  type RichBlockTableCell,
  type RichText,
  type TelegramRichBlocksDegradationReason,
} from "./rich-block-model.js";
import { findTelegramHtmlIslands, renderTelegramHtmlIsland } from "./rich-blocks-html-map.js";
import {
  htmlNodesToRichText,
  nodeText,
  parseHtmlFragment,
  type HtmlNode,
} from "./rich-blocks-html.js";
import { renderTelegramMonospaceGrid } from "./text-width.js";

type MarkdownRichListItemSource = {
  start: number;
  end: number;
  contentStart: number;
  task: boolean;
  checked: boolean;
  value?: number;
};

type MarkdownRichListSource = {
  start: number;
  end: number;
  items: MarkdownRichListItemSource[];
};

function collectMarkdownRichListSources(ir: MarkdownIR): MarkdownRichListSource[] {
  const codeRanges = ir.styles.filter(
    (span) => span.style === "code" || span.style === "code_block",
  );
  const detailsBoundaries = (ir.htmlTags ?? [])
    .filter(
      (tag) =>
        tag.name === "details" &&
        !tag.closing &&
        tag.start > 0 &&
        ir.text[tag.start - 1] === "\n" &&
        !codeRanges.some((range) => tag.start >= range.start && tag.start < range.end),
    )
    .map((tag) => tag.start)
    .toSorted((left, right) => left - right);
  const byListId = new Map<number, MarkdownRichListItemSource[]>();
  for (const item of ir.listItems ?? []) {
    if (
      !item.listMarker ||
      item.listId === undefined ||
      item.start === undefined ||
      item.end === undefined
    ) {
      continue;
    }
    const markerText = ir.text.slice(item.listMarker.start, item.listMarker.end);
    const taskText = item.taskMarker
      ? ir.text.slice(item.taskMarker.start, item.taskMarker.end)
      : "";
    const value = item.kind === "ordered" ? Number.parseInt(markerText, 10) : undefined;
    const boundary = detailsBoundaries.find((start) => start > item.start && start < item.end);
    const source = {
      start: item.start,
      end: boundary ?? item.end,
      contentStart: item.taskMarker?.end ?? item.listMarker.end,
      task: item.task === true,
      checked: /^\[[xX]\]/u.test(taskText),
      ...(value !== undefined && Number.isFinite(value) ? { value } : {}),
    } satisfies MarkdownRichListItemSource;
    const list = byListId.get(item.listId) ?? [];
    list.push(source);
    byListId.set(item.listId, list);
  }
  return [...byListId.values()].flatMap((items) => {
    items.sort((left, right) => left.start - right.start);
    const groups: MarkdownRichListItemSource[][] = [];
    for (const item of items) {
      const previous = groups.at(-1)?.at(-1);
      if (
        !previous ||
        detailsBoundaries.some((start) => start >= previous.end && start < item.start)
      ) {
        groups.push([item]);
      } else {
        groups.at(-1)!.push(item);
      }
    }
    return groups.map((group) => ({
      start: Math.min(...group.map((item) => item.start)),
      end: Math.max(...group.map((item) => item.end)),
      items: group,
    }));
  });
}

type RenderRange = (start: number, end: number) => InputRichBlock[];

function renderMarkdownRichListSource(
  source: MarkdownRichListSource,
  renderRange: RenderRange,
): InputRichBlock {
  const items: InputRichBlockListItem[] = source.items.map((item) => {
    const blocks = renderRange(item.contentStart, item.end);
    return {
      blocks: blocks.length > 0 ? blocks : [{ type: "paragraph", text: "" }],
      ...(item.task ? { has_checkbox: true as const } : {}),
      ...(item.checked ? { is_checked: true as const } : {}),
      ...(item.value !== undefined ? { value: item.value, type: "1" as const } : {}),
    };
  });
  return { type: "list", items };
}

const TELEGRAM_RICH_TEXT_TABLE_COLUMN_LIMIT = 20;

const TELEGRAM_RICH_FORMAT_PROFILE = FormatCapabilityProfile.define({
  mechanism: "blocks",
  chunk: { limit: 32_768, unit: "chars" },
});

const INLINE_STYLE_RANK: Record<InlineStyleKind, number> = {
  spoiler: 0,
  bold: 1,
  italic: 2,
  strikethrough: 3,
  code: 4,
};

const TELEGRAM_RICH_LINK_HREF_RE = /^(?:https?:\/\/|tg:\/\/|mailto:|tel:)/i;

type InlineStyleKind = "bold" | "italic" | "strikethrough" | "code" | "spoiler";

type StructuralSegment =
  | { kind: "html"; start: number; end: number; node: Extract<HtmlNode, { kind: "element" }> }
  | { kind: "heading"; start: number; end: number; size: 1 | 2 | 3 | 4 | 5 | 6 }
  | { kind: "code_block"; start: number; end: number; language?: string }
  | { kind: "blockquote"; start: number; end: number }
  | { kind: "list"; start: number; end: number; source: MarkdownRichListSource }
  | { kind: "table"; start: number; end: number; table: MarkdownTableMeta };

const HEADING_SIZES: Partial<Record<MarkdownStyle, 1 | 2 | 3 | 4 | 5 | 6>> = {
  heading_1: 1,
  heading_2: 2,
  heading_3: 3,
  heading_4: 4,
  heading_5: 5,
  heading_6: 6,
};

function isInlineStyle(style: MarkdownStyle): style is InlineStyleKind {
  return Object.hasOwn(INLINE_STYLE_RANK, style);
}

type TelegramLinkAction =
  | { kind: "url"; href: string }
  | { kind: "anchor"; name: string }
  | { kind: "code" };

function resolveTelegramLinkAction(
  link: MarkdownLinkSpan,
  source: string,
  context: { origin: "authored" | "linkify"; skipEntityDetection: boolean },
): TelegramLinkAction | null {
  const href = link.href.trim();
  if (!href || link.start === link.end) {
    return null;
  }
  const label = source.slice(link.start, link.end);
  if (context.origin === "linkify") {
    if (isAutoLinkedFileRef(href, label)) {
      return context.skipEntityDetection ? null : { kind: "code" };
    }
    if (
      context.skipEntityDetection &&
      !href.includes("&") &&
      TELEGRAM_RICH_LINK_HREF_RE.test(href)
    ) {
      return { kind: "url", href };
    }
    return null;
  }
  if (href.startsWith("#")) {
    return { kind: "anchor", name: href.slice(1) };
  }
  if (!TELEGRAM_RICH_LINK_HREF_RE.test(href)) {
    return null;
  }
  return { kind: "url", href };
}

function irRangeToRichText(
  ir: MarkdownIR,
  rangeStart: number,
  rangeEnd: number,
  skipEntityDetection = false,
): RichText {
  const slice = sliceMarkdownIR(ir, rangeStart, rangeEnd);
  const text = slice.text;
  if (!text) {
    return "";
  }

  type Active = { start: number; end: number } & (
    | { kind: "style"; style: InlineStyleKind }
    | { kind: "annotation" }
    | { kind: "html"; wrap: (text: RichText) => RichText }
    | { kind: "link"; target: { kind: "url"; href: string } | { kind: "anchor"; name: string } }
  );
  const spans: Active[] = [];
  for (const span of slice.styles) {
    if (isInlineStyle(span.style)) {
      spans.push({ start: span.start, end: span.end, kind: "style", style: span.style });
    }
  }
  for (const span of slice.annotations ?? []) {
    spans.push({ start: span.start, end: span.end, kind: "annotation" });
  }
  if (slice.links.length > 0) {
    renderMarkdownWithMarkers(
      slice,
      {
        styleMarkers: {},
        escapeText: (value) => value,
        buildLink: (link, source, context) => {
          const action = resolveTelegramLinkAction(link, source, {
            ...context,
            skipEntityDetection,
          });
          if (action) {
            spans.push(
              action.kind === "code"
                ? { start: link.start, end: link.end, kind: "style", style: "code" }
                : { start: link.start, end: link.end, kind: "link", target: action },
            );
          }
          return null;
        },
      },
      TELEGRAM_RICH_FORMAT_PROFILE,
    );
  }
  type Leaf = { start: number; end: number } & (
    | { kind: "text" }
    | { kind: "atom"; value: RichText }
  );
  const leaves: Leaf[] = [];
  const nodes = text.includes("<") ? parseHtmlFragment(slice) : [];
  const hasElement = (children: readonly HtmlNode[]): boolean =>
    children.some((node) => node.kind === "element" && (node.closed || hasElement(node.children)));
  if (hasElement(nodes)) {
    const recordText = ({ start, end }: { start: number; end: number }) => {
      leaves.push({ kind: "text", start, end });
      return "";
    };
    htmlNodesToRichText(nodes, {
      text: recordText,
      literal: recordText,
      wrap: ({ start, end }, wrap, children) => {
        spans.push({ kind: "html", start, end, wrap });
        return children();
      },
      atom: ({ start, end }, value) => {
        const annotated = slice.annotations?.some((span) => span.start < end && span.end > start);
        leaves.push(annotated ? { kind: "text", start, end } : { kind: "atom", start, end, value });
        return "";
      },
    });
  } else {
    leaves.push({ kind: "text", start: 0, end: text.length });
  }
  const rank = (span: Active) =>
    span.kind === "style" ? INLINE_STYLE_RANK[span.style] : span.kind === "annotation" ? 0 : 50;
  spans.sort(
    (left, right) => left.start - right.start || right.end - left.end || rank(left) - rank(right),
  );
  const points = [
    ...new Set([...spans, ...leaves].flatMap((span) => [span.start, span.end])),
  ].toSorted((left, right) => left - right);
  const stack: Array<{ span: Active; text: RichText[] }> = [];
  const root: RichText[] = [];
  const currentText = () => stack.at(-1)?.text ?? root;
  let leafIndex = 0;
  let nextSpanIndex = 0;
  let pendingSpans: Active[] = [];

  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i] ?? 0;
    while (leafIndex < leaves.length && leaves[leafIndex]!.end <= start) {
      leafIndex += 1;
    }
    const leaf = leaves[leafIndex];
    if (!leaf || leaf.start > start || (leaf.kind === "atom" && leaf.start !== start)) {
      continue;
    }
    const end = leaf.kind === "atom" ? leaf.end : (points[i + 1] ?? start);
    while (nextSpanIndex < spans.length && spans[nextSpanIndex]!.start <= start) {
      pendingSpans.push(spans[nextSpanIndex++]!);
    }
    pendingSpans = pendingSpans.filter((span) => span.end > start);
    const covering = pendingSpans.filter((span) => span.end >= end);
    const annotation = covering.find((span) => span.kind === "annotation");
    const active = annotation ? [annotation] : covering;
    let shared = 0;
    while (shared < stack.length && stack[shared]?.span === active[shared]) {
      shared += 1;
    }
    stack.length = shared;
    for (const item of active.slice(shared)) {
      const container: RichText[] = [];
      let node: RichText;
      switch (item.kind) {
        case "html":
          node = item.wrap(container);
          break;
        case "link":
          node =
            item.target.kind === "url"
              ? richTextLink(container, item.target.href)
              : { type: "anchor_link", text: container, anchor_name: item.target.name };
          break;
        case "annotation":
          node = { type: "code", text: container };
          break;
        case "style":
          node = { type: item.style, text: container };
          break;
      }
      currentText().push(node);
      stack.push({ span: item, text: container });
    }
    currentText().push(leaf.kind === "atom" ? leaf.value : text.slice(start, end));
  }

  return normalizeRichText(root);
}

function splitParagraphs(
  ir: MarkdownIR,
  start: number,
  end: number,
  skipEntityDetection = false,
): InputRichBlockParagraph[] {
  if (end <= start) {
    return [];
  }
  const sourceText = ir.text.slice(start, end);
  const paragraphs: InputRichBlockParagraph[] = [];
  const pushParagraph = (rangeStart: number, rangeEnd: number, paragraphBreak: string) => {
    const raw = ir.text.slice(rangeStart, rangeEnd);
    const absStart = rangeStart + raw.length - raw.trimStart().length;
    const absEnd = rangeEnd - (raw.length - raw.trimEnd().length);
    if (absEnd <= absStart) {
      return;
    }
    const text = irRangeToRichText(ir, absStart, absEnd, skipEntityDetection);
    if (text !== "") {
      paragraphs.push({
        type: "paragraph",
        text:
          paragraphs.length > 0 && paragraphBreak
            ? normalizeRichText([paragraphBreak, text])
            : text,
      });
    }
  };
  const blankLine = /\n(?:[ \t]*\n)+/g;
  let last = 0;
  let paragraphBreak = "";
  let match: RegExpExecArray | null;
  while ((match = blankLine.exec(sourceText)) !== null) {
    pushParagraph(start + last, start + match.index, paragraphBreak);
    paragraphBreak = match[0].replace(/[ \t]/g, "").slice(1);
    last = match.index + match[0].length;
  }
  pushParagraph(start + last, end, paragraphBreak);
  return paragraphs;
}

function renderTableBlock(
  table: MarkdownTableMeta,
  degradationReasons: Set<TelegramRichBlocksDegradationReason>,
  skipEntityDetection = false,
): InputRichBlock {
  const columnCount = Math.max(table.headers.length, ...table.rows.map((row) => row.length), 0);
  if (columnCount > TELEGRAM_RICH_TEXT_TABLE_COLUMN_LIMIT) {
    const text = renderTelegramMonospaceGrid([table.headers, ...table.rows], {
      headerSeparator: true,
    });
    degradationReasons.add("table-ascii");
    return { type: "pre", text };
  }
  const renderCell = (
    cell: MarkdownTableCell | undefined,
    index: number,
    header = false,
  ): RichBlockTableCell => {
    const text = cell?.text
      ? irRangeToRichText(cell, 0, cell.text.length, skipEntityDetection)
      : "";
    return {
      ...(header ? { is_header: true as const } : {}),
      align: table.aligns?.[index] ?? "left",
      valign: "middle",
      ...(text !== "" ? { text } : {}),
    };
  };
  const headerRow = table.headerCells.map((cell, index) => renderCell(cell, index, true));
  const bodyRows: RichBlockTableCell[][] = table.rowCells.map((row) =>
    Array.from({ length: columnCount }, (_value, index) => renderCell(row[index], index)),
  );
  const cells = headerRow.length > 0 ? [headerRow, ...bodyRows] : bodyRows;
  return {
    type: "table",
    cells,
    is_bordered: true,
    is_striped: true,
  };
}

function collectStructuralSegments(
  ir: MarkdownIR,
  tables: readonly MarkdownTableMeta[],
  htmlNodes: readonly HtmlNode[],
): StructuralSegment[] {
  const segments: StructuralSegment[] = [];
  const htmlIslands = findTelegramHtmlIslands(htmlNodes);
  for (const span of ir.styles) {
    if (span.end <= span.start) {
      continue;
    }
    const headingSize = HEADING_SIZES[span.style];
    if (headingSize) {
      segments.push({ kind: "heading", start: span.start, end: span.end, size: headingSize });
      continue;
    }
    if (span.style === "code_block") {
      segments.push({
        kind: "code_block",
        start: span.start,
        end: span.end,
        ...(span.language ? { language: span.language } : {}),
      });
      continue;
    }
    if (span.style === "blockquote") {
      segments.push({ kind: "blockquote", start: span.start, end: span.end });
    }
  }
  for (const table of tables) {
    const offset = Math.max(0, Math.min(table.placeholderOffset, ir.text.length));
    segments.push({ kind: "table", start: offset, end: offset, table });
  }
  for (const source of collectMarkdownRichListSources(ir)) {
    if (htmlIslands.some((island) => source.start >= island.start && source.end <= island.end)) {
      continue;
    }
    segments.push({ kind: "list", start: source.start, end: source.end, source });
  }
  return segments;
}

function preserveLiteralHtmlOwners(
  ir: MarkdownIR,
  segments: readonly StructuralSegment[],
  htmlNodes: readonly HtmlNode[],
): void {
  const islands = new Set<HtmlNode>(findTelegramHtmlIslands(htmlNodes));
  const owners: Array<{ start: number; end: number }> = [];
  htmlNodesToRichText(
    htmlNodes.filter((node) => !islands.has(node)),
    {
      text: () => "",
      literal: (range) => {
        owners.push(range);
        return "";
      },
      wrap: (_range, _wrap, children) => children(),
      atom: () => "",
    },
  );
  if (!owners.length) {
    return;
  }
  ir.htmlTags = ir.htmlTags?.filter(
    (tag) => !owners.some((owner) => tag.start >= owner.start && tag.end <= owner.end),
  );
  for (const segment of segments) {
    if (
      segment.kind !== "table" ||
      !owners.some((owner) => segment.start > owner.start && segment.start < owner.end)
    ) {
      continue;
    }
    for (const row of [segment.table.headerCells, ...segment.table.rowCells]) {
      for (const cell of row) {
        if (cell.htmlTags) {
          cell.htmlTags = [];
        }
      }
    }
  }
}

export function markdownToTelegramRichBlocks(
  markdown: string,
  options: { tableMode?: MarkdownTableMode; skipEntityDetection?: boolean } = {},
): {
  blocks: InputRichBlock[];
  plainText: string;
  degradationReasons: readonly TelegramRichBlocksDegradationReason[];
} {
  const tableMode = options.tableMode ?? "block";
  const skipEntityDetection = options.skipEntityDetection === true;
  const { ir, tables } = markdownToIRWithMeta(markdown ?? "", {
    assistantTranscriptRoleHeaders: true,
    linkify: true,
    enableSpoilers: true,
    enableTaskLists: true,
    headingStyle: "rich",
    blockquotePrefix: "",
    tableMode,
    allowAllLinkSchemes: true,
  });

  let rootDegradationReasons = new Set<TelegramRichBlocksDegradationReason>();
  const rootHtmlNodes = parseHtmlFragment(ir);
  const rootSegments = collectStructuralSegments(ir, tables, rootHtmlNodes);
  const hasMarkdownLists = rootSegments.some((segment) => segment.kind === "list");
  const flattenedSegments = rootSegments.filter((segment) => segment.kind !== "list");
  function emitSegments(
    segments: readonly StructuralSegment[],
    degradationReasons: Set<TelegramRichBlocksDegradationReason>,
    rangeStart = 0,
    rangeEnd = ir.text.length,
    htmlNodes: readonly HtmlNode[] = rootHtmlNodes,
    depth = 0,
  ): InputRichBlock[] {
    if (depth >= MAX_RICH_BLOCK_NESTING * 2) {
      degradationReasons.add("nesting-limit");
      return [
        {
          type: "paragraph",
          text: htmlNodes.length
            ? nodeText(htmlNodes, { preserveMediaSources: true })
            : ir.text.slice(rangeStart, rangeEnd),
        },
      ];
    }
    preserveLiteralHtmlOwners(ir, segments, htmlNodes);
    const renderChildren = (
      children: readonly StructuralSegment[],
      start: number,
      end: number,
      nodes: readonly HtmlNode[] = [],
    ) => emitSegments(children, degradationReasons, start, end, nodes, depth + 1);
    const containerRank = (segment: StructuralSegment) =>
      segment.kind === "blockquote" ? 0 : segment.kind === "list" ? 1 : 2;
    const orderedSegments = [
      ...segments,
      ...findTelegramHtmlIslands(htmlNodes).map((node): StructuralSegment => ({
        kind: "html",
        start: node.start,
        end: node.end,
        node,
      })),
    ].toSorted((left, right) => {
      if (left.start !== right.start) {
        return left.start - right.start;
      }
      return right.end - left.end || containerRank(left) - containerRank(right);
    });
    const blocks: InputRichBlock[] = [];
    let cursor = rangeStart;
    let index = 0;
    while (index < orderedSegments.length) {
      const segment = orderedSegments[index];
      if (!segment) {
        break;
      }
      if (segment.start > cursor) {
        blocks.push(...splitParagraphs(ir, cursor, segment.start, skipEntityDetection));
      }
      let next = index + 1;
      while (
        next < orderedSegments.length &&
        (orderedSegments[next]?.start ?? rangeEnd) < segment.end
      ) {
        next += 1;
      }
      const children = orderedSegments.slice(index + 1, next);
      const renderChildRange = (start: number, end: number, nodes: readonly HtmlNode[] = []) =>
        renderChildren(
          children.filter((child) => child.start >= start && child.end <= end),
          start,
          end,
          nodes,
        );
      switch (segment.kind) {
        case "html": {
          blocks.push(
            ...renderTelegramHtmlIsland(
              segment.node,
              (nodes) => {
                const content: InputRichBlock[] = [];
                let first = 0;
                for (let last = 0; last < nodes.length; last += 1) {
                  if (nodes[last + 1]?.start === nodes[last]!.end) {
                    continue;
                  }
                  const start = nodes[first]!.start;
                  const end = nodes[last]!.end;
                  content.push(...renderChildRange(start, end, nodes.slice(first, last + 1)));
                  first = last + 1;
                }
                return content;
              },
              (start, end) => irRangeToRichText(ir, start, end, skipEntityDetection),
            ),
          );
          break;
        }
        case "heading": {
          const text = irRangeToRichText(ir, segment.start, segment.end, skipEntityDetection);
          if (text !== "") {
            blocks.push({ type: "heading", text, size: segment.size });
          }
          break;
        }
        case "code_block": {
          const text = ir.text.slice(segment.start, segment.end).replace(/\n$/, "");
          blocks.push({
            type: "pre",
            text,
            ...(segment.language ? { language: segment.language } : {}),
          });
          break;
        }
        case "blockquote": {
          const inner = renderChildren(children, segment.start, segment.end);
          if (inner.length > 0) {
            blocks.push({ type: "blockquote", blocks: inner });
          }
          break;
        }
        case "list": {
          blocks.push(renderMarkdownRichListSource(segment.source, renderChildRange));
          break;
        }
        case "table": {
          blocks.push(renderTableBlock(segment.table, degradationReasons, skipEntityDetection));
          break;
        }
      }
      cursor = Math.max(cursor, segment.end);
      index = next;
    }
    if (cursor < rangeEnd) {
      blocks.push(...splitParagraphs(ir, cursor, rangeEnd, skipEntityDetection));
    }
    return blocks;
  }

  let blocks = emitSegments(rootSegments, rootDegradationReasons);
  if (hasMarkdownLists && measureInputRichBlocks(blocks).nesting > 16) {
    rootDegradationReasons = new Set<TelegramRichBlocksDegradationReason>();
    rootDegradationReasons.add("list-limit");
    blocks = emitSegments(flattenedSegments, rootDegradationReasons);
  }
  if (measureInputRichBlocks(blocks).nesting > MAX_RICH_BLOCK_NESTING) {
    rootDegradationReasons.add("nesting-limit");
    blocks = normalizeInputRichBlocks(blocks);
  }

  if (blocks.length === 0 && ir.text.trim()) {
    blocks.push({ type: "paragraph", text: ir.text });
  }

  const plainBlocks = hasMarkdownLists ? emitSegments(flattenedSegments, new Set()) : blocks;

  return {
    blocks,
    plainText: inputRichBlocksToPlainText(plainBlocks),
    degradationReasons: [...rootDegradationReasons],
  };
}
