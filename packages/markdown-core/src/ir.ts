import MarkdownIt, {
  type MarkdownIt as MarkdownItParser,
  type StateCore,
  type StateInline,
} from "markdown-it";
import markdownItCjkFriendly from "markdown-it-cjk-friendly";
import {
  ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE,
  markdownItAssistantTranscriptRoles,
  type AssistantTranscriptRoleImageMeta,
  type AssistantTranscriptRoleTokenMeta,
} from "./assistant-transcript.js";
import { chunkText } from "./chunk-text.js";
import { matchMarkdownHtmlTag, tokenizeHtmlTags } from "./html-tags.js";
import { appendAssistantTranscriptRoleText, appendImageAlternative } from "./ir-annotations.js";
import {
  appendHtmlTags,
  attachBlockMetadata,
  copyMarkdownListItem,
  copyHtmlTags,
  defineMetadata,
  RAW_HTML_TOKEN_TYPE,
  sliceListMarker,
  type MarkdownHtmlMetadata,
  type MarkdownListItemMarker,
  type MarkdownListItemWithMetadata,
  type MarkdownBlockSpan,
  type MarkdownIRWithMetadata,
} from "./ir-metadata.js";
import { sliceMarkdownIR, sliceMarkdownIRRanges } from "./ir-slice.js";
import { computeNextMappedBlockStarts, sourceBlockNewlineCount } from "./ir-source-spacing.js";
import {
  copyMarkdownLinkSpan,
  createMarkdownLinkSpan,
  createStyleSpan,
  sliceAnnotationSpans,
  sliceLinkSpans,
  sliceStyleSpans,
  type MarkdownAnnotationSpan,
  type MarkdownLinkSpan,
  type MarkdownStyle,
  type MarkdownStyleSpan,
} from "./ir-spans.js";
import type { MarkdownProjectionBudget } from "./projection-budget.js";
import { renderMarkdownCodeTable, renderMarkdownTableBullets } from "./table-layout.js";
import type { MarkdownTableMode } from "./types.js";

export { sliceMarkdownIR } from "./ir-slice.js";
export type { MarkdownLinkSpan, MarkdownStyle, MarkdownStyleSpan } from "./ir-spans.js";

type ListState = {
  type: "bullet" | "ordered";
  index: number;
  openLevel: number;
  id: number;
  parentId?: number;
};

type LinkState = {
  href: string;
  labelStart: number;
  autoLinked: boolean;
};

const INLINE_STYLE_BY_TOKEN = new Map<string, MarkdownStyle>([
  ["underline_open", "underline"],
  ["underline_close", "underline"],
  ["em_open", "italic"],
  ["em_close", "italic"],
  ["strong_open", "bold"],
  ["strong_close", "bold"],
  ["s_open", "strikethrough"],
  ["s_close", "strikethrough"],
  ["spoiler_open", "spoiler"],
  ["spoiler_close", "spoiler"],
]);

const HEADING_STYLE_BY_TAG = new Map<string, MarkdownStyle>([
  ["h1", "heading_1"],
  ["h2", "heading_2"],
  ["h3", "heading_3"],
  ["h4", "heading_4"],
  ["h5", "heading_5"],
  ["h6", "heading_6"],
]);

type RenderEnv = {
  projectionBudget?: MarkdownProjectionBudget;
  assistantTranscriptRoleHeaders?: boolean;
  assistantTranscriptRolePreserveLinks?: boolean;
  listStack: ListState[];
  tableSourceColumns?: Map<number, number>;
};

type MarkdownToken = {
  type: string;
  tag?: string;
  content?: string;
  info?: string;
  children?: MarkdownToken[];
  attrs?: [string, string][];
  attrGet?: (name: string) => string | null;
  hidden?: boolean;
  level?: number;
  map?: [number, number] | null;
  markup?: string;
  meta?: unknown;
  taskListMarker?: boolean;
};

export type MarkdownIR = MarkdownHtmlMetadata & {
  text: string;
  styles: MarkdownStyleSpan[];
  links: MarkdownLinkSpan[];
  annotations?: MarkdownAnnotationSpan[];
  listItems?: MarkdownListItemMarker[];
};

type MarkdownTableAlignment = "left" | "center" | "right";

export type MarkdownTableData = {
  headers: string[];
  rows: string[][];
  aligns?: (MarkdownTableAlignment | undefined)[];
};

export type MarkdownTableCell = MarkdownHtmlMetadata & {
  text: string;
  styles: MarkdownStyleSpan[];
  links: MarkdownLinkSpan[];
  annotations?: MarkdownAnnotationSpan[];
};

export type MarkdownTableMeta = MarkdownTableData & {
  placeholderOffset: number;
  headerCells: MarkdownTableCell[];
  rowCells: MarkdownTableCell[][];
};

type MarkdownTableSource = {
  start: number;
  end: number;
  prefix: string;
  headers: string[];
  rows: string[][];
};
type MarkdownTableWithSource = MarkdownTableMeta & { source?: MarkdownTableSource };

/** Private source coordinates do not change the serialized native-table payload. */
export function getMarkdownTableSource(table: MarkdownTableWithSource) {
  return table.source;
}

type OpenStyle = {
  style: MarkdownStyle;
  start: number;
};

type RenderTarget = {
  text: string;
  styles: MarkdownStyleSpan[];
  openStyles: OpenStyle[];
  links: MarkdownLinkSpan[];
  linkStack: LinkState[];
  annotations: MarkdownAnnotationSpan[];
};

type TableState = {
  sourceLines?: [number, number];
  sourceHeaders: string[];
  sourceRows: string[][];
  currentSourceRow: string[];
  headers: MarkdownTableCell[];
  rows: MarkdownTableCell[][];
  aligns: (MarkdownTableAlignment | undefined)[];
  currentRow: MarkdownTableCell[];
  currentCell: RenderTarget | null;
  inHeader: boolean;
};

type RenderState = RenderTarget & {
  env: RenderEnv;
  headingStyle: "none" | "bold" | "rich";
  blockquotePrefix: string;
  enableSpoilers: boolean;
  tableMode: MarkdownTableMode;
  table: TableState | null;
  hasTables: boolean;
  collectedTables: MarkdownTableMeta[];
  horizontalRuleText: string;
  preserveSourceBlockSpacing: boolean;
  headingLineEnd: number | undefined;
  listItems: MarkdownListItemWithMetadata[];
  openListItems: MarkdownListItemWithMetadata[];
  nextListId: number;
  blocks: MarkdownBlockSpan[];
  headingBlock: MarkdownBlockSpan | undefined;
  blockquoteStack: Array<{
    start: number;
    depth: number;
    blockquoteDepth: number;
    sourceStartLine?: number;
    sourceEndLine?: number;
  }>;
  source: string;
  sourceIndex: ReturnType<typeof indexSourceLines> | undefined;
};

