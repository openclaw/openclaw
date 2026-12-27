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

function skipBacktick(source: string, start: number): number | null {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      if (source[index + 1] === undefined) {
        return null;
      }
      index += 2;
      continue;
    }
    if (char === "`") {
      return index + 1;
    }
    index += 1;
  }
  return null;
}

function skipCommandSubstitution(source: string, start: number): number | null {
  const frames: Array<{ quote: "'" | '"' | null; parenDepth: number; wordStarted: boolean }> = [
    { quote: null, parenDepth: 0, wordStarted: false },
  ];
  let index = start + 2;
  while (index < source.length) {
    const frame = frames[frames.length - 1]!;
    const char = source[index]!;
    if (frame.quote === "'") {
      if (char === "'") {
        frame.quote = null;
      }
      index += 1;
      continue;
    }
    if (frame.quote === '"') {
      if (char === "\\") {
        if (source[index + 1] === undefined) {
          return null;
        }
        index += 2;
        continue;
      }
      if (char === '"') {
        frame.quote = null;
        index += 1;
        continue;
      }
      if (char === "`") {
        const end = skipBacktick(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (char === "$") {
        const next = source[index + 1];
        if (next === "(") {
          frames.push({ quote: null, parenDepth: 0, wordStarted: false });
          index += 2;
          continue;
        }
        if (next === "{") {
          const end = skipParameterExpansion(source, index);
          if (end === null) {
            return null;
          }
          index = end;
          continue;
        }
      }
      index += 1;
      continue;
    }
    if (char === "\\") {
      if (source[index + 1] === undefined) {
        return null;
      }
      frame.wordStarted = true;
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      frame.quote = char;
      frame.wordStarted = true;
      index += 1;
      continue;
    }
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      frame.wordStarted = true;
      index = end;
      continue;
    }
    if (char === "$") {
      const next = source[index + 1];
      if (next === "(") {
        frame.wordStarted = true;
        frames.push({ quote: null, parenDepth: 0, wordStarted: false });
        index += 2;
        continue;
      }
      if (next === "{") {
        const end = skipParameterExpansion(source, index);
        if (end === null) {
          return null;
        }
        frame.wordStarted = true;
        index = end;
        continue;
      }
      if (next === "'") {
        const end = skipAnsiCQuoted(source, index);
        if (end === null) {
          return null;
        }
        frame.wordStarted = true;
        index = end;
        continue;
      }
      if (next === '"') {
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return null;
        }
        frame.wordStarted = true;
        index = end;
        continue;
      }
    }
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      frame.wordStarted = false;
      index += 1;
      continue;
    }
    if (char === "#" && !frame.wordStarted) {
      index += 1;
      while (index < source.length) {
        const commentChar = source[index]!;
        if (commentChar === "\n" || commentChar === "\r") {
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === "(") {
      frame.parenDepth += 1;
      frame.wordStarted = false;
      index += 1;
      continue;
    }
    if (char === ")") {
      if (frame.parenDepth > 0) {
        frame.parenDepth -= 1;
        frame.wordStarted = false;
        index += 1;
        continue;
      }
      frames.pop();
      index += 1;
      if (frames.length === 0) {
        return index;
      }
      continue;
    }
    frame.wordStarted = true;
    index += 1;
  }
  return null;
}

function skipParameterExpansion(source: string, start: number): number | null {
  let index = start + 2;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  while (index < source.length) {
    const char = source[index]!;
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        const next = source[index + 1];
        if (next === undefined || next === "\n" || next === "\r") {
          return null;
        }
        index += 2;
        continue;
      }
      if (char === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (char === "`") {
        const end = skipBacktick(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (char === "$") {
        const next = source[index + 1];
        if (next === "(") {
          const end = skipCommandSubstitution(source, index);
          if (end === null) {
            return null;
          }
          index = end;
          continue;
        }
        if (next === "{") {
          depth += 1;
          index += 2;
          continue;
        }
      }
      index += 1;
      continue;
    }
    if (char === "\\") {
      const next = source[index + 1];
      if (next === undefined || next === "\n" || next === "\r") {
        return null;
      }
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "$") {
      const next = source[index + 1];
      if (next === "'") {
        const end = skipAnsiCQuoted(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === '"') {
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === "(") {
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === "[") {
        return null;
      }
      if (next === "{") {
        depth += 1;
        index += 2;
        continue;
      }
    }
    if (char === "}") {
      depth -= 1;
      index += 1;
      if (depth === 0) {
        return index;
      }
      continue;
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
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "$") {
      const next = source[index + 1];
      if (next === "(") {
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === "{") {
        const end = skipParameterExpansion(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return null;
}

function skipTestCommand(source: string, start: number): number | null {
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
      const end = skipSingleQuoted(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === '"') {
      const end = skipDoubleQuoted(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "$") {
      const next = source[index + 1];
      if (next === "'") {
        const end = skipAnsiCQuoted(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === '"') {
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === "(") {
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
      if (next === "{") {
        const end = skipParameterExpansion(source, index);
        if (end === null) {
          return null;
        }
        index = end;
        continue;
      }
    }
    if (char === "]" && source[index + 1] === "]") {
      return index + 2;
    }
    index += 1;
  }
  return null;
}

function skipArithmeticCommand(source: string, start: number): number | null {
  let index = start;
  let depth = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      if (source[index + 1] === undefined) {
        return null;
      }
      index += 2;
      continue;
    }
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "$" && source[index + 1] === "(") {
      const end = skipCommandSubstitution(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      index += 1;
      if (depth === 0) {
        return index;
      }
      continue;
    }
    index += 1;
  }
  return null;
}

/**
 * Return true when a parsed command span contains an active shell separator
 * outside quoted data, comments, substitutions, or test/arithmetic syntax.
 * Unknown or unclosed syntax also returns true so callers fail closed.
 */
export function commandSpanHasSeparator(source: string): boolean {
  let index = 0;
  let wordStarted = false;
  let wordStart = 0;
  let segmentHasNonAssignmentWord = false;
  const assignmentWord = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

  const finishWord = (end: number) => {
    if (!wordStarted) {
      return;
    }
    if (!assignmentWord.test(source.slice(wordStart, end))) {
      segmentHasNonAssignmentWord = true;
    }
    wordStarted = false;
  };

  const beginContent = (start: number) => {
    if (!wordStarted) {
      wordStart = start;
    }
    wordStarted = true;
  };

  while (index < source.length) {
    const char = source[index]!;
    if (char === " " || char === "\t") {
      finishWord(index);
      index += 1;
      continue;
    }
    if (char === "\n" || char === "\r") {
      return true;
    }
    if (char === "#" && !wordStarted) {
      index += 1;
      while (index < source.length) {
        const commentChar = source[index]!;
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
      const previous = source[index - 1];
      const next = source[index + 1];
      const previousRedirect =
        (previous === ">" || previous === "<") && !isEscaped(source, index - 1);
      if (previousRedirect || next === ">") {
        beginContent(index);
        index += 1;
        continue;
      }
      return true;
    }
    if (char === "|") {
      if (source[index - 1] === ">" && !isEscaped(source, index - 1)) {
        beginContent(index);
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
      if (source[index + 1] === undefined) {
        return true;
      }
      beginContent(index);
      index += 2;
      continue;
    }
    if (char === "'") {
      beginContent(index);
      const end = skipSingleQuoted(source, index);
      if (end === null) {
        return true;
      }
      index = end;
      continue;
    }
    if (char === '"') {
      beginContent(index);
      const end = skipDoubleQuoted(source, index);
      if (end === null) {
        return true;
      }
      index = end;
      continue;
    }
    if (char === "`") {
      beginContent(index);
      const end = skipBacktick(source, index);
      if (end === null) {
        return true;
      }
      index = end;
      continue;
    }
    if (char === "$") {
      const next = source[index + 1];
      if (next === "$") {
        beginContent(index);
        index += 2;
        continue;
      }
      if (next === "'") {
        beginContent(index);
        const end = skipAnsiCQuoted(source, index);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      if (next === '"') {
        beginContent(index);
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      if (next === "(") {
        beginContent(index);
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      if (next === "[") {
        return true;
      }
      if (next === "{") {
        beginContent(index);
        const end = skipParameterExpansion(source, index);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      beginContent(index);
      index += 1;
      continue;
    }
    if (char === "<" || char === ">") {
      if (source[index + 1] === "(") {
        beginContent(index);
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return true;
        }
        index = end;
        continue;
      }
      beginContent(index);
      index += 1;
      continue;
    }
    if (!wordStarted && !segmentHasNonAssignmentWord && char === "[" && source[index + 1] === "[") {
      const end = skipTestCommand(source, index);
      if (end === null) {
        return true;
      }
      segmentHasNonAssignmentWord = true;
      index = end;
      continue;
    }
    if (!wordStarted && !segmentHasNonAssignmentWord && char === "(" && source[index + 1] === "(") {
      const end = skipArithmeticCommand(source, index);
      if (end === null) {
        return true;
      }
      segmentHasNonAssignmentWord = true;
      index = end;
      continue;
    }
    beginContent(index);
    index += 1;
  }
  return false;
}
