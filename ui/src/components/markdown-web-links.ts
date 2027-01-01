import { findMarkdownLinkRegions } from "../../../packages/markdown-core/src/link-spans.js";
import { mayHaveMarkdownWebLinks } from "./markdown-link-boundary.ts";
import { matchMarkdownLinks } from "./markdown.ts";

export function matchMarkdownWebLinks(source: string) {
  const { spans, destinations } = mayHaveMarkdownWebLinks(source)
    ? findMarkdownLinkRegions(source)
    : { spans: [], destinations: new Map<number, number>() };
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
