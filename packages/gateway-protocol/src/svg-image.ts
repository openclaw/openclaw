const SVG_PROLOGUE_WHITESPACE_RE = /\s*/y;

function skipSvgPrologueWhitespace(text: string, index: number): number {
  SVG_PROLOGUE_WHITESPACE_RE.lastIndex = index;
  SVG_PROLOGUE_WHITESPACE_RE.exec(text);
  return SVG_PROLOGUE_WHITESPACE_RE.lastIndex;
}

function startsWithToken(text: string, index: number, token: string): boolean {
  return text.slice(index, index + token.length).toLowerCase() === token;
}

export function startsWithSvgRootElement(text: string): boolean {
  let index = skipSvgPrologueWhitespace(text, 0);
  if (startsWithToken(text, index, "<?xml")) {
    const declarationEnd = text.indexOf(">", index);
    if (declarationEnd < 0) {
      return false;
    }
    index = skipSvgPrologueWhitespace(text, declarationEnd + 1);
  }
  while (startsWithToken(text, index, "<!--")) {
    const commentEnd = text.indexOf("-->", index + "<!--".length);
    if (commentEnd < 0) {
      return false;
    }
    index = skipSvgPrologueWhitespace(text, commentEnd + "-->".length);
  }
  if (!startsWithToken(text, index, "<svg")) {
    return false;
  }
  const delimiter = text[index + "<svg".length];
  return (
    delimiter === ">" ||
    (delimiter === "/" && text[index + "<svg/".length] === ">") ||
    (delimiter !== undefined && /\s/u.test(delimiter))
  );
}

export function isSelfContainedSvg(text: string): boolean {
  return (
    !text.includes("\0") &&
    !/<!doctype|<!entity/iu.test(text) &&
    !/<\s*(?:script|foreignObject|image|use|iframe)\b/iu.test(text) &&
    !/\b(?:href|xlink:href|src)\s*=/iu.test(text) &&
    startsWithSvgRootElement(text)
  );
}
