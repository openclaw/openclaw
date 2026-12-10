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
import { isTelegramHtmlIsland, renderTelegramHtmlIsland } from "./rich-blocks-html-map.js";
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

/** Groups exact parser-owned item spans by list identity without reparsing Markdown. */
function collectMarkdownRichListSources(ir: MarkdownIR): MarkdownRichListSource[] {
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
    const source = {
      start: item.start,
      end: item.end,
      contentStart: item.taskMarker?.end ?? item.listMarker.end,
      task: item.task === true,
      checked: /^\[[xX]\]/u.test(taskText),
      ...(value !== undefined && Number.isFinite(value) ? { value } : {}),
    } satisfies MarkdownRichListItemSource;
    const list = byListId.get(item.listId) ?? [];
    list.push(source);
    byListId.set(item.listId, list);
  }
  return [...byListId.values()].map((items) => {
    items.sort((left, right) => left.start - right.start);
    return {
      start: Math.min(...items.map((item) => item.start)),
      end: Math.max(...items.map((item) => item.end)),
      items,
    };
  });
}

type RenderRange = (start: number, end: number) => InputRichBlock[];

/** Renders one parser list; nested containers arrive through renderRange. */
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
      // Bot API rich lists carry no ordered flag; Telegram draws a bullet unless
      // the item names its label type, so a numbered item needs `type: "1"`.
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

type WrapText = (text: RichText) => RichText;

type StructuralSegment =
  | {
      kind: "html";
      start: number;
      end: number;
      node: Extract<HtmlNode, { kind: "element" }>;
      wrap?: WrapText;
    }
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
    // File refs need code to suppress false links while Telegram-side
    // detection is on; with detection skipped there is nothing to suppress,
    // so leave the file reference as plain text.
    if (isAutoLinkedFileRef(href, label)) {
      return context.skipEntityDetection ? null : { kind: "code" };
    }
    // With Telegram-side detection off, OpenClaw marks the safe bare URLs
    // itself so they stay tappable. URLs carrying `&` remain plain because
    // typed URLs mangle query separators.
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
    // In-message fragments are RichTextAnchorLink, not RichTextUrl.
    return { kind: "anchor", name: href.slice(1) };
  }
  if (!TELEGRAM_RICH_LINK_HREF_RE.test(href)) {
    return null;
  }
  return { kind: "url", href };
}

/**
 * Build nested RichText from IR spans over [rangeStart, rangeEnd).
 * Spans that partially overlap are split at shared boundaries (IR contract).
 */
function irRangeToRichText(
  ir: MarkdownIR,
  rangeStart: number,
  rangeEnd: number,
  skipEntityDetection: boolean,
  nodes: readonly HtmlNode[],
  enclosingWrap?: WrapText,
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
  const enclosing: Active | undefined = enclosingWrap
    ? { kind: "html", start: 0, end: text.length, wrap: enclosingWrap }
    : undefined;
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
  if (nodes.length) {
    const local = ({ start, end }: { start: number; end: number }) => ({
      start: Math.max(start, rangeStart) - rangeStart,
      end: Math.min(end, rangeEnd) - rangeStart,
    });
    const recordText = (range: { start: number; end: number }) => {
      const { start, end } = local(range);
      const previous = leaves.at(-1);
      if (end > start) {
        if (previous?.kind === "text" && previous.end === start) {
          previous.end = end;
        } else {
          leaves.push({ kind: "text", start, end });
        }
      }
      return "";
    };
    htmlNodesToRichText(
      nodes,
      {
        text: recordText,
        literal: recordText,
        wrap: (range, wrap, children) => {
          spans.push({ kind: "html", ...local(range), wrap });
          return children();
        },
        atom: (range, value) => {
          const { start, end } = local(range);
          if (end > start) {
            const literal =
              range.start < rangeStart ||
              range.end > rangeEnd ||
              slice.annotations?.some((span) => span.start < end && span.end > start);
            leaves.push(
              literal ? { kind: "text", start, end } : { kind: "atom", start, end, value },
            );
          }
          return "";
        },
      },
      { start: rangeStart, end: rangeEnd },
    );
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
    // HTML traversal emits source-ordered leaves.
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
    // Dominance applies only to the covered range. Surrounding formatting resumes
    // after a transcript header. Code is already literal in IR; its merged range
    // may contain independently authored styles and clickable links.
    const active = annotation ? [annotation] : enclosing ? [enclosing, ...covering] : covering;
    let shared = 0;
    while (shared < stack.length && stack[shared]?.span === active[shared]) {
      shared += 1;
    }
    // Retain unchanged containers; rebuild the suffix when an ancestor expires,
    // even if its child continues, so crossed ranges cannot leak formatting.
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
    // Unlike Bot API HTML mode, rich paragraphs preserve bare newlines verbatim.
    currentText().push(leaf.kind === "atom" ? leaf.value : text.slice(start, end));
  }

  return normalizeRichText(root);
}

