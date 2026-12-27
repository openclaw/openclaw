const BREAK_SEARCH_TAIL = 16;

export function findParenAwareBreakpoint(
  text: string,
  start: number,
  end: number,
  skipTo?: (index: number) => number | undefined,
): number {
  if (!skipTo) {
    const window = text.slice(start, end);
    if (!window.includes("(")) {
      const newline = window.lastIndexOf("\n");
      if (newline > 0) {
        return start + newline;
      }
      const offset =
        window.length > BREAK_SEARCH_TAIL
          ? Math.max(0, window.indexOf(" ", window.length - BREAK_SEARCH_TAIL))
          : 0;
      const whitespace = (offset ? window.slice(offset) : window).search(/[^\S\n][\S\n]*$/);
      return whitespace < 0 ? -1 : start + offset + whitespace;
    }
  }
  let depth = 0;
  let lastNewline = -1;
  let lastWhitespace = -1;

  for (let i = start; i < end; i++) {
    const skippedEnd = skipTo?.(i);
    if (skippedEnd !== undefined) {
      i = skippedEnd - 1;
      continue;
    }
    const char = text.charAt(i);
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")" && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth !== 0) {
      continue;
    }
    if (char === "\n") {
      lastNewline = i;
    } else if (lastNewline <= start && /\s/.test(char)) {
      lastWhitespace = i;
    }
  }

  return lastNewline > start ? lastNewline : lastWhitespace;
}
