import type { MarkdownIt, StateBlock } from "markdown-it";
import { matchMarkdownHtmlTag } from "./html-tags.js";

const htmlEnds = new WeakMap<StateBlock, Map<number, number>>();
const syntax = /\\.|`+|<(\/?)([a-z][\w-]*)(?:[ \t][^<>\n]*)?\/?>|\|\||\|/giu;
const formatting =
  /^(?:a|b|strong|i|em|u|ins|s|del|strike|code|pre|mark|sub|sup|span|tg-spoiler|tg-emoji|tg-time|tg-math)$/iu;

function* inlineMarkers(text: string) {
  let ticks = 0;
  for (const match of text.matchAll(syntax)) {
    const token = match[0];
    if (token.startsWith("`")) {
      ticks = ticks === token.length ? 0 : ticks || token.length;
    } else if (!ticks && (token.startsWith("|") || (match[2] && formatting.test(match[2])))) {
      yield match;
    }
  }
}

function matchedHtmlEnds(state: StateBlock, first: number) {
  const ends = new Map<number, number>();
  const open = new Map<string, number[]>();
  for (let line = first; line < state.lineMax; line++) {
    const start = (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0);
    const row = state.src.slice(start, state.eMarks[line]);
    if (!row || /^(?:`{3}|~{3})/u.test(row)) {
      open.clear();
      continue;
    }
    for (const { 0: token, 1: closing, 2: tag, index } of inlineMarkers(row)) {
      if (!tag || token.endsWith("/>") || matchMarkdownHtmlTag(token) !== token) {
        continue;
      }
      const name = tag.toLowerCase();
      const stack = open.get(name) ?? [];
      if (closing) {
        const from = stack.pop();
        if (from !== undefined) {
          ends.set(from, start + index + token.length);
        }
      } else {
        stack.push(start + index);
        open.set(name, stack);
      }
    }
  }
  htmlEnds.set(state, ends);
  return ends;
}

function hasCellSeparator(row: string, state: StateBlock, line: number, offset: number) {
  let spoiler = false;
  const opensSpoiler = /(?<![\p{L}\p{N}|])\|\|(?=[^\s|])/uy;
  let protectedUntil = 0;
  for (const { 0: token, 2: tag, index } of inlineMarkers(row)) {
    if (offset + index < protectedUntil) {
      continue;
    }
    if (tag) {
      protectedUntil =
        (htmlEnds.get(state) ?? matchedHtmlEnds(state, line)).get(offset + index) ?? 0;
    } else {
      opensSpoiler.lastIndex = index;
      if (token === "||" && (spoiler || opensSpoiler.test(row))) {
        spoiler = !spoiler;
      } else if (!spoiler) {
        return true;
      }
    }
  }
  return spoiler && (row.endsWith("|") || !state.src.includes("||", state.eMarks[line]));
}

export function installStrictBoundaries(md: MarkdownIt, lists: boolean) {
  const terminators = md.block.ruler.getRules("blockquote");
  // Markdown-it’s table rule terminates paragraphs but is absent from the blockquote terminators.
  const table = md.block.ruler.getRules("paragraph").find((rule) => !terminators.includes(rule));
  const released = new WeakMap<StateBlock, number>();
  function stop(state: StateBlock, line: number, end: number, silent: boolean) {
    const inTable = state.parentType === "table";
    const outdent = lists && state.blkIndent > 0 && state.sCount[line] === 0;
    const afterSplit = released.get(state) === state.line;
    if (!silent || !(inTable || outdent || afterSplit)) {
      return false;
    }
    const start = (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0);
    const row = state.src.slice(start, state.eMarks[line]).trimEnd();
    if (inTable) {
      const nextTable = table?.(state, line, end, true);
      if (nextTable || hasCellSeparator(row, state, line, start)) {
        return Boolean(nextTable);
      }
    } else if (afterSplit && /^\d{1,9}[.)][ \t]/u.test(row)) {
      return true;
    } else if (!outdent || /(?: {2}|\\)$/u.test(state.getLines(line - 1, line, 0, false))) {
      return false;
    }
    released.set(state, line);
    return true;
  }
  md.block.ruler.push("strict_blocks", stop, { alt: ["blockquote", "paragraph"] });
}