function splitParagraphs(
  ir: MarkdownIR,
  start: number,
  end: number,
  renderText: (start: number, end: number) => RichText,
): InputRichBlockParagraph[] {
  if (end <= start) {
    return [];
  }
  const sourceText = ir.text.slice(start, end);
  const paragraphs: InputRichBlockParagraph[] = [];
  const pushParagraph = (rangeStart: number, rangeEnd: number, paragraphBreak: string) => {
    // Trim the range so style/link offsets stay aligned with the source.
    const raw = ir.text.slice(rangeStart, rangeEnd);
    const absStart = rangeStart + raw.length - raw.trimStart().length;
    const absEnd = rangeEnd - (raw.length - raw.trimEnd().length);
    if (absEnd <= absStart) {
      return;
    }
    const text = renderText(absStart, absEnd);
    // Inline island conversion can normalize a leaf to nothing (e.g. an anchor
    // with empty label); an empty paragraph is invalid wire content.
    if (text !== "") {
      // Telegram supplies one line between paragraphs and hides trailing newlines.
      // Keep additional authored breaks at the start of the following paragraph.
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
  skipEntityDetection: boolean,
  wrap?: WrapText,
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
      ? irRangeToRichText(
          cell,
          0,
          cell.text.length,
          skipEntityDetection,
          cell.htmlTags?.length ? parseHtmlFragment(cell) : [],
          wrap,
        )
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
  htmlIslands: readonly Extract<StructuralSegment, { kind: "html" }>[],
): StructuralSegment[] {
  const segments: StructuralSegment[] = [];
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
  return [...segments, ...htmlIslands];
}

function collectHtmlScope(
  ir: MarkdownIR,
  nodes: readonly HtmlNode[],
  tables: readonly MarkdownTableMeta[],
  enclosing?: WrapText,
) {
  const islands: Extract<StructuralSegment, { kind: "html" }>[] = [];
  const owners: { start: number; end: number }[] = [];
  const tableWrappers = new Map<MarkdownTableMeta, WrapText>();
  let wrap = enclosing;
  let nextTable = 0;
  const visitTablesBefore = (end: number, literal = false) => {
    while (nextTable < tables.length && tables[nextTable]!.placeholderOffset < end) {
      const table = tables[nextTable++]!;
      if (wrap) {
        tableWrappers.set(table, wrap);
      }
      if (literal) {
        for (const row of [table.headerCells, ...table.rowCells]) {
          for (const cell of row) {
            if (cell.htmlTags) {
              cell.htmlTags = [];
            }
          }
        }
      }
    }
  };
  htmlNodesToRichText(nodes, {
    island: (node) => {
      if (!isTelegramHtmlIsland(node)) {
        return false;
      }
      islands.push({ kind: "html", start: node.start, end: node.end, node, wrap });
      return true;
    },
    text: () => "",
    literal: (range) => {
      owners.push(range);
      visitTablesBefore(range.start + 1);
      visitTablesBefore(range.end, true);
      return "";
    },
    wrap: (range, inner, children) => {
      visitTablesBefore(range.start + 1);
      const outer = wrap;
      wrap = outer ? (text) => outer(inner(text)) : inner;
      children();
      visitTablesBefore(range.end);
      wrap = outer;
      return "";
    },
    atom: () => "",
  });
  if (owners.length && ir.htmlTags) {
    ir.htmlTags = ir.htmlTags.filter(
      (tag) => !owners.some((owner) => tag.start >= owner.start && tag.end <= owner.end),
    );
  }
  return { nodes, islands, tableWrappers, enclosing };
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
  // The shared parse carries list markers into native blocks; `---` keeps the
  // IR's ─── text, while media/details/math stay HTML-island contracts.
  // Bare URLs are always tokenized; `resolveTelegramLinkAction` decides
  // whether they stay plain (Telegram detects them) or become typed `url`
  // nodes when detection is skipped.
  const { ir, tables } = markdownToIRWithMeta(markdown ?? "", {
    assistantTranscriptRoleHeaders: true,
    linkify: true,
    enableSpoilers: true,
    enableTaskLists: true,
    headingStyle: "rich",
    blockquotePrefix: "",
    tableMode,
    // resolveTelegramLinkAction already collapses unsupported hrefs (file:,
    // data:, ...) to their label; let the parser tokenize them instead of
    // leaking raw `[label](href)` source when markdown-it's own scheme
    // denylist rejects it.
    allowAllLinkSchemes: true,
  });

  let rootDegradationReasons = new Set<TelegramRichBlocksDegradationReason>();
  const rootScope = collectHtmlScope(ir, parseHtmlFragment(ir), tables);
  const rootSegments = collectStructuralSegments(ir, tables, rootScope.islands);
  const hasMarkdownLists = rootSegments.some((segment) => segment.kind === "list");
  const flattenedSegments = rootSegments.filter((segment) => segment.kind !== "list");
  function emitSegments(
    segments: readonly StructuralSegment[],
    degradationReasons: Set<TelegramRichBlocksDegradationReason>,
    rangeStart = 0,
    rangeEnd = ir.text.length,
    parentScope = rootScope,
    depth = 0,
    htmlNodes?: readonly HtmlNode[],
    enclosing?: WrapText,
  ): InputRichBlock[] {
    // Leave room for the existing list-limit fallback before applying the wire
    // depth budget, but never recurse through an unbounded authored document.
    if (depth >= MAX_RICH_BLOCK_NESTING * 2) {
      degradationReasons.add("nesting-limit");
      return [
        {
          type: "paragraph",
          text: htmlNodes?.length
            ? nodeText(htmlNodes, { preserveMediaSources: true })
            : ir.text.slice(rangeStart, rangeEnd),
        },
      ];
    }
    const scope = htmlNodes
      ? collectHtmlScope(
          ir,
          htmlNodes,
          segments.flatMap((segment) => (segment.kind === "table" ? [segment.table] : [])),
          enclosing,
        )
      : parentScope;
    const renderText = (start: number, end: number) =>
      irRangeToRichText(ir, start, end, skipEntityDetection, scope.nodes, scope.enclosing);
    const renderChildren = (
      children: readonly StructuralSegment[],
      start: number,
      end: number,
      nodes?: readonly HtmlNode[],
      wrap?: WrapText,
    ) => emitSegments(children, degradationReasons, start, end, scope, depth + 1, nodes, wrap);
    const containerRank = (segment: StructuralSegment) =>
      segment.kind === "blockquote" ? 0 : segment.kind === "list" ? 1 : 2;
    const orderedSegments = (htmlNodes ? [...segments, ...scope.islands] : segments).toSorted(
      (left, right) => {
        if (left.start !== right.start) {
          return left.start - right.start;
        }
        return right.end - left.end || containerRank(left) - containerRank(right);
      },
    );
    const blocks: InputRichBlock[] = [];
    let cursor = rangeStart;
    let index = 0;
    while (index < orderedSegments.length) {
      const segment = orderedSegments[index];
      if (!segment) {
        break;
      }
      if (segment.start > cursor) {
        blocks.push(...splitParagraphs(ir, cursor, segment.start, renderText));
      }
      // Segments nested inside this one (fences/headings/tables in a blockquote)
      // belong to it; consuming them here prevents a second top-level emission.
      let next = index + 1;
      while (
        next < orderedSegments.length &&
        (orderedSegments[next]?.start ?? rangeEnd) < segment.end
      ) {
        next += 1;
      }
      const children = orderedSegments.slice(index + 1, next);
      const renderChildRange = (start: number, end: number, nodes?: readonly HtmlNode[]) =>
        renderChildren(
          children.filter((child) => child.start >= start && child.end <= end),
          start,
          end,
          nodes,
          segment.kind === "html" ? segment.wrap : undefined,
        );
      switch (segment.kind) {
        case "html": {
          const renderSourceText = (nodes: readonly HtmlNode[]) =>
            nodes.length
              ? irRangeToRichText(
                  ir,
                  nodes[0]!.start,
                  nodes[nodes.length - 1]!.end,
                  skipEntityDetection,
                  nodes,
                  segment.wrap,
                )
              : "";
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
                  // Removed summaries, credits, and checkboxes split body ranges.
                  // Render the remaining tree with the same Markdown owner as the root.
                  content.push(...renderChildRange(start, end, nodes.slice(first, last + 1)));
                  first = last + 1;
                }
                return content;
              },
              renderSourceText,
              (nodes, fallback = "") => {
                const first = nodes[0];
                const last = nodes.at(-1);
                if (
                  first &&
                  last &&
                  ir.annotations?.some((span) => span.start < last.end && first.start < span.end)
                ) {
                  return renderSourceText(nodes);
                }
                const text = first ? htmlNodesToRichText(nodes) : fallback;
                return segment.wrap && text !== "" ? normalizeRichText(segment.wrap(text)) : text;
              },
            ),
          );
          break;
        }
        case "heading": {
          const text = renderText(segment.start, segment.end);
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
          blocks.push(
            renderTableBlock(
              segment.table,
              degradationReasons,
              skipEntityDetection,
              scope.tableWrappers.get(segment.table) ?? scope.enclosing,
            ),
          );
          break;
        }
      }
      cursor = Math.max(cursor, segment.end);
      index = next;
    }
    if (cursor < rangeEnd) {
      blocks.push(...splitParagraphs(ir, cursor, rangeEnd, renderText));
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

  // Plain recovery remains byte-compatible with the pre-native-list path.
  const plainBlocks = hasMarkdownLists ? emitSegments(flattenedSegments, new Set()) : blocks;

  return {
    blocks,
    // Native-table coordinates carry no cell text; project the blocks to retain it.
    plainText: inputRichBlocksToPlainText(plainBlocks),
    degradationReasons: [...rootDegradationReasons],
  };
}
