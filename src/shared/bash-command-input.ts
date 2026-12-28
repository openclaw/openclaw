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

function isMarkdownImage(body: string): boolean {
  if (!body.startsWith("![")) {
    return false;
  }
  let depth = 0;
  for (let index = 1; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\") {
      index += 1;
    } else if (char === "`") {
      index = skipCodeSpan(body, index) - 1;
    } else if (char === "\r" || char === "\n") {
      return false;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        const next = body[index + 1];
        return next === "(" || next === "[";
      }
    }
  }
  return false;
}

export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  return (
    body.startsWith("!") &&
    !/^![!?]+(?:\s|$)/.test(body) &&
    (/^!\[\[?[ \t](?:[^\r\n]*[ \t])?\]\]?(?=[ \t;&|\r\n]|$)/.test(body) || !isMarkdownImage(body))
  );
}
