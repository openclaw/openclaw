import type { MarkdownIt, StateBlock } from "markdown-it";
import { findMarkdownCodeSpans } from "../../../packages/markdown-core/src/markdown-code-regions.js";

const MAX_MARKDOWN_DETAILS_DEPTH = 32;
const DISCLOSURE_TAG_RE = /<\/?(?:details|summary)(?=[\s>])[^>]*>/gi;
const DETAILS_STACK = Symbol("markdownDetailsStack");

export type MarkdownDetailsFrame = { hasSummary: boolean };
type DetailsBlockState = StateBlock & { [DETAILS_STACK]?: MarkdownDetailsFrame[] };
type DetailsToken = ReturnType<StateBlock["push"]>;
type DetailsTokenSink = {
  push(type: string, tag: string, nesting: -1 | 0 | 1): DetailsToken;
};
type MarkdownRawHtmlState = { context: string | null };

type MarkdownDisclosureTag = {
  end: number;
  kind: string;
  start: number;
};

function isEscapedMarkdownCharacter(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text.charAt(cursor) === "\\"; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isInsideMarkdownCode(
  index: number,
  codeSpans: ReadonlyArray<readonly [number, number]>,
): boolean {
  return codeSpans.some(([start, end]) => index >= start && index < end);
}

/** Disclosure markup is structural only when it starts the current Markdown block line. */
export function scanMarkdownDisclosureLine(
  line: string,
  codeSpans?: ReadonlyArray<readonly [number, number]>,
  lineOffset = 0,
): MarkdownDisclosureTag[] | null {
  const first = /^[ \t]*<\/?(?:details|summary)(?=[\s>])/i.exec(line);
  if (!first) {
    return null;
  }
  const spans = codeSpans ?? findMarkdownCodeSpans(line);
  const tags: MarkdownDisclosureTag[] = [];
  for (const match of line.matchAll(DISCLOSURE_TAG_RE)) {
    const start = match.index ?? 0;
    if (
      isEscapedMarkdownCharacter(line, start) ||
      isInsideMarkdownCode(lineOffset + start, spans)
    ) {
      continue;
    }
    // Unsupported spellings still belong to this line as literal text.
    tags.push({ end: start + match[0].length, kind: match[0].toLowerCase(), start });
  }
  return tags.length > 0 ? tags : null;
}

function pushInlineBlock(
  state: DetailsTokenSink,
  content: string,
  line: number,
  kind: "paragraph" | "summary" = "paragraph",
): void {
  if (kind === "paragraph" && !content.trim()) {
    return;
  }
  const tag = kind === "paragraph" ? "p" : "summary";
  const open = state.push(`${kind}_open`, tag, 1);
  open.map = [line, line + 1];
  const inline = state.push("inline", "", 0);
  inline.content = content;
  inline.map = [line, line + 1];
  inline.children = [];
  state.push(`${kind}_close`, tag, -1);
}

/** Share nesting decisions between rendered blocks and streaming-tail repair. */
export function walkMarkdownDisclosureTags(
  tags: readonly MarkdownDisclosureTag[],
  stack: MarkdownDetailsFrame[],
  options: {
    allowPendingSummary?: boolean;
    onOpen?: (tag: MarkdownDisclosureTag, expanded: boolean) => void;
    onClose?: (tag: MarkdownDisclosureTag) => void;
    onSummary?: (open: MarkdownDisclosureTag, close: MarkdownDisclosureTag) => void;
  } = {},
): boolean {
  let summaryClose = 0;
  for (let index = 0; index < tags.length; index += 1) {
    const tag = tags[index]!;
    const { kind } = tag;
    if (
      (kind === "<details>" || kind === "<details open>") &&
      stack.length < MAX_MARKDOWN_DETAILS_DEPTH
    ) {
      options.onOpen?.(tag, kind === "<details open>");
      stack.push({ hasSummary: false });
    } else if (kind === "</details>" && stack.length > 0) {
      options.onClose?.(tag);
      stack.pop();
    } else if (kind === "<summary>") {
      const frame = stack.at(-1);
      if (!frame || frame.hasSummary) {
        continue;
      }
      // Search each candidate at most once, even with repeated unmatched openers.
      summaryClose = Math.max(summaryClose, index + 1);
      while (summaryClose < tags.length && tags[summaryClose]!.kind !== "</summary>") {
        summaryClose += 1;
      }
      const close = tags[summaryClose];
      if (close) {
        options.onSummary?.(tag, close);
        frame.hasSummary = true;
        index = summaryClose;
      } else if (options.allowPendingSummary) {
        return true;
      }
    }
  }
  return false;
}

function pushDisclosureLine(
  state: DetailsTokenSink,
  line: string,
  lineNumber: number,
  stack: MarkdownDetailsFrame[],
  tags: readonly MarkdownDisclosureTag[],
): void {
  let cursor = 0;
  const flushText = (tag: MarkdownDisclosureTag, end = tag.end) => {
    // Unaccepted tags stay in the literal span between structural events.
    pushInlineBlock(state, line.slice(cursor, tag.start), lineNumber);
    cursor = end;
  };
  walkMarkdownDisclosureTags(tags, stack, {
    onOpen(tag, expanded) {
      flushText(tag);
      const token = state.push("details_open", "details", 1);
      if (expanded) {
        token.attrSet("open", "");
      }
    },
    onClose(tag) {
      flushText(tag);
      state.push("details_close", "details", -1);
    },
    onSummary(open, close) {
      flushText(open, close.end);
      pushInlineBlock(state, line.slice(open.end, close.start), lineNumber, "summary");
    },
  });
  pushInlineBlock(state, line.slice(cursor), lineNumber);
}

function detailsBlockRule(
  state: DetailsBlockState,
  startLine: number,
  _endLine: number,
  silent: boolean,
): boolean {
  if ((state.sCount[startLine] ?? 0) - state.blkIndent >= 4) {
    return false;
  }
  const start = (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
  const end = state.eMarks[startLine] ?? state.src.length;
  const line = state.src.slice(start, end);
  const tags = scanMarkdownDisclosureLine(line);
  if (!tags) {
    return false;
  }
  if (silent) {
    return true;
  }

  pushDisclosureLine(state, line, startLine, (state[DETAILS_STACK] ??= []), tags);
  state.line = startLine + 1;
  return true;
}

function openingRawHtmlContext(line: string): string | null {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("<!--")) {
    return "-->";
  }
  if (trimmed.startsWith("<?")) {
    return "?>";
  }
  if (trimmed.startsWith("<![CDATA[")) {
    return "]]>";
  }
  if (/^<![A-Za-z]/.test(trimmed)) {
    return ">";
  }
  const element = /^<(pre|script|style|textarea)(?=[\s>]|$)/i.exec(trimmed)?.[1];
  return element ? `</${element.toLowerCase()}>` : null;
}

export function consumeMarkdownRawHtmlLine(
  line: string,
  state: MarkdownRawHtmlState,
  codeSpans: ReadonlyArray<readonly [number, number]> = [],
  lineOffset = 0,
): boolean {
  const context = state.context ?? openingRawHtmlContext(line);
  if (!context) {
    return false;
  }
  const start = line.length - line.trimStart().length;
  if (!state.context && isInsideMarkdownCode(lineOffset + start, codeSpans)) {
    return false;
  }
  const content = context.startsWith("</") ? line.toLowerCase() : line;
  state.context = content.includes(context) ? null : context;
  return true;
}

/** Raw ownership ends at the native HTML token, including its enclosing container. */
export function findMarkdownRawHtmlRanges(
  markdown: string,
  markdownParser: MarkdownIt,
): Array<[number, number]> {
  const tokens: DetailsToken[] = [];
  markdownParser.block.parse(markdown, markdownParser, {}, tokens);
  const lineOffsets = [0];
  for (const match of markdown.matchAll(/\n/g)) {
    lineOffsets.push(match.index + 1);
  }
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    if (token.type !== "html_block" || !token.map) {
      continue;
    }
    const rawHtml: MarkdownRawHtmlState = { context: null };
    const lines = token.content.split("\n");
    for (let line = token.map[0]; line < token.map[1]; line += 1) {
      if (!consumeMarkdownRawHtmlLine(lines[line - token.map[0]] ?? "", rawHtml)) {
        continue;
      }
      const start = lineOffsets[line] ?? markdown.length;
      const end = lineOffsets[line + 1] ?? markdown.length;
      const previous = ranges.at(-1);
      if (previous?.[1] === start) {
        previous[1] = end;
      } else {
        ranges.push([start, end]);
      }
    }
  }
  return ranges;
}

