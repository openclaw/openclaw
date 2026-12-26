import type { CommandOperatorKind } from "./types.js";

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
  const frames: Array<{ quote: "'" | '"' | null; parenDepth: number }> = [
    { quote: null, parenDepth: 0 },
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
          frames.push({ quote: null, parenDepth: 0 });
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
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      frame.quote = char;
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
        frames.push({ quote: null, parenDepth: 0 });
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
    }
    if (char === "(") {
      frame.parenDepth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      if (frame.parenDepth > 0) {
        frame.parenDepth -= 1;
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

function skipCasePattern(source: string, start: number): number | null {
  let index = start;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  while (index < source.length) {
    const char = source[index]!;
    if (escaped) {
      escaped = false;
      index += 1;
      continue;
    }
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        escaped = true;
        index += 1;
        continue;
      }
      if (char === '"') {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      index += 1;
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
    if (char === "$" && source[index + 1] === "(") {
      const end = skipCommandSubstitution(source, index);
      if (end === null) {
        return null;
      }
      index = end;
      continue;
    }
    if (char === ")") {
      return index + 1;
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
 * Collect top-level shell command separators without trusting the shell parser.
 * Returns null for syntax this scanner cannot model; callers fail closed.
 */
export function scanShellOperatorKinds(source: string): CommandOperatorKind[] | null {
  const operators: CommandOperatorKind[] = [];
  let pending: CommandOperatorKind | null = null;
  let hasCommand = false;
  let wordStarted = false;
  let wordStart = 0;
  let segmentHasNonAssignmentWord = false;
  let caseDepth = 0;
  let caseHeader = false;
  let casePattern = false;
  let caseAfterTerminator = false;
  const assignmentWord = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
  const controlWords = [
    "if",
    "then",
    "elif",
    "else",
    "fi",
    "for",
    "while",
    "until",
    "do",
    "done",
    "case",
    "esac",
    "in",
    "select",
    "function",
  ];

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
    if (!hasCommand) {
      if (pending) {
        operators.push(pending);
        pending = null;
      }
      hasCommand = true;
      segmentHasNonAssignmentWord = false;
    }
    if (!wordStarted) {
      wordStart = start;
    }
    wordStarted = true;
  };

  const addSeparator = (kind: CommandOperatorKind): boolean => {
    if (hasCommand) {
      if (!segmentHasNonAssignmentWord) {
        hasCommand = false;
        wordStarted = false;
        segmentHasNonAssignmentWord = false;
        return true;
      }
      pending = kind;
      hasCommand = false;
      wordStarted = false;
      segmentHasNonAssignmentWord = false;
      return true;
    }
    return kind === "newline-sequence";
  };

  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (caseAfterTerminator && char !== " " && char !== "\t" && char !== "\n" && char !== "\r") {
      caseAfterTerminator = false;
      if (
        !(
          source.startsWith("esac", index) &&
          (index + 4 === source.length || /[\s;|&()]/u.test(source[index + 4]!))
        )
      ) {
        casePattern = true;
        continue;
      }
    }
    if (!wordStarted && caseHeader) {
      if (
        source.startsWith("in", index) &&
        (index + 2 === source.length || /[\s;|&()]/u.test(source[index + 2]!))
      ) {
        caseHeader = false;
        casePattern = true;
        hasCommand = false;
        wordStarted = false;
        segmentHasNonAssignmentWord = false;
        index += 2;
        continue;
      }
    }
    if (casePattern) {
      const end = skipCasePattern(source, index);
      if (end === null) {
        return null;
      }
      casePattern = false;
      hasCommand = false;
      wordStarted = false;
      segmentHasNonAssignmentWord = false;
      index = end;
      continue;
    }
    if (!wordStarted && !segmentHasNonAssignmentWord) {
      const controlWord = controlWords.find(
        (word) =>
          source.startsWith(word, index) &&
          (index + word.length === source.length ||
            /[\s;|&()]/u.test(source[index + word.length]!)),
      );
      if (controlWord) {
        if (controlWord === "case") {
          caseDepth += 1;
          caseHeader = true;
        } else if (controlWord === "esac") {
          caseDepth = Math.max(0, caseDepth - 1);
          caseHeader = false;
          casePattern = false;
          caseAfterTerminator = false;
          hasCommand = true;
          segmentHasNonAssignmentWord = true;
          wordStarted = false;
        }
        index += controlWord.length;
        continue;
      }
    }
    if (char === "$" && source[index + 1] === "$") {
      beginContent(index);
      index += 2;
      continue;
    }
    if (!wordStarted && !segmentHasNonAssignmentWord && char === "[" && source[index + 1] === "[") {
      const end = skipTestCommand(source, index);
      if (end === null) {
        return null;
      }
      beginContent(index);
      index = end;
      continue;
    }
    if (!wordStarted && !segmentHasNonAssignmentWord && char === "(" && source[index + 1] === "(") {
      const end = skipArithmeticCommand(source, index);
      if (end === null) {
        return null;
      }
      beginContent(index);
      index = end;
      continue;
    }
    if (char === " " || char === "\t") {
      finishWord(index);
      index += 1;
      continue;
    }
    if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") {
        index += 1;
      }
      finishWord(index);
      if (!addSeparator("newline-sequence")) {
        return null;
      }
      index += 1;
      continue;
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
    if (char === "\\") {
      const continuation = lineContinuationLength(source, index);
      if (continuation > 0) {
        index += continuation;
        continue;
      }
      if (source[index + 1] === undefined) {
        return null;
      }
      beginContent(index);
      index += 2;
      continue;
    }
    if (char === "'") {
      const end = skipSingleQuoted(source, index);
      if (end === null) {
        return null;
      }
      beginContent(index);
      index = end;
      continue;
    }
    if (char === '"') {
      const end = skipDoubleQuoted(source, index);
      if (end === null) {
        return null;
      }
      beginContent(index);
      index = end;
      continue;
    }
    if (char === "`") {
      const end = skipBacktick(source, index);
      if (end === null) {
        return null;
      }
      beginContent(index);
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
        beginContent(index);
        index = end;
        continue;
      }
      if (next === '"') {
        const end = skipDoubleQuoted(source, index + 1);
        if (end === null) {
          return null;
        }
        beginContent(index);
        index = end;
        continue;
      }
      if (next === "(") {
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return null;
        }
        beginContent(index);
        index = end;
        continue;
      }
      if (next === "[") {
        return null;
      }
      if (next === "{") {
        const end = skipParameterExpansion(source, index);
        if (end === null) {
          return null;
        }
        beginContent(index);
        index = end;
        continue;
      }
      beginContent(index);
      index += 1;
      continue;
    }
    if (char === "<" || char === ">") {
      if (source[index + 1] === "(") {
        const end = skipCommandSubstitution(source, index);
        if (end === null) {
          return null;
        }
        beginContent(index);
        index = end;
        continue;
      }
      beginContent(index);
      index += 1;
      continue;
    }
    if (char === "&") {
      finishWord(index);
      const previous = source[index - 1];
      const next = source[index + 1];
      const previousRedirect =
        (previous === ">" || previous === "<") && !isEscaped(source, index - 1);
      if (previousRedirect || next === ">") {
        beginContent(index);
        index += 1;
        continue;
      }
      if (next === "&") {
        if (!addSeparator("and")) {
          return null;
        }
        index += 2;
      } else {
        if (!addSeparator("background")) {
          return null;
        }
        index += 1;
      }
      continue;
    }
    if (char === "|") {
      finishWord(index);
      if (source[index - 1] === ">" && !isEscaped(source, index - 1)) {
        beginContent(index);
        index += 1;
        continue;
      }
      const next = source[index + 1];
      if (next === "&") {
        if (!addSeparator("stderr-pipe")) {
          return null;
        }
        index += 2;
      } else if (next === "|") {
        if (!addSeparator("or")) {
          return null;
        }
        index += 2;
      } else {
        if (!addSeparator("pipe")) {
          return null;
        }
        index += 1;
      }
      continue;
    }
    if (char === ";") {
      finishWord(index);
      if (source[index + 1] === ";" || source[index + 1] === "&") {
        hasCommand = false;
        wordStarted = false;
        segmentHasNonAssignmentWord = false;
        pending = caseDepth > 0 ? "sequence" : null;
        index += 2;
        if (char === ";" && source[index] === "&") {
          index += 1;
        }
        caseAfterTerminator = caseDepth > 0;
        continue;
      }
      if (!addSeparator("sequence")) {
        return null;
      }
      index += 1;
      continue;
    }
    beginContent(index);
    index += 1;
  }
  return operators;
}
