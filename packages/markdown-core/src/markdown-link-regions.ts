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
    const { type, start, end } = token;
    if (type === "link" || type === "image" || type === "definition" || type === "autolink") {
      spans.push([start.offset, end.offset]);
    } else if (
      type === "resourceDestinationString" ||
      type === "definitionDestinationString" ||
      type === "autolinkProtocol"
    ) {
      destinations.set(start.offset, end.offset);
    }
  }
  return { spans, destinations };
}