export type MarkdownParseOptions = {
  /** Mark assistant-authored transcript-role headers after Markdown parsing. */
  assistantTranscriptRoleHeaders?: boolean;
  linkify?: boolean;
  enableSpoilers?: boolean;
  /** Parse authored HTML <u>/<ins> tags into underline spans. */
  enableHtmlUnderline?: boolean;
  /** Preserve task-list checkboxes as semantic list markers. */
  enableTaskLists?: boolean;
  headingStyle?: "none" | "bold" | "rich";
  blockquotePrefix?: string;
  autolink?: boolean;
  /** How to render tables (off|bullets|code|block). Default: off. */
  tableMode?: MarkdownTableMode;
  /** Visible text emitted for a thematic break. Default: ───. */
  horizontalRuleText?: string;
  /** Preserve source line spacing after headings and code blocks. */
  preserveSourceBlockSpacing?: boolean;
  /**
   * Treat Python-style `__name__` member, call, argument, and index identifiers as literal text
   * instead of emphasis delimiters. Disabled by default.
   */
  preserveDunderIdentifiers?: boolean;
  /**
   * Let links with any scheme (file:, data:, javascript:, ...) tokenize instead
   * of being dropped by markdown-it's built-in denylist. Only set this when the
   * caller's own `buildLink` already applies a scheme allowlist downstream.
   */
  allowAllLinkSchemes?: boolean;
};

function appendHeadingSeparator(state: RenderState, nextBlockStart: number | undefined) {
  const newlineCount = sourceBlockNewlineCount(
    state.preserveSourceBlockSpacing,
    nextBlockStart,
    state.headingLineEnd,
  );
  if (newlineCount === undefined) {
    appendParagraphSeparator(state, undefined, nextBlockStart);
    return;
  }
  if (newlineCount > 0) {
    state.env.projectionBudget?.charge(newlineCount);
    state.text += "\n".repeat(newlineCount);
  }
  state.headingLineEnd = undefined;
}

// These nine parser switches bound the prepared configurations to 512 entries.
// Parse state and rendered options remain local to each markdownToIRWithMeta call.
const markdownParsers = new Map<number, MarkdownItParser>();

function createMarkdownIt(options: MarkdownParseOptions, bounded = false): MarkdownItParser {
  const key =
    ((options.linkify ?? true) ? 1 : 0) |
    (options.preserveDunderIdentifiers ? 2 : 0) |
    (options.enableTaskLists ? 4 : 0) |
    (options.enableHtmlUnderline ? 8 : 0) |
    (options.enableSpoilers ? 16 : 0) |
    (options.tableMode && options.tableMode !== "off" ? 32 : 0) |
    (options.autolink === false ? 64 : 0) |
    (options.allowAllLinkSchemes ? 128 : 0) |
    (bounded ? 256 : 0);
  const prepared = markdownParsers.get(key);
  if (prepared) {
    return prepared;
  }
  const md = new MarkdownIt({
    html: false,
    linkify: options.linkify ?? true,
    breaks: false,
    typographer: false,
  });
  if (bounded) {
    // Table parsing may pad short rows before rendering sees them. Charge each block
    // token before markdown-it allocates it; the cached parser never owns a request's budget.
    md.block.State = class extends md.block.State {
      // Both bounded parse entry points pass the request's budget in env.
      declare env: { projectionBudget: MarkdownProjectionBudget };

      override push(type: string, tag: string, nesting: -1 | 0 | 1) {
        this.env.projectionBudget.charge(1);
        return super.push(type, tag, nesting);
      }
    };
  }
  md.linkify.set({ fuzzyLink: true });
  md.use(markdownItCjkFriendly);
  md.use(markdownItAssistantTranscriptRoles);
  if (options.preserveDunderIdentifiers) {
    md.inline.ruler.before(
      "emphasis",
      "markdown_core_dunder_identifiers",
      preserveDunderIdentifier,
    );
  }
  if (options.enableTaskLists) {
    md.core.ruler.before("inline", "markdown_core_task_lists", protectTaskListMarkers);
  }
  const enableHtmlUnderline = options.enableHtmlUnderline === true;
  md.inline.ruler.before("html_inline", RAW_HTML_TOKEN_TYPE, (state, silent) =>
    parseHtmlLexeme(state, silent, enableHtmlUnderline),
  );
  if (options.enableSpoilers) {
    // Spoiler delimiters can surround a line-leading role header. Normalize
    // them before semantic detection so later rendering cannot expose a role
    // boundary that the assistant annotation pass never saw.
    md.core.ruler.before("assistant_transcript_roles", "markdown_core_spoilers", (state) => {
      applySpoilerTokens(state.tokens as MarkdownToken[]);
    });
  }
  md.enable("strikethrough");
  if (options.tableMode && options.tableMode !== "off") {
    md.enable("table");
    md.block.ruler.before("table", "markdown_core_table_source", (state, line, _end, silent) => {
      // SAFETY: markdownToIRWithMeta creates and passes this parser's RenderEnv.
      const env = state.env as RenderEnv;
      if (!silent && env.tableSourceColumns) {
        const start = (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0);
        env.tableSourceColumns.set(line, start - state.src.lastIndexOf("\n", start - 1) - 1);
      }
      return false;
    });
  } else {
    md.disable("table");
  }
  if (options.autolink === false) {
    md.disable("autolink");
  }
  if (options.allowAllLinkSchemes) {
    // markdown-it's default validateLink drops file:/javascript:/vbscript:/data:
    // links before they ever tokenize as a link, so the raw `[label](href)`
    // source leaks through unparsed. Scheme allowlisting belongs to the
    // renderer's own buildLink policy, not this parser (see image-spans.ts).
    md.validateLink = () => true;
  }
  markdownParsers.set(key, md);
  return md;
}

