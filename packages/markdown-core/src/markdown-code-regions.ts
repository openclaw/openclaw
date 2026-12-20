import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";

type MarkdownCodeRegion = {
  start: number;
  end: number;
  block: boolean;
  fence?: { openEnd: number; closeStart?: number };
};

export function findMarkdownCodeRegions(
  text: string,
  options?: { includeFenceBounds?: boolean; literalBacktickOffsets?: ReadonlySet<number> },
): MarkdownCodeRegion[] {
  if (!/[`~\t]| {4}/u.test(text)) {
    return [];
  }
  const parser = parse({
    extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()],
  });
  const literalBackticks = options?.literalBacktickOffsets;
  if (literalBackticks?.size) {
    const backtick = "`".charCodeAt(0);
    const constructs = parser.constructs.text[backtick];
    if (Array.isArray(constructs)) {
      for (const [index, construct] of constructs.entries()) {
        if (construct.name === "codeText") {
          constructs[index] = {
            ...construct,
            previous(code) {
              return (
                !literalBackticks.has(this.now().offset) &&
                (construct.previous?.call(this, code) ?? true)
              );
            },
          };
        }
      }
    }
  }
  const events = postprocess(parser.document().write(preprocess()(text, undefined, true)));
  const regions: MarkdownCodeRegion[] = [];
  let imageDepth = 0;
  for (const [phase, token] of events) {
    if (token.type === "image") {
      imageDepth += phase === "enter" ? 1 : -1;
    }
    if (options?.includeFenceBounds && phase === "enter" && token.type === "codeFencedFence") {
      const region = regions.at(-1);
      if (!region?.block) {
        continue;
      }
      if (region.fence) {
        region.fence.closeStart = token.start.offset;
      } else {
        region.fence = { openEnd: token.end.offset };
      }
    }
    if (
      phase === "enter" &&
      imageDepth === 0 &&
      (token.type === "codeText" || token.type === "codeFenced" || token.type === "codeIndented")
    ) {
      regions.push({
        start: token.start.offset,
        end: token.end.offset,
        block: token.type !== "codeText",
      });
    }
  }
  return regions;
}

export function findMarkdownCodeSpans(text: string): Array<[number, number]> {
  return findMarkdownCodeRegions(text).map(({ start, end }) => [start, end]);
}
