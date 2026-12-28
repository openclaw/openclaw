function isMarkdownImage(body: string): boolean {
  if (!body.startsWith("![")) {
    return false;
  }
  let depth = 0;
  for (let index = 1; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\\") {
      index += 1;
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
  return body.startsWith("!") && !/^![!?]+(?:\s|$)/.test(body) && !isMarkdownImage(body);
}
