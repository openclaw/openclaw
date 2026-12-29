function closingQuote(body: string, open: number): number {
  for (let index = open + 1; index < body.length; index += 1) {
    if (body[index] === "\\" && body[open] !== "'") {
      index += 1;
    } else if (body[index] === body[open]) {
      return index;
    }
  }
  return -1;
}

function closingParen(body: string, open: number): number {
  let depth = 0;
  for (let index = open; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\") {
      index += 1;
    } else if (char === "'" || char === '"' || char === "`") {
      index = closingQuote(body, index);
      if (index < 0) {
        return -1;
      }
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")" && --depth === 0) {
      return index;
    }
  }
  return -1;
}

export function isShellBracketTest(body: string): boolean {
  const opener = /^\[\[?(?=[\s<>]|$)/.exec(body)?.[0];
  if (!opener) {
    return false;
  }
  const words: string[] = [];
  let word: string | undefined;
  let quoted = false;
  let redirectTarget = false;
  const finishWord = () => {
    if (word !== undefined && !redirectTarget) {
      words.push(word);
    }
    if (word !== undefined) {
      redirectTarget = false;
    }
    word = undefined;
    quoted = false;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body.charAt(index);
    const lineBreak = body.startsWith("\r\n", index + 1) ? 2 : body[index + 1] === "\n" ? 1 : 0;
    if (char === "\\" && lineBreak) {
      index += lineBreak;
    } else if (/[\r\n;&|]/.test(char) || (char === "#" && word === undefined)) {
      break;
    } else if (char === " " || char === "\t") {
      finishWord();
    } else if (char === "<" || char === ">") {
      if (word !== undefined && !quoted && /^\d+$/.test(word)) {
        word = undefined;
      }
      finishWord();
      while (/[<>&|]/.test(body[index + 1] ?? "")) {
        index += 1;
      }
      redirectTarget = true;
    } else if (char === "(" || char === ")") {
      if (opener === "[") {
        return false;
      }
      finishWord();
    } else if (char === "\\") {
      word = (word ?? "") + (body[index + 1] ?? "");
      quoted = true;
      index += 1;
    } else if (char === "'" || char === '"') {
      const end = closingQuote(body, index);
      if (end < 0) {
        return false;
      }
      const inner = body.slice(index + 1, end);
      word = (word ?? "") + (char === "'" ? inner : inner.replace(/\\([\\"$`])/g, "$1"));
      quoted = true;
      index = end;
    } else if (char === "`" || (char === "$" && body[index + 1] === "(")) {
      const end = char === "`" ? closingQuote(body, index) : closingParen(body, index + 1);
      if (end < 0) {
        return false;
      }
      word = (word ?? "") + body.slice(index, end + 1);
      index = end;
    } else {
      word = (word ?? "") + char;
    }
  }
  finishWord();
  const operands = words.slice(1, -1);
  return (
    words.length > 1 &&
    words.at(-1) === (opener === "[" ? "]" : "]]") &&
    (operands.length <= 1 || operands.some((operand) => /^(?:-\w+|!|!?==?|=~)$/.test(operand)))
  );
}
