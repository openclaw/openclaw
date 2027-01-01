import { markdownWebLinkRegions } from "./markdown-link-boundary.ts";
import { matchMarkdownLinks } from "./markdown.ts";

export function matchMarkdownWebLinks(source: string) {
  const { spans, destinations } = markdownWebLinkRegions(source);
  const matches = matchMarkdownLinks(source)
    .filter((match) => match.schema === "https:" || match.schema === "http:")
    .map(({ index, lastIndex, raw }) => ({
      index,
      lastIndex,
      raw,
      sourceEnd: destinations.get(index) ?? lastIndex,
    }));
  return { matches, spans };
}
