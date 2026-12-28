import MarkdownIt, { type Token } from "markdown-it";

const snippetParser = new MarkdownIt({ html: false, linkify: false });
snippetParser.normalizeLink = (url) => url;
snippetParser.normalizeLinkText = (url) => url;

export function parseSnippet(text: string): Token[] {
  return snippetParser.parseInline(text, {})[0]?.children ?? [];
}

export function snippetAddress(token: Token): string {
  return token.info === "auto"
    ? ""
    : String(token.attrGet(token.type === "image" ? "src" : "href") ?? "");
}

function hasCutOpeningLink(tokens: readonly Token[]) {
  for (const token of tokens) {
    if (token.type === "code_inline") {
      continue;
    }
    if (token.type === "text") {
      if (token.content.includes("[")) {
        return false;
      }
      const close = token.content.indexOf("](");
      if (close >= 0) {
        return !token.content.slice(0, close).includes("]");
      }
    }
  }
  return false;
}

function closeCutEnding(text: string) {
  if (!text.endsWith("…")) {
    return text;
  }
  const closings = [")", ">)", "))", '")', "')"].map((closing) => text + closing);
  closings.push(`${text.slice(0, -1).trimEnd()})`);
  return (
    closings.find((closed) => {
      const last = parseSnippet(closed).at(-1);
      return last?.type === "link_close" || last?.type === "image";
    }) ?? text
  );
}

export function closeCutLinks(text: string) {
  const tokens = text.startsWith("…") ? parseSnippet(text) : [];
  const opened =
    tokens[0]?.type === "text" && hasCutOpeningLink(tokens) ? text.replace(/^… ?/u, "$&[") : text;
  return closeCutEnding(opened);
}

function visibleParts(tokens: readonly Token[]): string[] {
  return tokens.flatMap((token) => {
    if (token.type === "image") {
      return [...visibleParts(token.children ?? []), snippetAddress(token)];
    }
    return token.type === "link_open" ? snippetAddress(token) : token.content;
  });
}

export function visibleSnippetText(snippet: string) {
  return visibleParts(parseSnippet(closeCutLinks(snippet))).join(" ");
}
