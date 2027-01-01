import { findMarkdownLinkRegions } from "../../../packages/markdown-core/src/link-spans.js";
import { mayHaveMarkdownWebLinks } from "./markdown-link-boundary.ts";
import { matchMarkdownHttpLinks } from "./markdown-link-matcher.ts";

export function matchMarkdownWebLinks(source: string) {
  const { spans, destinations } = mayHaveMarkdownWebLinks(source)
    ? findMarkdownLinkRegions(source)
    : { spans: [], destinations: new Map<number, number>() };
  return { matches: matchMarkdownHttpLinks(source, destinations), spans };
}
