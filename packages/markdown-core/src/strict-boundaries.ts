import type { MarkdownIt, StateBlock } from "markdown-it";

const escapesAndCode = /\\.|(?<!`)(`+)(?![`\s]).*?(?<!`)\1(?!`)/gu;
const spoiler = /(?<![\p{L}\p{M}\p{N}|])\|\|[^\s|](?:[^|]|\|(?!\|))*\|\|(?![\p{L}\p{N}|+-])/gu;

export function installStrictBoundaries(md: MarkdownIt, lists: boolean) {
  const blockStarts = md.block.ruler.getRules("blockquote");
  function stop(state: StateBlock, line: number, end: number, silent: boolean) {
    const inTable = state.parentType === "table";
    if (!silent || (!inTable && !lists)) {
      return false;
    }
    const indent = state.sCount[line] ?? 0;
    const row = state.getLines(line, line + 1, indent, false);
    if (inTable) {
      return !row.replace(escapesAndCode, "x").replace(spoiler, "").includes("|");
    }
    if (
      state.tokens.at(-1)?.type.endsWith("list_close") &&
      !state.isEmpty(state.line - 1) &&
      /^\d{1,9}[.)][ \t]/u.test(row)
    ) {
      return true;
    }
    if (!state.blkIndent || indent) {
      return false;
    }
    const previous = state.getLines(line - 1, line, 0, false);
    if (/(?: {2}|(?<!\\)(?:\\\\)*\\)$/u.test(previous)) {
      return false;
    }
    let next = line + 1;
    while (
      next < end &&
      state.sCount[next] === 0 &&
      !state.isEmpty(next) &&
      !blockStarts.some((rule) => rule(state, next, end, true))
    ) {
      next++;
    }
    const child = state.skipEmptyLines(next);
    return child >= end || (state.sCount[child] ?? 0) < 4;
  }
  md.block.ruler.push("strict_blocks", stop, { alt: ["blockquote", "paragraph"] });
}