/** Count fenced code body characters using the same block grammar as rendering. */
export function countMarkdownFencedCodeChars(
  markdown: string,
  projectionBudget?: MarkdownProjectionBudget,
): number {
  projectionBudget?.check(markdown.length);
  if (!markdown.includes("```") && !markdown.includes("~~~")) {
    return 0;
  }
  projectionBudget?.charge(markdown.length);
  const parser = createMarkdownIt(
    { linkify: false, autolink: false, tableMode: "bullets" },
    projectionBudget !== undefined,
  );
  let count = 0;
  for (const token of parser.parse(markdown, { projectionBudget })) {
    if (token.type === "fence") {
      // The parser's final LF frames the code body; counting it shifts the speech threshold.
      count += token.content.length - (token.content.endsWith("\n") ? 1 : 0);
    }
  }
  return count;
}

/** Locate table source ranges using the same block grammar as table rendering. */
export function findMarkdownTableRanges(markdown: string): Array<{ start: number; end: number }> {
  if (!markdown.includes("|")) {
    return [];
  }
  const parser = createMarkdownIt({ linkify: false, autolink: false, tableMode: "block" });
  const tableLines = parser
    .parse(markdown, {})
    .flatMap((token) => (token.type === "table_open" && token.map ? [token.map] : []));
  if (tableLines.length === 0) {
    return [];
  }
  const { lines, starts } = indexSourceLines(markdown);
  return tableLines.map(([first, after]) => ({
    start: starts[first] ?? 0,
    end: (starts[after - 1] ?? 0) + (lines[after - 1]?.length ?? 0),
  }));
}

function preserveDunderIdentifier(state: StateInline, silent: boolean): boolean {
  const match = /^__[\p{L}_][\p{L}\p{N}_]*__/u.exec(state.src.slice(state.pos, state.posMax));
  if (!match) {
    return false;
  }
  const identifier = match[0];
  const end = state.pos + identifier.length;
  const before = state.src[state.pos - 1];
  const beforeBefore = state.src[state.pos - 2];
  const after = end < state.posMax ? state.src[end] : undefined;
  const member = before === ".";
  const call = after === "(";
  const functionArgument = before === "(" && /[\p{L}\p{N}_]/u.test(beforeBefore ?? "");
  const index = after === "[";
  if (!member && !call && !functionArgument && !index) {
    return false;
  }
  // markdown-it also invokes matching rules silently while scanning labels;
  // both modes must consume the same source span.
  if (!silent) {
    state.push("text", "", 0).content = identifier;
  }
  state.pos = end;
  return true;
}

function protectTaskListMarkers(state: StateCore): void {
  const stack: Array<{ contentStarted: boolean }> = [];
  for (const token of state.tokens as MarkdownToken[]) {
    if (token.type === "list_item_open") {
      stack.push({ contentStarted: false });
      continue;
    }
    if (token.type === "list_item_close") {
      stack.pop();
      continue;
    }
    const item = stack.at(-1);
    if (!item || item.contentStarted) {
      continue;
    }
    if (token.type === "inline") {
      item.contentStarted = true;
      if (/^\[[ xX]\](?:[ \t]|\n|$)/u.test(token.content ?? "")) {
        token.taskListMarker = true;
        token.content = `\\${token.content}`;
      }
      continue;
    }
    if (token.type !== "paragraph_open") {
      item.contentStarted = true;
    }
  }
}

function parseHtmlLexeme(state: StateInline, silent: boolean, enableUnderline: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x3c) {
    return false;
  }
  const raw = matchMarkdownHtmlTag(state.src.slice(state.pos));
  if (!raw) {
    return false;
  }
  const tag = tokenizeHtmlTags(raw).next().value;
  const underlineTag =
    enableUnderline && tag && (tag.name === "u" || tag.name === "ins") ? tag : undefined;
  if (!silent) {
    if (underlineTag && !underlineTag.selfClosing) {
      const type = underlineTag.closing ? "underline_close" : "underline_open";
      // Plain image labels preserve the authored tag even when it represents a style in body text.
      state.push(type, "", 0).markup = raw;
    } else {
      const token = state.push(RAW_HTML_TOKEN_TYPE, "", 0);
      // Preserve the complete lexeme before entity decoding or text joining; raw
      // anchors intentionally leave linkLevel unchanged so their bodies still linkify.
      token.content = raw;
      if (tag) {
        defineMetadata(token, "htmlTags", [tag]);
      }
    }
  }
  state.pos += raw.length;
  return true;
}

function getAttr(token: MarkdownToken, name: string): string | null {
  return token.attrGet
    ? token.attrGet(name)
    : (token.attrs?.find(([key]) => key === name)?.[1] ?? null);
}

function markdownTableAlignmentFromToken(token: MarkdownToken): MarkdownTableAlignment | undefined {
  const value = getAttr(token, "style") ?? "";
  if (/text-align\s*:\s*left/i.test(value)) {
    return "left";
  }
  if (/text-align\s*:\s*center/i.test(value)) {
    return "center";
  }
  if (/text-align\s*:\s*right/i.test(value)) {
    return "right";
  }
  return undefined;
}

function createTextToken(base: MarkdownToken, content: string): MarkdownToken {
  return { ...base, type: "text", content, children: undefined };
}

function applySpoilerTokens(tokens: MarkdownToken[]): void {
  for (const token of tokens) {
    if (token.children && token.children.length > 0) {
      token.children = injectSpoilersIntoInline(token.children);
    }
  }
}

function injectSpoilersIntoInline(tokens: MarkdownToken[]): MarkdownToken[] {
  let totalDelims = 0;
  for (const token of tokens) {
    if (token.type !== "text") {
      continue;
    }
    const content = token.content ?? "";
    let i = 0;
    while (i < content.length) {
      const next = content.indexOf("||", i);
      if (next === -1) {
        break;
      }
      totalDelims += 1;
      i = next + 2;
    }
  }

  if (totalDelims < 2) {
    return tokens;
  }
  const usableDelims = totalDelims - (totalDelims % 2);

  const result: MarkdownToken[] = [];
  let spoilerOpen = false;
  let consumedDelims = 0;

  for (const token of tokens) {
    if (token.type !== "text") {
      result.push(token);
      continue;
    }

    const content = token.content ?? "";
    if (!content.includes("||")) {
      result.push(token);
      continue;
    }

    let index = 0;
    while (index < content.length) {
      const next = content.indexOf("||", index);
      if (next === -1) {
        result.push(createTextToken(token, content.slice(index)));
        break;
      }
      if (consumedDelims >= usableDelims) {
        result.push(createTextToken(token, content.slice(index)));
        break;
      }
      if (next > index) {
        result.push(createTextToken(token, content.slice(index, next)));
      }
      consumedDelims += 1;
      spoilerOpen = !spoilerOpen;
      result.push({
        type: spoilerOpen ? "spoiler_open" : "spoiler_close",
      });
      index = next + 2;
    }
  }

  return result;
}