export function installMarkdownDetails(markdownParser: MarkdownIt): void {
  markdownParser.block.ruler.before("html_block", "details_block", detailsBlockRule, {
    alt: ["paragraph", "reference", "blockquote"],
  });

  // CommonMark type-6/7 HTML blocks can absorb a later disclosure closer until
  // the next blank line. Continue scanning those blocks while a disclosure is
  // open, but leave raw HTML block types 1-5 entirely literal.
  markdownParser.core.ruler.after("block", "details_balance", (state) => {
    const output: DetailsToken[] = [];
    const stack: MarkdownDetailsFrame[] = [];

    for (const token of state.tokens) {
      if (token.type === "details_open") {
        stack.push({ hasSummary: false });
      } else if (token.type === "summary_open") {
        const frame = stack.at(-1);
        if (frame) {
          frame.hasSummary = true;
        }
      } else if (token.type === "details_close") {
        stack.pop();
      }
      if (token.type !== "html_block" || stack.length === 0) {
        output.push(token);
        continue;
      }

      const sink: DetailsTokenSink = {
        push(type, tag, nesting) {
          const next = new state.Token(type, tag, nesting);
          next.block = true;
          output.push(next);
          return next;
        },
      };
      const lines = token.content.split("\n");
      let pendingHtml = "";
      const rawHtml: MarkdownRawHtmlState = { context: null };
      const flushHtml = () => {
        if (!pendingHtml) {
          return;
        }
        const raw = sink.push("html_block", "", 0);
        raw.content = pendingHtml;
        raw.map = token.map;
        pendingHtml = "";
      };
      for (const [lineOffset, line] of lines.entries()) {
        const hasLineBreak = lineOffset < lines.length - 1;
        const tags = consumeMarkdownRawHtmlLine(line, rawHtml)
          ? null
          : scanMarkdownDisclosureLine(line);
        if (!tags) {
          pendingHtml += line + (hasLineBreak ? "\n" : "");
          continue;
        }
        flushHtml();
        const lineNumber = (token.map?.[0] ?? 0) + lineOffset;
        pushDisclosureLine(sink, line, lineNumber, stack, tags);
      }
      flushHtml();
    }

    // Streaming can end with open details; balance only our structured tokens at EOF.
    while (stack.length > 0) {
      const token = new state.Token("details_close", "details", -1);
      token.block = true;
      output.push(token);
      stack.pop();
    }
    let level = 0;
    for (const token of output) {
      if (token.nesting < 0) {
        level -= 1;
      }
      token.level = level;
      if (token.nesting > 0) {
        level += 1;
      }
    }
    state.tokens = output;
  });

  markdownParser.core.ruler.after("inline", "summary_formatting", (state) => {
    for (const [index, token] of state.tokens.entries()) {
      if (token.type !== "inline" || state.tokens[index - 1]?.type !== "summary_open") {
        continue;
      }
      // Only matched, attribute-free formatting becomes Markdown structure. Leave other HTML
      // to the usual escaping rule, including unfinished tags in a streaming label.
      const pending: DetailsToken[] = [];
      for (const child of token.children ?? []) {
        if (child.nesting === -1) {
          while (pending.length && pending.at(-1)!.level > child.level) {
            pending.pop();
          }
        }
        const match =
          child.type === "html_inline" && /^<(\/?)(strong|b|em|i|code)>$/i.exec(child.content);
        if (!match) {
          continue;
        }
        const name = match[2]!.toLowerCase();
        if (!match[1]) {
          pending.push(child);
          continue;
        }
        const open = pending.at(-1);
        if (!open || open.level !== child.level || open.content.toLowerCase() !== `<${name}>`) {
          continue;
        }
        pending.pop();
        const tag = name === "b" ? "strong" : name === "i" ? "em" : name;
        open.type = tag + "_open";
        open.tag = child.tag = tag;
        open.nesting = 1;
        child.type = tag + "_close";
        child.nesting = -1;
      }
    }
  });

  markdownParser.renderer.rules.details_open = (tokens, index) =>
    tokens[index]?.attrGet("open") === null ? "<details>" : "<details open>";
  markdownParser.renderer.rules.details_close = () => "</details>\n";
  markdownParser.renderer.rules.summary_open = () => "<summary>";
  markdownParser.renderer.rules.summary_close = () => "</summary>";
}
