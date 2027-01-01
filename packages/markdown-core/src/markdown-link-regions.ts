import { parse, postprocess, preprocess } from "micromark";

export function findMarkdownLinkRegions(source: string) {
  const spans: Array<[number, number]> = [];
  const destinations = new Map<number, number>();
  const events = postprocess(
    parse()
      .document()
      .write(preprocess()(source, undefined, true)),
  );
  for (const [phase, token] of events) {
    if (phase !== "enter") {
      continue;
    }
    switch (token.type) {
      case "link":
      case "image":
      case "definition":
      case "autolink":
        spans.push([token.start.offset, token.end.offset]);
        break;
      case "resourceDestinationString":
      case "definitionDestinationString":
        destinations.set(token.start.offset, token.end.offset);
        break;
    }
  }
  return { spans, destinations };
}
