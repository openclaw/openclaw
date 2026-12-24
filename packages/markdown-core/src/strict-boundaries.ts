import type { MarkdownIt, StateBlock } from "markdown-it";

const linkDefinition = /^\[(?:\\[^]|[^[\]\\])+\]:/u;
const underline = /^ {0,3}(?:-+|=+)\s*$/mu;
const section = /^\*\*[^\s*\\](?:[^*]*[^\s*\\])?\*\*:?\s*$/u;

export function installStrictBoundaries(md: MarkdownIt, lists: boolean) {
  const blockStarts = md.block.ruler.getRules("blockquote");
  function stop(state: StateBlock, line: number, end: number) {
    const indent = state.sCount[line] ?? 0;
    if (indent < 0) {
      return false;
    }
    const inTable = state.parentType === "table";
    const text = (at: number) => state.getLines(at, at + 1, state.sCount[at] ?? 0, false);
    // Only a paragraph we split off may be interrupted by a later list number.
    if (
      !inTable &&
      state.env.boundaryLine === state.line &&
      /^(?:[*+]|\d{1,9}[.)])(?:[ \t]|$)/u.test(text(line))
    ) {
      return true;
    }
    if (
      inTable
        ? text(line).includes("|")
        : !lists ||
          indent >= Math.min(state.blkIndent, state.listIndent + 1, 4) ||
          !section.test(text(line)) ||
          /(?: {2}|\\)$/u.test(text(line - 1))
    ) {
      return false;
    }
    // Keep short rows and nested content intact without pulling outside text into the container.
    const maxIndent = inTable ? state.blkIndent + 3 : indent;
    let next = line + 1;
    while (
      next < end &&
      !state.isEmpty(next) &&
      (state.sCount[next] ?? 0) <= maxIndent &&
      ((state.sCount[next] ?? 0) < 0 || !blockStarts.some((rule) => rule(state, next, end, true)))
    ) {
      if (inTable && (state.sCount[next] ?? 0) < state.blkIndent) {
        return false;
      }
      next++;
    }
    const run = state.getLines(line, next, indent, false);
    if (
      (inTable && run.includes("|")) ||
      linkDefinition.test(run) ||
      underline.test(state.getLines(line, Math.min(next + 1, end), indent, false))
    ) {
      return false;
    }
    const after = inTable ? next : state.skipEmptyLines(next);
    if (after < end && !state.isEmpty(after) && (state.sCount[after] ?? 0) > maxIndent) {
      return false;
    }
    state.env.boundaryLine = line;
    return true;
  }
  md.block.ruler.push("strict_blocks", stop, { alt: ["blockquote", "paragraph"] });
}
