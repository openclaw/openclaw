import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { inlineText, markdownTokens, mathText, type ChatSourcePreview } from "./source-previews.ts";

const MAX_EXCERPT_CHARS = 280;
const cards = new WeakMap<readonly ChatSourcePreview[], ChatSourceCard[]>();
export type ChatSourceCard = Pick<ChatSourcePreview, "url" | "title" | "domain"> & {
  excerpt?: string;
  excerptKind?: "search" | "page";
};

function sourceExcerpt(
  prose: string | undefined,
  name: "web_search" | "web_fetch",
): string | undefined {
  if (!prose) {
    return undefined;
  }
  const tokens = markdownTokens(prose);
  for (const [index, token] of tokens.entries()) {
    const paragraph = token.type === "inline" && tokens[index - 1]?.type === "paragraph_open";
    const block = paragraph ? tokens[index - 1] : token;
    if (
      (!paragraph && token.type !== "math_block") ||
      (name === "web_fetch" && block?.level !== 0)
    ) {
      continue;
    }
    const text = paragraph ? inlineText(token.children ?? []) : mathText(token);
    if (text.length >= (name === "web_fetch" ? 60 : 1)) {
      return text.length > MAX_EXCERPT_CHARS
        ? `${truncateUtf16Safe(text, MAX_EXCERPT_CHARS - 1).trimEnd()}…`
        : text;
    }
  }
  return undefined;
}

export function describeChatSources(sources: readonly ChatSourcePreview[]): ChatSourceCard[] {
  const cached = cards.get(sources);
  if (cached) {
    return cached;
  }
  const result = sources.map(({ pageText, searchText, ...source }): ChatSourceCard => {
    const page = sourceExcerpt(pageText, "web_fetch");
    const excerpt = page ?? sourceExcerpt(searchText, "web_search");
    return excerpt ? { ...source, excerpt, excerptKind: page ? "page" : "search" } : source;
  });
  cards.set(sources, result);
  return result;
}