function initRenderTarget(): RenderTarget {
  return {
    text: "",
    styles: [],
    openStyles: [],
    links: [],
    linkStack: [],
    annotations: [],
  };
}

function resolveRenderTarget(state: RenderState): RenderTarget {
  return state.table?.currentCell ?? state;
}

function writeText(state: RenderState, text: string, target: RenderTarget = state) {
  state.env.projectionBudget?.charge(text.length);
  target.text += text;
}

function appendText(state: RenderState, value: string, provenance?: object) {
  if (!value) {
    return;
  }
  const target = resolveRenderTarget(state);
  appendHtmlTags(target, provenance, target.text.length);
  // The bounded parser already charged the source. Reuse it if Markdown emits it
  // verbatim as the whole paragraph; table cells and generated text still pay per write.
  if (state.env.projectionBudget && target === state && !state.text && value === state.source) {
    state.text = state.source;
    return;
  }
  writeText(state, value, target);
}

function openStyle(state: RenderState, style: MarkdownStyle) {
  const target = resolveRenderTarget(state);
  target.openStyles.push({ style, start: target.text.length });
}

function closeStyle(state: RenderState, style: MarkdownStyle, rangeEnd?: number) {
  const target = resolveRenderTarget(state);
  for (let i = target.openStyles.length - 1; i >= 0; i -= 1) {
    const open = target.openStyles.at(i);
    if (open?.style === style) {
      const start = open.start;
      target.openStyles.splice(i, 1);
      const end = rangeEnd ?? target.text.length;
      if (end > start) {
        target.styles.push({ start, end, style });
      }
      return;
    }
  }
}

function appendParagraphSeparator(
  state: RenderState,
  token?: MarkdownToken,
  nextBlockStart?: number,
) {
  if (state.table) {
    return;
  }
  if (state.env.listStack.length > 0) {
    const currentList = state.env.listStack[state.env.listStack.length - 1];
    const directListParagraphLevel = (currentList?.openLevel ?? 0) + 2;
    const itemEnd = state.openListItems.at(-1)?.sourceEndLine;
    // Tight wrappers still separate sibling blocks inside their owning item.
    // Item transitions keep their existing spacing at list_item_close.
    const hasFollowingBlock =
      nextBlockStart !== undefined && itemEnd !== undefined && nextBlockStart < itemEnd;
    if (
      !hasFollowingBlock &&
      (token?.type !== "paragraph_close" ||
        token.hidden ||
        token.level !== directListParagraphLevel)
    ) {
      return;
    }
  }
  writeText(state, token?.hidden ? "\n" : "\n\n");
}

function appendTopLevelListSeparator(state: RenderState) {
  if (!state.text.endsWith("\n\n")) {
    writeText(state, "\n");
  }
}

function appendNestedListSeparator(state: RenderState) {
  if (!state.text.endsWith("\n")) {
    writeText(state, "\n");
  }
}

function appendListPrefix(
  state: RenderState,
  isTask: boolean,
): MarkdownListItemWithMetadata | undefined {
  const stack = state.env.listStack;
  const top = stack[stack.length - 1];
  if (!top) {
    return undefined;
  }
  top.index += 1;
  const itemStart = state.text.length;
  const indent = "  ".repeat(Math.max(0, stack.length - 1));
  const prefix = top.type === "ordered" ? `${top.index}. ` : "• ";
  writeText(state, indent);
  const markerStart = state.text.length;
  writeText(state, prefix);
  return {
    kind: top.type,
    listMarker: { start: markerStart, end: state.text.length },
    listId: top.id,
    ...(top.parentId !== undefined ? { parentListId: top.parentId } : {}),
    depth: stack.length - 1,
    start: itemStart,
    ...(isTask ? { task: true as const } : {}),
  };
}

function recordTaskMarker(state: RenderState, content: string): void {
  const item = state.openListItems.at(-1);
  if (!item?.task || item.taskMarker) {
    return;
  }
  const marker = /^\[[ xX]\][ \t]?/u.exec(content)?.[0];
  if (marker) {
    const start = resolveRenderTarget(state).text.length;
    item.taskMarker = { start, end: start + marker.length };
  }
}

function recordListSourceMetadata(
  state: RenderState,
  item: MarkdownListItemWithMetadata,
  token: MarkdownToken,
): void {
  if (!token.map) {
    return;
  }
  const { lines, starts, openedByLine } = (state.sourceIndex ??= indexSourceLines(state.source));
  const [startLine, endLine] = token.map;
  item.sourceStartLine = startLine;
  item.sourceEndLine = endLine;
  const line = lines[startLine] ?? "";
  const candidates = [...line.matchAll(/(?:^|[\t >])([-*+]|\d{1,9}[.)])(?=[\t ]|$)/gu)];
  const markerIndex = openedByLine.get(startLine) ?? 0;
  openedByLine.set(startLine, markerIndex + 1);
  const candidate = candidates[Math.min(markerIndex, candidates.length - 1)];
  const marker = candidate?.[1];
  if (!candidate || !marker) {
    return;
  }
  const markerOffset = candidate.index + candidate[0].lastIndexOf(marker);
  const markerEnd = markerOffset + marker.length;
  let paddingEnd = markerEnd;
  while (paddingEnd < line.length && /[\t ]/u.test(line[paddingEnd] ?? "")) {
    paddingEnd += 1;
  }
  const markerColumn = markdownSourceColumn(line.slice(0, markerEnd));
  const paddingColumns = markdownSourceColumn(line.slice(0, paddingEnd)) - markerColumn;
  item.sourceIndent =
    markerColumn + (paddingColumns === 0 || paddingColumns > 4 ? 1 : paddingColumns);
  const contentOffset = paddingColumns > 4 ? Math.min(markerEnd + 1, paddingEnd) : paddingEnd;
  const lineStart = starts[startLine] ?? 0;
  item.sourceMarker = {
    start: lineStart + markerOffset,
    end: lineStart + markerOffset + marker.length,
  };
  item.sourceContent = {
    start: lineStart + contentOffset,
    end: starts[endLine] ?? state.source.length,
  };
  if (!line.slice(contentOffset).replace(/[ \t\r\n]/gu, "")) {
    item.markerOnly = true;
  }
}

