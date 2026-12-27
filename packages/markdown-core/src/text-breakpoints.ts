const BREAK_SEARCH_TAIL = 16;

// All callers prefer a newline that advances the window. lastWhitespace is only
// meaningful as a fallback when lastNewline <= start.
export function scanParenAwareBreakpoints(
  text: string,
  start: number,
  end: number,
  skipTo?: (index: number) => number | undefined,
): { lastNewline: number; lastWhitespace: number } {
  let lastNewline = -1;
  let lastWhitespace = -1;
  if (!skipTo) {
    const window = text.slice(start, end);
    if (!window.includes("(")) {
      const newline = window.lastIndexOf("\n");
      lastNewline = newline < 0 ? -1 : start + newline;
      if (newline > 0) {
        return { lastNewline, lastWhitespace };
      }
      const offset =
        window.length > BREAK_SEARCH_TAIL
          ? Math.max(0, window.indexOf(" ", window.length - BREAK_SEARCH_TAIL))
          : 0;
      const whitespace = (offset ? window.slice(offset) : window).search(/[^\S\n][\S\n]*$/);
      lastWhitespace = whitespace < 0 ? -1 : start + offset + whitespace;
      return { lastNewline, lastWhitespace };
    }
  }
  let depth = 0;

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
    } else if (/\s/.test(char)) {
      lastWhitespace = i;
    }
  }

  return { lastNewline, lastWhitespace };
}
