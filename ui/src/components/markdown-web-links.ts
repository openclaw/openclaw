import { findMarkdownLinkSourceSpans } from "../../../packages/markdown-core/src/link-spans.js";
import { matchMarkdownLinks, parseMarkdownLinkDestination } from "./markdown.ts";

const possibleReferenceDefinition = /\]:(?![ \t]*[^\s<\]]+[ \t]+[^\s"'(])/u;

function skipDestinationSpace(source: string, end: number): number {
  let start = end;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) {
    start--;
  }
  return start;
}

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
      let start = skipDestinationSpace(source, index);
      if (source[start - 1] === "\n" || source[start - 1] === "\r") {
        start = skipDestinationSpace(source, start - (source.endsWith("\r\n", start) ? 2 : 1));
      }
      const angled = source[index - 1] === "<";
      const prefix = source.slice(Math.max(0, start - 2), start);
      if (
        (angled || prefix === "](" || prefix === "]:") &&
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
