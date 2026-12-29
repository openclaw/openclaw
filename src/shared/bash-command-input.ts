function skipCodeSpan(body: string, start: number): number {
  let open = start;
  while (body[open] === "`") {
    open += 1;
  }
  for (let index = open; index < body.length && body[index] !== "\r" && body[index] !== "\n";) {
    if (body[index] !== "`") {
      index += 1;
      continue;
    }
    let end = index;
    while (body[end] === "`") {
      end += 1;
    }
    if (end - index === open - start) {
      return end;
    }
    index = end;
  }
  return open;
}

function markdownImageTail(body: string): string | undefined {
  if (!body.startsWith("![")) {
    return undefined;
  }
  let depth = 0;
  for (let index = 1; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\" && body[index + 1] !== "\r" && body[index + 1] !== "\n") {
      index += 1;
    } else if (char === "`") {
      index = skipCodeSpan(body, index) - 1;
    } else if (char === "\r" || char === "\n") {
      return undefined;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        const tail = body.slice(index + 1);
        return /^[([]/.test(tail) ? tail : undefined;
      }
    }
  }
  return undefined;
}

function closesBracketTest(body: string): boolean {
  const opener = /^\[\[?(?=[\s<>]|$)/.exec(body)?.[0];
  if (!opener) {
    return false;
  }
  const closer = opener === "[" ? "]" : "]]";
  let word = "";
  for (let index = opener.length; index <= body.length; index += 1) {
    const char = body[index];
    if (char === "\\" && (body[index + 1] === "\n" || body.startsWith("\r\n", index + 1))) {
      index += body[index + 1] === "\n" ? 1 : 2;
      continue;
    }
    if (char === undefined || /[\s<>()|&;]/.test(char)) {
      if (word === closer) {
        return char !== "(";
      }
      word = "";
      if (char === undefined || /[\r\n|&;]/.test(char) || (opener === "[" && /[()]/.test(char))) {
        return false;
      }
      continue;
    }
    if (char === "\\") {
      word += body.slice(index, index + 2);
      index += 1;
    } else if (char === "'" || char === '"' || char === "`") {
      let end = index + 1;
      while (end < body.length && body[end] !== char) {
        end += char !== "'" && body[end] === "\\" ? 2 : 1;
      }
      if (end >= body.length) {
        return false;
      }
      word += body.slice(index, end + 1);
      index = end;
    } else if (char === "$" && body[index + 1] === "(") {
      let depth = 0;
      let end = index + 1;
      for (; end < body.length; end += 1) {
        depth += body[end] === "(" ? 1 : body[end] === ")" ? -1 : 0;
        if (depth === 0) {
          break;
        }
      }
      if (end >= body.length) {
        return false;
      }
      word += body.slice(index, end + 1);
      index = end;
    } else {
      word += char;
    }
  }
  return false;
}

export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  if (!body.startsWith("!") || /^![!?]+(?:\s|$)/.test(body)) {
    return false;
  }
  return closesBracketTest(body.slice(1)) || markdownImageTail(body) === undefined;
}