function renderInlineCode(state: RenderState, content: string) {
  if (!content) {
    return;
  }
  const target = resolveRenderTarget(state);
  const start = target.text.length;
  writeText(state, content, target);
  target.styles.push({ start, end: start + content.length, style: "code" });
}

function renderCodeBlock(
  state: RenderState,
  content: string,
  info: string | undefined,
  sourceNewlineCount: number | undefined,
  origin: "fenced" | "indented",
  sourceMap?: [number, number] | null,
  codeClosed?: boolean,
) {
  let code = content;
  if (!code.endsWith("\n")) {
    code = `${code}\n`;
  }
  const target = resolveRenderTarget(state);
  const start = target.text.length;
  const language = info?.trim().split(/\s+/, 1)[0] || undefined;
  writeText(state, code, target);
  target.styles.push(
    createStyleSpan({
      start,
      end: start + code.length,
      style: "code_block",
      language,
    }),
  );
  state.blocks.push({
    kind: "code_block",
    start,
    end: start + code.length,
    depth: state.env.listStack.length + state.blockquoteStack.length + 1,
    blockquoteDepth: state.blockquoteStack.length,
    codeOrigin: origin,
    ...(codeClosed !== undefined ? { codeClosed } : {}),
    ...(language ? { language } : {}),
    ...(sourceMap ? { sourceStartLine: sourceMap[0], sourceEndLine: sourceMap[1] } : {}),
  });
  if (state.env.listStack.length === 0) {
    const extraNewlines =
      sourceNewlineCount === undefined ? 1 : Math.max(0, sourceNewlineCount - 1);
    state.env.projectionBudget?.charge(extraNewlines);
    target.text += "\n".repeat(extraNewlines);
  }
}

function isFenceClosed(token: MarkdownToken): boolean {
  const sourceLines = (token.map?.[1] ?? 0) - (token.map?.[0] ?? 0);
  const content = token.content ?? "";
  const payloadLines =
    (content.match(/\n/gu)?.length ?? 0) + (content && !content.endsWith("\n") ? 1 : 0);
  return sourceLines >= payloadLines + 2;
}

