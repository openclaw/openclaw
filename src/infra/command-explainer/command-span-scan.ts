export type CommandSpanSourceRange = {
  startIndex: number;
  endIndex: number;
};

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function lineContinuationLength(source: string, index: number): number {
  const next = source[index + 1];
  if (next === "\n") {
    return 2;
  }
  if (next === "\r") {
    return source[index + 2] === "\n" ? 3 : 2;
  }
  return 0;
}

function skipSingleQuoted(source: string, start: number): number | null {
  const end = source.indexOf("'", start + 1);
  return end < 0 ? null : end + 1;
}

function skipAnsiCQuoted(source: string, start: number): number | null {
  let index = start + 2;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      if (source[index + 1] === undefined) {
        return null;
      }
      index += 2;
      continue;
    }
    if (char === "'") {
      return index + 1;
    }
    index += 1;
  }
  return null;
}

function skipDoubleQuoted(source: string, start: number): number | null {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '"') {
      return index + 1;
    }
    if (char === "\\") {
      const continuation = lineContinuationLength(source, index);
      if (continuation > 0) {
        index += continuation;
        continue;
      }
      if (source[index + 1] === undefined) {
        return null;
      }
      index += 2;
      continue;
    }
    index += 1;
  }
  return null;
}

function maskedSource(source: string, ranges: readonly CommandSpanSourceRange[]): string {
  if (ranges.length === 0) {
    return source;
  }
  const sorted = ranges
    .map((range) => ({
      startIndex: Math.max(0, Math.min(source.length, range.startIndex)),
      endIndex: Math.max(0, Math.min(source.length, range.endIndex)),
    }))
    .filter((range) => range.startIndex < range.endIndex)
    .toSorted((left, right) => left.startIndex - right.startIndex);
  let masked = "";
  let cursor = 0;
  for (const range of sorted) {
    if (range.endIndex <= cursor) {
      continue;
    }
    const startIndex = Math.max(cursor, range.startIndex);
    masked += source.slice(cursor, startIndex);
    masked += " ".repeat(range.endIndex - startIndex);
    cursor = range.endIndex;
  }
  return masked + source.slice(cursor);
}

/**
 * Return true when a parser command span contains an active shell separator
 * outside quoted data, comments, redirections, or parser-owned ranges
 * (substitutions, test/arithmetic syntax, and parameter expansions).
 * Unknown or unclosed syntax also returns true so callers fail closed.
 */
export function commandSpanHasSeparator(
  source: string,
  inertRanges: readonly CommandSpanSourceRange[] = [],
): boolean {
  const masked = maskedSource(source, inertRanges);
  let index = 0;
  let wordStarted = false;

  while (index < masked.length) {
    const char = masked[index]!;
    if (char === " " || char === "\t") {
      wordStarted = false;
      index += 1;
      continue;
    }
    if (char === "\n" || char === "\r") {
      return true;
    }
    if (char === "#" && !wordStarted) {
      index += 1;
      while (index < masked.length) {
        const commentChar = masked[index]!;
        if (commentChar === "\n" || commentChar === "\r") {
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === ";") {
      return true;
    }
    if (char === "&") {
      const previous = masked[index - 1];
      const next = masked[index + 1];
      const previousRedirect =
        (previous === ">" || previous === "<") && !isEscaped(masked, index - 1);
      if (previousRedirect || next === ">") {
        wordStarted = true;
        index += 1;
        continue;
      }
      return true;
    }
    if (char === "|") {
      if (masked[index - 1] === ">" && !isEscaped(masked, index - 1)) {
        wordStarted = true;
        index += 1;
        continue;
      }
      return true;
    }
    if (char === "\\") {
      const continuation = lineContinuationLength(source, index);
      if (continuation > 0) {
        index += continuation;
        continue;
      }
      if (masked[index + 1] === undefined) {
        return true;
      }
      wordStarted = true;
      index += 2;
      continue;
    }
    if (char === "'") {
      wordStarted = true;
      const end = skipSingleQuoted(source, index);
      if (end === null) {
        return true;
      }
      index = end;
      continue;
    }
    if (char === '"') {
      wordStarted = true;
      const end = skipDoubleQuoted(source, index);
      if (end === null) {
        return true;
      }
      index = end;
      continue;
    }
    if (char === "`") {
      return true;
    }
    if (char === "$") {
      const next = masked[index + 1];
      if (next === "$") {
        wordStarted = true;
        index += 2;
        continue;
      }
      if (next === "'") {
        wordStarted = true;
        const end = skipAnsiCQuoted(source, index);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      if (next === '"') {
        wordStarted = true;
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      if (next === "(" || next === "{" || next === "[") {
        return true;
      }
      wordStarted = true;
      index += 1;
      continue;
    }
    if (char === "<" || char === ">") {
      if (masked[index + 1] === "(") {
        return true;
      }
      wordStarted = true;
      index += 1;
      continue;
    }
    if (
      !wordStarted &&
      ((char === "[" && masked[index + 1] === "[") || (char === "(" && masked[index + 1] === "("))
    ) {
      return true;
    }
    wordStarted = true;
    index += 1;
  }
  return false;
}
