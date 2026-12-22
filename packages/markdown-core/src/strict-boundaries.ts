import type { MarkdownIt, StateBlock } from "markdown-it";

function hasCellSeparator(row: string, state: StateBlock, line: number) {
  let ticks = 0;
  let htmlDepth = 0;
  let spoiler = false;
  const opensSpoiler = /(?<![\p{L}\p{N}|])\|\|(?=[^\s|])/uy;
  const syntax = /\\.|`+|<\/?[a-z][\w-]*(?:\s[^<>]*)?\/?>|\|\||\|/giu;
  const selfClosing = /^<(?:br|hr|img|input|wbr|tg-map)\b|\/>$/iu;
  for (const { 0: token, index } of row.matchAll(syntax)) {
    if (token.startsWith("`")) {
      ticks = ticks === token.length ? 0 : ticks || token.length;
    } else if (!ticks && token.startsWith("<") && !selfClosing.test(token)) {
      htmlDepth = Math.max(0, htmlDepth + (token.startsWith("</") ? -1 : 1));
    } else if (!ticks && !htmlDepth && token.startsWith("|")) {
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
  const table = md.block.ruler.getRules("paragraph").find((rule) => !terminators.includes(rule));
  const released = new WeakMap<StateBlock, number>();
  function stop(state: StateBlock, line: number, end: number, silent: boolean) {
    const inTable = state.parentType === "table";
    const outdent = lists && state.blkIndent > 0 && state.sCount[line] === 0;
    const afterSplit = released.get(state) === state.line;
    if (!silent || !(inTable || outdent || afterSplit)) {
      return false;
    }
    const row = state.getLines(line, line + 1, state.blkIndent, false).trim();
    if (inTable) {
      const nextTable = table?.(state, line, end, true);
      if (nextTable || hasCellSeparator(row, state, line)) {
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
