function closingQuote(body: string, open: number): number {
  const quote = body[open];
  for (let index = open + 1; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\" && quote !== "'") {
      index += 1;
    } else if (char === quote) {
      return index;
    } else if (
      quote === '"' &&
      (char === "`" || (char === "$" && /[({]/.test(body[index + 1] ?? "")))
    ) {
      index = char === "`" ? closingQuote(body, index) : closingGroup(body, index + 1);
      if (index < 0) {
        return -1;
      }
    }
  }
  return -1;
}

function closingGroup(body: string, open: number): number {
  const close = body[open] === "{" ? "}" : ")";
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
    } else if (char === body[open]) {
      depth += 1;
    } else if (char === close && --depth === 0) {
      return index;
    }
  }
  return -1;
}

const UNARY_OPERATOR = /^-[abcdefghknoprstuvwxzGLNORS]$/;
const BINARY_OPERATOR = /^(?:-(?:eq|ne|lt|le|gt|ge|nt|ot|ef|a|o)|!?==?|<|>)$/;
const JOIN_OPERATOR = /^(?:-a|-o|&&|\|\|)$/;

function isTestExpression(operands: readonly string[]): boolean {
  if (operands.length === 3 && BINARY_OPERATOR.test(operands[1] ?? "")) {
    return true;
  }
  if (operands[0] === "!") {
    return operands.length > 1 && isTestExpression(operands.slice(1));
  }
  if (operands[1] === "=~") {
    return operands.length > 2;
  }
  switch (operands.length) {
    case 1:
      return true;
    case 2:
      return UNARY_OPERATOR.test(operands[0] ?? "");
    default: {
      const join = operands.findIndex((operand, index) => index > 0 && JOIN_OPERATOR.test(operand));
      return (
        join > 0 &&
        isTestExpression(operands.slice(0, join)) &&
        isTestExpression(operands.slice(join + 1))
      );
    }
  }
}

export function isShellBracketTest(body: string): boolean {
  const opener = /^\[\[?(?=[ \t<>]|$)/.exec(body)?.[0];
  if (!opener) {
    return false;
  }
  const words: string[] = [];
  let word: string | undefined;
  let quoted = false;
  let expanded = false;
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
    } else if (
      opener === "[[" &&
      word === undefined &&
      /^(?:&&|\|\|)/.test(body.slice(index)) &&
      !words.slice(1).includes("]]")
    ) {
      words.push(body.slice(index, index + 2));
      index += 1;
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
      expanded ||= char === '"' && /[$`]/.test(inner);
      word = (word ?? "") + (char === "'" ? inner : inner.replace(/\\([\\"$`])/g, "$1"));
      quoted = true;
      index = end;
    } else if (char === "`" || (char === "$" && body[index + 1] === "(")) {
      const end = char === "`" ? closingQuote(body, index) : closingGroup(body, index + 1);
      if (end < 0) {
        return false;
      }
      word = (word ?? "") + body.slice(index, end + 1);
      expanded = true;
      index = end;
    } else {
      expanded ||= char === "$";
      word = (word ?? "") + char;
    }
  }
  finishWord();
  const operands = words.slice(1, -1);
  return (
    words.length > 1 &&
    words[0] === opener &&
    words.at(-1) === (opener === "[" ? "]" : "]]") &&
    (operands.length === 0 || expanded || isTestExpression(operands))
  );
}
