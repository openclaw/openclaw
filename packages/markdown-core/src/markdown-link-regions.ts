import { parse, postprocess, preprocess } from "micromark";

export function findMarkdownLinkDestinations(source: string) {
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
    if (
      type === "resourceDestinationString" ||
      type === "definitionDestinationString" ||
      type === "autolinkProtocol"
    ) {
      destinations.set(start.offset, end.offset);
    }
  }
  return destinations;
}