function markdownSourceColumn(text: string): number {
  let column = 0;
  for (const character of text) {
    column += character === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

function handleLinkClose(state: RenderState) {
  const target = resolveRenderTarget(state);
  const link = target.linkStack.pop();
  if (!link?.href) {
    return;
  }
  const href = link.href.trim();
  if (!href) {
    return;
  }
  const start = link.labelStart;
  const end = target.text.length;
  const span = createMarkdownLinkSpan({ start, end, href }, link.autoLinked);
  target.links.push(span);
}

function initTableState(): TableState {
  return {
    sourceHeaders: [],
    sourceRows: [],
    currentSourceRow: [],
    headers: [],
    rows: [],
    aligns: [],
    currentRow: [],
    currentCell: null,
    inHeader: false,
  };
}

function finishTableCell(cell: RenderTarget): MarkdownTableCell {
  closeRemainingStyles(cell);
  return copyHtmlTags(cell, {
    text: cell.text,
    styles: cell.styles,
    links: cell.links,
    ...(cell.annotations.length > 0 ? { annotations: cell.annotations } : {}),
  });
}

function trimCell(cell: MarkdownTableCell): MarkdownTableCell {
  const text = cell.text;
  let start = text.length - text.trimStart().length;
  let end = text.trimEnd().length;
  // Code owns its edge whitespace; only surrounding cell padding may be trimmed.
  for (const span of cell.styles) {
    if (span.style === "code") {
      start = Math.min(start, span.start);
      end = Math.max(end, span.end);
    }
  }
  return start === 0 && end === text.length ? cell : sliceMarkdownIR(cell, start, end);
}

function appendCell(state: RenderState, cell: MarkdownTableCell) {
  if (!cell.text) {
    return;
  }
  // Repeated header metadata can outweigh its label (e.g. empty links). Count it before cloning.
  state.env.projectionBudget?.charge(
    cell.text.length +
      cell.styles.length +
      cell.links.length +
      (cell.annotations?.length ?? 0) +
      (cell.htmlTags?.length ?? 0),
  );
  appendMarkdownIR(
    state,
    copyHtmlTags(cell, {
      text: cell.text,
      styles: cell.styles.map(({ start, end, style }) => ({ start, end, style })),
      links: cell.links.map((link) => copyMarkdownLinkSpan(link)),
      annotations: cell.annotations?.map((annotation) => ({ ...annotation })),
    }),
  );
}

function collectTableBlock(
  state: RenderState,
  tableState: TableState,
  headerCells: MarkdownTableCell[],
  rowCells: MarkdownTableCell[][],
) {
  const table: MarkdownTableWithSource = {
    headers: headerCells.map((cell) => cell.text),
    rows: rowCells.map((row) => row.map((cell) => cell.text)),
    headerCells,
    rowCells,
    placeholderOffset: state.text.length,
    ...(tableState.aligns.some(Boolean) ? { aligns: [...tableState.aligns] } : {}),
  };
  state.collectedTables.push(table);
  if (tableState.sourceLines) {
    const [first, after] = tableState.sourceLines;
    const { lines, starts } = (state.sourceIndex ??= indexSourceLines(state.source));
    const column = state.env.tableSourceColumns?.get(first) ?? 0;
    defineMetadata(table, "source", {
      start: (starts[first] ?? 0) + column,
      end: (starts[after - 1] ?? 0) + (lines[after - 1]?.length ?? 0),
      // Continue list markers as indentation while retaining enclosing quote markers.
      prefix: (lines[first] ?? "").slice(0, column).replace(/[^\t >]/gu, " "),
      headers: tableState.sourceHeaders,
      rows: tableState.sourceRows,
    });
  }
}

function renderTable(state: RenderState) {
  const table = state.table;
  if (!table || !["block", "bullets", "code"].includes(state.tableMode)) {
    return;
  }
  const headers = table.headers.map(trimCell);
  const rows = table.rows.map((row) => row.map(trimCell));
  if (state.tableMode === "block") {
    collectTableBlock(state, table, headers, rows);
    // Reserve a coordinate so later siblings cannot share this table's container boundary.
    writeText(state, "\n");
    return;
  }
  if (state.tableMode === "bullets") {
    renderMarkdownTableBullets(
      headers,
      rows,
      (text) => {
        writeText(state, text);
      },
      (cell, rowLabel) => {
        const start = state.text.length;
        appendCell(state, cell);
        if (rowLabel) {
          state.styles.push({ start, end: state.text.length, style: "bold" });
        }
      },
    );
  } else {
    const code = renderMarkdownCodeTable(
      headers.map((cell) => cell.text),
      rows.map((row) => row.map((cell) => cell.text)),
    );
    if (code) {
      const start = state.text.length;
      state.text += code;
      state.styles.push({ start, end: state.text.length, style: "code_block" });
      if (state.env.listStack.length === 0) {
        writeText(state, "\n");
      }
    }
  }
}

function renderTokens(tokens: MarkdownToken[], state: RenderState): void {
  const nextMappedBlockStarts = computeNextMappedBlockStarts(tokens);
  for (const [tokenIndex, token] of tokens.entries()) {
    const inlineStyle = INLINE_STYLE_BY_TOKEN.get(token.type);
    if (inlineStyle) {
      if (inlineStyle !== "spoiler" || state.enableSpoilers) {
        if (token.type.endsWith("_open")) {
          openStyle(state, inlineStyle);
        } else {
          closeStyle(state, inlineStyle);
        }
      }
      continue;
    }
    switch (token.type) {
      case "inline":
        if (state.table?.currentCell) {
          state.table.currentSourceRow.push(token.content ?? "");
        }
        if (token.children) {
          renderTokens(token.children, state);
        }
        break;
      case "text":
        recordTaskMarker(state, token.content ?? "");
        appendText(state, token.content ?? "", token);
        break;
      case ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE: {
        const meta = (token.meta as AssistantTranscriptRoleTokenMeta | undefined)
          ?.assistantTranscriptRoleHeader;
        if (meta) {
          const target = resolveRenderTarget(state);
          appendHtmlTags(target, token, target.text.length);
          appendAssistantTranscriptRoleText(
            target,
            token.content ?? "",
            meta,
            state.env.projectionBudget,
          );
        } else {
          appendText(state, token.content ?? "", token);
        }
        break;
      }
      case "code_inline":
        renderInlineCode(state, token.content ?? "");
        break;
      case "link_open": {
        const target = resolveRenderTarget(state);
        const href = getAttr(token, "href") ?? "";
        target.linkStack.push({
          href,
          labelStart: target.text.length,
          autoLinked: token.markup === "linkify",
        });
        break;
      }
      case "link_close":
        handleLinkClose(state);
        break;
      case "image": {
        const meta = (token.meta as AssistantTranscriptRoleImageMeta | undefined)
          ?.assistantTranscriptRoleImage;
        appendImageAlternative(resolveRenderTarget(state), meta, token, state.env.projectionBudget);
        break;
      }
      case "softbreak":
      case "hardbreak":
        appendText(state, "\n");
        break;
      case "paragraph_close":
        appendParagraphSeparator(state, token, nextMappedBlockStarts[tokenIndex]);
        break;
      case "heading_open":
        state.headingLineEnd = token.map?.[1];
        state.headingBlock = {
          kind: "heading",
          start: state.text.length,
          end: state.text.length,
          depth: state.env.listStack.length + state.blockquoteStack.length + 1,
          blockquoteDepth: state.blockquoteStack.length,
          headingLevel: Number.parseInt(token.tag?.slice(1) ?? "", 10),
          headingOrigin: token.markup?.startsWith("#") ? "atx" : "setext",
          ...(token.map ? { sourceStartLine: token.map[0], sourceEndLine: token.map[1] } : {}),
        };
        if (state.headingStyle === "bold") {
          openStyle(state, "bold");
        } else if (state.headingStyle === "rich") {
          const style = HEADING_STYLE_BY_TAG.get(token.tag ?? "");
          if (style) {
            openStyle(state, style);
          }
        }
        break;
      case "heading_close":
        if (state.headingStyle === "bold") {
          closeStyle(state, "bold");
        } else if (state.headingStyle === "rich") {
          const style = HEADING_STYLE_BY_TAG.get(token.tag ?? "");
          if (style) {
            closeStyle(state, style);
          }
        }
        if (state.headingBlock) {
          state.blocks.push({ ...state.headingBlock, end: state.text.length });
        }
        state.headingBlock = undefined;
        appendHeadingSeparator(state, nextMappedBlockStarts[tokenIndex]);
        break;
      case "blockquote_open":
        if (state.blockquotePrefix) {
          writeText(state, state.blockquotePrefix);
        }
        state.blockquoteStack.push({
          start: state.text.length,
          depth: state.env.listStack.length + state.blockquoteStack.length + 1,
          blockquoteDepth: state.blockquoteStack.length + 1,
          ...(token.map ? { sourceStartLine: token.map[0], sourceEndLine: token.map[1] } : {}),
        });
        openStyle(state, "blockquote");
        break;
      case "blockquote_close": {
        const blockquote = state.blockquoteStack.pop();
        const end = Math.max(
          blockquote?.start ?? 0,
          state.text.endsWith("\n\n") ? state.text.length - 2 : state.text.length,
          (state.collectedTables.at(-1)?.placeholderOffset ?? -1) + 1,
        );
        closeStyle(state, "blockquote", end);
        if (blockquote) {
          state.blocks.push({ kind: "blockquote", ...blockquote, end });
        }
        break;
      }
      case "bullet_list_open":
      case "ordered_list_open": {
        if (state.env.listStack.length > 0) {
          appendNestedListSeparator(state);
        }
        const ordered = token.type === "ordered_list_open";
        state.env.listStack.push({
          type: ordered ? "ordered" : "bullet",
          index: ordered ? Number(getAttr(token, "start") ?? "1") - 1 : 0,
          openLevel: token.level ?? 0,
          id: state.nextListId++,
          ...(state.env.listStack.at(-1)?.id !== undefined
            ? { parentId: state.env.listStack.at(-1)?.id }
            : {}),
        });
        break;
      }
      case "bullet_list_close":
      case "ordered_list_close":
        state.env.listStack.pop();
        if (state.env.listStack.length === 0) {
          appendTopLevelListSeparator(state);
        }
        break;
      case "list_item_open": {
        const leadingInline =
          tokens[tokenIndex + 1]?.type === "paragraph_open" ? tokens[tokenIndex + 2] : undefined;
        const isTask = leadingInline?.type === "inline" && leadingInline.taskListMarker === true;
        const item = appendListPrefix(state, isTask);
        if (item) {
          recordListSourceMetadata(state, item, token);
          state.openListItems.push(item);
        }
        break;
      }
      case "list_item_close": {
        const item = state.openListItems.pop();
        if (item) {
          const end = state.text.length;
          const markerEnd = item.listMarker?.end ?? item.start ?? end;
          let contentStart = markerEnd;
          while (contentStart < end && /[ \t\r\n]/u.test(state.text[contentStart] ?? "")) {
            contentStart += 1;
          }
          let contentEnd = end;
          while (contentEnd > contentStart && /[ \t\r\n]/u.test(state.text[contentEnd - 1] ?? "")) {
            contentEnd -= 1;
          }
          const markerLineEnd = state.text.indexOf("\n", markerEnd);
          const markerContentEnd = markerLineEnd === -1 ? end : Math.min(markerLineEnd, end);
          const markerOnly = !state.text
            .slice(markerEnd, markerContentEnd)
            .replace(/[ \t\r\n]/gu, "");
          state.listItems.push(
            copyMarkdownListItem(item, {
              listMarker: item.listMarker,
              taskMarker: item.taskMarker,
              start: item.start,
              end,
              ...(contentEnd > contentStart ? { contentStart, contentEnd } : {}),
              markerOnly: (item.sourceMarker ? item.markerOnly : markerOnly) ? true : undefined,
            }),
          );
        }
        // Avoid double newlines (nested list's last item already added newline)
        if (!state.text.endsWith("\n")) {
          writeText(state, "\n");
        }
        break;
      }
      case "code_block":
      case "fence":
        renderCodeBlock(
          state,
          token.content ?? "",
          token.info,
          sourceBlockNewlineCount(
            state.preserveSourceBlockSpacing,
            nextMappedBlockStarts[tokenIndex],
            token.map?.[1],
          ),
          token.type === "fence" ? "fenced" : "indented",
          token.map,
          token.type === "fence" ? isFenceClosed(token) : undefined,
        );
        break;
      case "html_block":
      case "html_inline":
      case RAW_HTML_TOKEN_TYPE:
        appendText(state, token.content ?? "", token);
        break;

      case "table_open":
        if (state.tableMode !== "off") {
          state.table = initTableState();
          state.table.sourceLines = token.map ?? undefined;
          state.hasTables = true;
        }
        break;
      case "table_close":
        renderTable(state);
        state.table = null;
        break;
      case "thead_open":
        if (state.table) {
          state.table.inHeader = true;
        }
        break;
      case "thead_close":
        if (state.table) {
          state.table.inHeader = false;
        }
        break;
      case "tbody_open":
      case "tbody_close":
        break;
      case "tr_open":
        if (state.table) {
          state.table.currentRow = [];
          state.table.currentSourceRow = [];
        }
        break;
      case "tr_close":
        if (state.table) {
          if (state.table.inHeader) {
            state.table.headers = state.table.currentRow;
            state.table.sourceHeaders = state.table.currentSourceRow;
          } else {
            state.table.rows.push(state.table.currentRow);
            state.table.sourceRows.push(state.table.currentSourceRow);
          }
          state.table.currentRow = [];
        }
        break;
      case "th_open":
      case "td_open":
        if (state.table) {
          state.table.currentCell = initRenderTarget();
          if (token.type === "th_open" && state.table.inHeader) {
            state.table.aligns[state.table.currentRow.length] =
              markdownTableAlignmentFromToken(token);
          }
        }
        break;
      case "th_close":
      case "td_close":
        if (state.table?.currentCell) {
          state.table.currentRow.push(finishTableCell(state.table.currentCell));
          state.table.currentCell = null;
        }
        break;

      case "hr":
        {
          const start = state.text.length;
          if (state.horizontalRuleText) {
            writeText(state, `${state.horizontalRuleText}\n\n`);
          }
          state.blocks.push({
            kind: "thematic_break",
            start,
            end: start + state.horizontalRuleText.length,
            depth: state.env.listStack.length + state.blockquoteStack.length + 1,
            blockquoteDepth: state.blockquoteStack.length,
            ...(token.map ? { sourceStartLine: token.map[0], sourceEndLine: token.map[1] } : {}),
          });
        }
        break;
      default:
        if (token.children) {
          renderTokens(token.children, state);
        }
        break;
    }
  }
}

function closeRemainingStyles(target: RenderTarget) {
  for (const open of target.openStyles.toReversed()) {
    const end = target.text.length;
    if (end > open.start) {
      target.styles.push({
        start: open.start,
        end,
        style: open.style,
      });
    }
  }
  target.openStyles = [];
}

function appendSpans<T extends { start: number; end: number }>(
  into: T[],
  spans: T[],
  offset: number,
): void {
  for (const span of spans) {
    span.start += offset;
    span.end += offset;
    into.push(span);
  }
}

/** Transfers a separately owned IR slice, including its metadata, into an accumulator. */
export function appendMarkdownIR(target: MarkdownIR, source: MarkdownIR): void {
  const offset = target.text.length;
  appendHtmlTags(target, source, offset);
  target.text += source.text;
  appendSpans(target.styles, source.styles, offset);
  appendSpans(target.links, source.links, offset);
  if (source.annotations?.length) {
    appendSpans((target.annotations ??= []), source.annotations, offset);
  }
  const listItems: MarkdownListItemWithMetadata[] = source.listItems ?? [];
  for (const item of listItems) {
    for (const marker of [item.listMarker, item.taskMarker]) {
      if (marker) {
        marker.start += offset;
        marker.end += offset;
      }
    }
    // Source-coordinate metadata stays anchored to the authored Markdown.
    for (const key of ["start", "end", "contentStart", "contentEnd"] as const) {
      const value = item[key];
      if (value !== undefined) {
        item[key] = value + offset;
      }
    }
    (target.listItems ??= []).push(item);
  }
  const sourceWithMetadata: MarkdownIRWithMetadata = source;
  if (sourceWithMetadata.blocks?.length) {
    const targetWithMetadata: MarkdownIRWithMetadata = target;
    const blocks = targetWithMetadata.blocks ?? [];
    appendSpans(blocks, sourceWithMetadata.blocks, offset);
    attachBlockMetadata(target, blocks);
  }
}

export function markdownToIR(markdown: string, options: MarkdownParseOptions = {}): MarkdownIR {
  return markdownToIRWithMeta(markdown, options).ir;
}

function indexSourceLines(source: string) {
  const lines: string[] = [];
  const starts: number[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character !== "\r" && character !== "\n") {
      continue;
    }
    starts.push(start);
    lines.push(source.slice(start, index));
    if (character === "\r" && source[index + 1] === "\n") {
      index += 1;
    }
    start = index + 1;
  }
  starts.push(start);
  lines.push(source.slice(start));
  return { lines, starts, openedByLine: new Map<number, number>() };
}

export function markdownToIRWithMeta(
  markdown: string,
  options: MarkdownParseOptions = {},
): { ir: MarkdownIRWithMetadata; hasTables: boolean; tables: MarkdownTableMeta[] } {
  return parseMarkdownWithMeta(markdown, options);
}

/** Bounded rendering uses bullet tables, whose repeated headings are charged before copying. */
export function markdownToBoundedBulletIR(
  markdown: string,
  options: MarkdownParseOptions,
  projectionBudget: MarkdownProjectionBudget,
): MarkdownIR {
  projectionBudget.charge(markdown.length);
  return parseMarkdownWithMeta(markdown, { ...options, tableMode: "bullets" }, projectionBudget).ir;
}

function parseMarkdownWithMeta(
  markdown: string,
  options: MarkdownParseOptions,
  projectionBudget?: MarkdownProjectionBudget,
): { ir: MarkdownIRWithMetadata; hasTables: boolean; tables: MarkdownTableMeta[] } {
  const source = markdown ?? "";
  const env: RenderEnv = {
    projectionBudget,
    listStack: [],
    ...(options.tableMode === "block" ? { tableSourceColumns: new Map<number, number>() } : {}),
    assistantTranscriptRoleHeaders: options.assistantTranscriptRoleHeaders === true,
    assistantTranscriptRolePreserveLinks: options.assistantTranscriptRoleHeaders === true,
  };
  const md = createMarkdownIt(options, projectionBudget !== undefined);
  const tokens = md.parse(source, env);

  const tableMode = options.tableMode ?? "off";

  const state: RenderState = {
    ...initRenderTarget(),
    env,
    headingStyle: options.headingStyle ?? "none",
    blockquotePrefix: options.blockquotePrefix ?? "",
    enableSpoilers: options.enableSpoilers ?? false,
    tableMode,
    table: null,
    hasTables: false,
    collectedTables: [],
    horizontalRuleText: options.horizontalRuleText ?? "───",
    preserveSourceBlockSpacing: options.preserveSourceBlockSpacing ?? false,
    headingLineEnd: undefined,
    listItems: [],
    openListItems: [],
    nextListId: 0,
    blocks: [],
    headingBlock: undefined,
    blockquoteStack: [],
    source,
    sourceIndex: undefined,
  };

  renderTokens(tokens as MarkdownToken[], state);
  closeRemainingStyles(state);

  // Keep code whitespace and native-table coordinates; trim generated separators.
  const trimmedText = state.text.trimEnd();
  const trimmedLength = trimmedText.length;
  let codeEnd = 0;
  for (const span of state.styles) {
    if (span.style !== "code" && span.style !== "code_block") {
      continue;
    }
    codeEnd = Math.max(codeEnd, span.end);
  }
  const finalLength = Math.max(
    trimmedLength,
    codeEnd,
    (state.collectedTables.at(-1)?.placeholderOffset ?? -1) + 1,
  );
  const finalText =
    finalLength === state.text.length ? state.text : state.text.slice(0, finalLength);
  const annotations = sliceAnnotationSpans(state.annotations, 0, finalLength);
  const listItems = state.listItems.flatMap((item) => {
    const listMarker = item.listMarker
      ? sliceListMarker(item.listMarker, 0, finalLength)
      : undefined;
    const taskMarker = item.taskMarker
      ? sliceListMarker(item.taskMarker, 0, finalLength)
      : undefined;
    return listMarker || taskMarker
      ? [
          copyMarkdownListItem(item, {
            listMarker,
            taskMarker,
            start: item.start !== undefined ? Math.min(item.start, finalLength) : undefined,
            end: item.end !== undefined ? Math.min(item.end, finalLength) : undefined,
            contentStart:
              item.contentStart !== undefined
                ? Math.min(item.contentStart, finalLength)
                : undefined,
            contentEnd:
              item.contentEnd !== undefined ? Math.min(item.contentEnd, finalLength) : undefined,
            markerOnly: item.markerOnly,
          }),
        ]
      : [];
  });
  const blocks = state.blocks
    .map((block) => {
      const start = Math.min(block.start, finalLength);
      const end = Math.min(block.end, finalLength);
      return { ...block, start, end };
    })
    .toSorted(
      (left, right) =>
        left.start - right.start ||
        left.end - right.end ||
        left.depth - right.depth ||
        left.kind.localeCompare(right.kind),
    );

  const ir: MarkdownIR = {
    text: finalText,
    styles: sliceStyleSpans(state.styles, 0, finalLength),
    links: sliceLinkSpans(state.links, 0, finalLength),
    ...(annotations.length > 0 ? { annotations } : {}),
    ...(listItems.length > 0 ? { listItems } : {}),
  };
  attachBlockMetadata(ir, blocks);
  copyHtmlTags(state, ir, 0, finalLength);
  return {
    ir,
    hasTables: state.hasTables,
    tables: state.collectedTables.map((table) =>
      Object.assign(table, {
        placeholderOffset: Math.min(table.placeholderOffset, finalLength),
      }),
    ),
  };
}

export function chunkMarkdownIR(ir: MarkdownIR, limit: number): MarkdownIR[] {
  if (!ir.text) {
    return [];
  }
  if (limit <= 0 || ir.text.length <= limit) {
    return [ir];
  }

  const chunks = chunkText(ir.text, limit);
  const ranges: Array<{ start: number; end: number }> = [];
  const texts: string[] = [];
  let cursor = 0;

  chunks.forEach((chunk, index) => {
    if (!chunk) {
      return;
    }
    if (index > 0) {
      while (cursor < ir.text.length && /\s/.test(ir.text[cursor] ?? "")) {
        cursor += 1;
      }
    }
    const start = cursor;
    const end = Math.min(ir.text.length, start + chunk.length);
    ranges.push({ start, end });
    texts.push(chunk);
    cursor = end;
  });

  return sliceMarkdownIRRanges(ir, ranges).map((slice, index) => {
    slice.text = texts[index] ?? slice.text;
    return slice;
  });
}
