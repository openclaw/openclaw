import { findMarkdownLinkSourceSpans } from "../../../packages/markdown-core/src/link-spans.js";
import { mayStartMarkdownDestination } from "./markdown-link-boundary.ts";
import { matchMarkdownLinks, parseMarkdownLinkDestination } from "./markdown.ts";

const possibleReferenceDefinition = /\]:(?![ \t]*[^\s<\]]+[ \t]+[^\s"'(])/u;

export function matchMarkdownWebLinks(source: string) {
  const spans =
    (source.includes("[") && (source.includes("](") || possibleReferenceDefinition.test(source))) ||
    /<https?:\/\//iu.test(source)
      ? findMarkdownLinkSourceSpans(source)
      : [];
  const matches = matchMarkdownLinks(source)
    .filter((match) => match.schema === "https:" || match.schema === "http:")
    .map(({ index, lastIndex, raw }) => {
      let sourceEnd = lastIndex;
      const angled = source[index - 1] === "<";
      if (
        (angled || mayStartMarkdownDestination(source, index)) &&
        spans.some(([from, to]) => from < index && lastIndex <= to)
      ) {
        const destination = parseMarkdownLinkDestination(
          source,
          angled ? index - 1 : index,
          source.length,
        );
        if (destination.ok) {
          sourceEnd = angled ? destination.pos - 1 : destination.pos;
        }
      }
      return { index, lastIndex, raw, sourceEnd };
    });
  return { matches, spans };
}
