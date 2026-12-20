import type { MarkdownIt, StateBlock, StateCore, StateInline, Token } from "markdown-it";
import { tokenizeHtmlTags } from "./html-tags.js";
import { RAW_HTML_TOKEN_TYPE } from "./ir-metadata.js";

function lineStart(state: StateBlock, line: number) {
  return (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0);
}

function indexHtmlSpans(text: string) {
  const ends = new Map<number, number>();
  const pending = new Map<string, number[]>();
  for (const tag of tokenizeHtmlTags(text)) {
    ends.set(tag.start, tag.end);
    if (tag.closing) {
      const start = pending.get(tag.name)?.pop();
      if (start !== undefined) {
        ends.set(start, tag.end);
      }
    } else if (!tag.selfClosing) {
      const stack = pending.get(tag.name) ?? [];
      stack.push(tag.start);
      pending.set(tag.name, stack);
    }
  }
  return ends;
}

type TableScan = { inline: StateInline; html?: Map<number, number> };

function skipInline(scan: TableScan, pos: number) {
  const { inline } = scan;
  if (inline.src[pos] === "<") {
    scan.html ??= indexHtmlSpans(inline.src);
    inline.pos = scan.html.get(pos) ?? pos + 1;
  } else {
    inline.pos = pos;
    inline.md.inline.skipToken(inline);
  }
}

