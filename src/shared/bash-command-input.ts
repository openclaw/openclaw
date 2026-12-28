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

export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  if (!body.startsWith("!") || /^![!?]+(?:\s|$)/.test(body)) {
    return false;
  }
  const imageTail = markdownImageTail(body);
  if (!/^!\[\[?\s/.test(body)) {
    return imageTail === undefined;
  }
  return !/^(?:\((?:<[^>\r\n]*>|[^\s()]*)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?\s*\)|\[[^[\]\r\n]*\])\s*$/.test(
    imageTail ?? "",
  );
}