function isTableRow(state: StateBlock, line: number, scan: TableScan) {
  const { inline } = scan;
  const start = lineStart(state, line);
  const end = state.eMarks[line] ?? start;
  const text = state.src;
  const row = text.slice(start, end);
  if (!row.includes("|")) {
    return false;
  }
  const syntax = /[\x60[<\\|]/gu;
  for (let match = syntax.exec(row); match; match = syntax.exec(row)) {
    const pos = start + match.index;
    const char = match[0];
    if (char === "|") {
      const prefix = row.slice(0, match.index);
      if (
        !text.startsWith("||", pos) ||
        !/(?:^|[\s:\p{S}])(?:\*\*)?$/u.test(prefix) ||
        /[\s|]/u.test(text[pos + 2] ?? "")
      ) {
        return true;
      }
      const markers = /\|\||[\x60<\\]/gu;
      markers.lastIndex = pos + 2;
      let next = markers.exec(text);
      while (next && next[0] !== "||") {
        skipInline(scan, next.index);
        markers.lastIndex = inline.pos;
        next = markers.exec(text);
      }
      const close = next?.index ?? -1;
      if (
        close <= pos + 2 ||
        /[\s|]/u.test(text[close - 1] ?? "") ||
        /[\p{L}\p{N}|]/u.test(text[close + 2] ?? "")
      ) {
        return true;
      }
      inline.pos = close + 2;
    } else {
      skipInline(scan, pos);
      if (char === "[" && inline.pos === pos + 1) {
        const close = state.md.helpers.parseLinkLabel(inline, pos, true);
        if (close > pos && text[close + 1] === "[") {
          const reference = state.md.helpers.parseLinkLabel(inline, close + 1, false);
          if (reference > close) {
            inline.pos = reference + 1;
          }
        }
      }
    }
    if (inline.pos > end) {
      if (char !== "<" && /\n[ \t]*\n/u.test(text.slice(pos, inline.pos))) {
        continue;
      }
      if (char === "[" && /^[ \t]*\|/u.test(text.slice(inline.pos))) {
        continue;
      }
      return false;
    }
    syntax.lastIndex = inline.pos - start;
  }
  return false;
}

function listBreaks(tokens: Token[], outdents: Set<number>) {
  const breaks: { token: Token; index: number; line: number }[] = [];
  const tags: { name: string; count: number }[] = [];
  for (const token of tokens) {
    if (
      token.type === "list_item_open" ||
      token.type === "blockquote_open" ||
      token.type === "blockquote_close"
    ) {
      if (!["pre", "code"].includes(tags.at(-1)?.name ?? "")) {
        tags.length = 0;
      }
    }
    if (token.type !== "inline" || !token.map || !token.children) {
      continue;
    }
    let spoiler: number | undefined;
    for (const [index, child] of token.children.entries()) {
      const literal = tags.at(-1)?.name;
      if (child.type === RAW_HTML_TOKEN_TYPE) {
        const tag = tokenizeHtmlTags(child.content).next().value;
        if (!tag || tag.selfClosing) {
          continue;
        }
        if (
          (literal === "code" || literal === "pre") &&
          !(tag.closing && tag.name === literal) &&
          !(literal === "pre" && tag.name === "code")
        ) {
          continue;
        }
        if (!tag.closing) {
          tags.push({ name: tag.name, count: breaks.length });
        } else if (tag.name === literal) {
          breaks.length = Math.min(breaks.length, tags.pop()?.count ?? breaks.length);
        }
      }
      if (literal !== "code" && literal !== "pre" && child.type === "text") {
        for (
          let at = child.content.indexOf("||");
          at >= 0;
          at = child.content.indexOf("||", at + 2)
        ) {
          if (spoiler === undefined) {
            spoiler = breaks.length;
          } else {
            breaks.length = Math.min(breaks.length, spoiler);
            spoiler = undefined;
          }
        }
      }
      if (child.type === "softbreak" && !child.level && child.map) {
        const line = token.map[0] + child.map[0];
        if (outdents.has(line) && breaks.at(-1)?.token !== token) {
          breaks.push({ token, index, line });
        }
      }
    }
  }
  return breaks;
}

function splitListParagraphs(state: StateCore, outdents: Set<number>) {
  const breaks = listBreaks(state.tokens, outdents);
  if (!breaks.length) {
    return;
  }
  const output: Token[] = [];
  const stack: { open: Token; closed: boolean; after?: number }[] = [];
  let cursor = 0,
    level = 0;
  function emit(token: Token) {
    if (token.nesting < 0) {
      level--;
    }
    token.level = level;
    token.block = true;
    output.push(token);
    if (token.nesting > 0) {
      level++;
    }
  }
  for (const [index, token] of state.tokens.entries()) {
    const frame = stack.at(-1);
    const split = breaks[cursor];
    if (split?.token === token) {
      cursor++;
      const opener = state.tokens[index - 1],
        closer = state.tokens[index + 1];
      if (
        frame?.open.type === "list_item_open" &&
        !frame.closed &&
        opener?.type === "paragraph_open" &&
        closer?.type === "paragraph_close" &&
        token.children &&
        token.map
      ) {
        const tail = new state.Token("inline", "", 0);
        const lines = token.content.split("\n");
        tail.content = lines.splice(split.line - token.map[0]).join("\n");
        token.content = lines.join("\n");
        tail.children = token.children.splice(split.index + 1);
        token.children.pop();
        tail.map = [split.line, token.map[1]];
        token.map = [token.map[0], split.line];
        opener.map = token.map;
        emit(token);
        const close = new state.Token("paragraph_close", "p", -1);
        close.hidden = opener.hidden;
        emit(close);
        for (let i = stack.length - 1; i >= 0; i--) {
          const current = stack[i];
          if (!current || current.closed || !["li", "ol", "ul"].includes(current.open.tag)) {
            break;
          }
          current.closed = true;
          const { type, tag, map, markup } = current.open;
          if (map) {
            map[1] = split.line;
          }
          const end = new state.Token(type.replace("_open", "_close"), tag, -1);
          end.markup = markup;
          emit(end);
        }
        const paragraph = new state.Token("paragraph_open", "p", 1);
        paragraph.map = tail.map;
        closer.hidden = false;
        emit(paragraph);
        emit(tail);
        continue;
      }
    }
    if (frame?.closed && token.type === "list_item_open") {
      const open = new state.Token(frame.open.type, frame.open.tag, 1);
      open.markup = frame.open.markup;
      if (token.map) {
        open.map = [token.map[0], frame.after ?? token.map[1]];
      }
      if (open.type === "ordered_list_open") {
        open.attrSet("start", token.info);
      }
      frame.open = open;
      frame.closed = false;
      const previous = output.at(-1);
      if (
        previous?.type === "bullet_list_close" &&
        open.type === "bullet_list_open" &&
        previous.markup === token.markup
      ) {
        output.pop();
        level++;
      } else {
        emit(open);
      }
    }
    if (token.tag !== "p") {
      if (token.nesting === 1) {
        stack.push({ open: token, closed: false, after: token.map?.[1] });
      }
      if (token.nesting === -1 && stack.pop()?.closed) {
        continue;
      }
    }
    emit(token);
  }
  state.tokens = output;
}

export function installStrictBoundaries(md: MarkdownIt, tables: boolean, lists: boolean) {
  const terminators = md.block.ruler.getRules("blockquote");
  const table = tables
    ? md.block.ruler.getRules("paragraph").find((rule) => !terminators.includes(rule))
    : undefined;
  const spans = new WeakMap<StateBlock, TableScan>();
  const released = new WeakMap<StateBlock, number>();
  const flat = new WeakMap<object, Set<number>>();
  md.block.ruler.before(
    "paragraph",
    "strict_blocks",
    (state, line, end, silent) => {
      if (!silent) {
        return false;
      }
      if (table && state.parentType === "table") {
        if (table(state, line, end, true)) {
          return true;
        }
        let scan = spans.get(state);
        if (!scan) {
          scan = { inline: new md.inline.State(state.src, md, state.env, []) };
          spans.set(state, scan);
        }
        if (isTableRow(state, line, scan)) {
          return false;
        }
        released.set(state, line);
        return true;
      }
      if (
        state.parentType === "paragraph" &&
        released.get(state) === state.line &&
        /^\d{1,9}[.)][ \t]/u.test(state.src.slice(lineStart(state, line), state.eMarks[line]))
      ) {
        return true;
      }
      if (!lists || state.listIndent < 0 || state.sCount[line] !== 0) {
        return false;
      }
      if (state.parentType === "blockquote") {
        return true;
      }
      if (
        state.parentType !== "paragraph" ||
        !state.blkIndent ||
        !state.env ||
        typeof state.env !== "object"
      ) {
        return false;
      }
      let lines = flat.get(state.env);
      if (!lines) {
        lines = new Set<number>();
        flat.set(state.env, lines);
      }
      lines.add(line);
      if (!table || !state.src.slice(lineStart(state, line), state.eMarks[line]).includes("|")) {
        return false;
      }
      const indent = state.blkIndent;
      state.blkIndent = 0;
      try {
        return table(state, line, end, true);
      } finally {
        state.blkIndent = indent;
      }
    },
    { alt: ["blockquote", "paragraph"] },
  );
  if (!lists) {
    return;
  }
  const positions = new WeakMap<StateInline, { offset: number; line: number }>();
  md.inline.ruler.before("text", "strict_softbreak", (state, silent) => {
    const last = state.tokens.at(-1);
    if (!silent && last?.type === "softbreak" && !last.map) {
      const position = positions.get(state) ?? { offset: 0, line: 0 };
      position.line += state.src.slice(position.offset, state.pos).split("\n").length - 1;
      position.offset = state.pos;
      positions.set(state, position);
      last.map = [position.line, position.line + 1];
    }
    return false;
  });
  md.core.ruler.after("text_join", "strict_lists", (state) => {
    const lines = flat.get(state.env);
    if (lines) {
      flat.delete(state.env);
      splitListParagraphs(state, lines);
    }
  });
}
