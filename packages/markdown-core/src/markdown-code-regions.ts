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
  options?: {
    includeFenceBounds?: boolean;
    includeImageDescriptionCode?: boolean;
    includeLinkResourceRegions?: boolean;
    ignoreInlineCode?: (start: number, end: number) => boolean;
  },
): MarkdownCodeRegion[] {
  if (
    !/[`\t]|~~~| {4}/u.test(text) &&
    !(options?.includeLinkResourceRegions === true && /[[<]/u.test(text))
  ) {
    return [];
  }
  const parser = parse({
    extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()],
  });
  const ignoreInlineCode = options?.ignoreInlineCode;
  if (ignoreInlineCode) {
    const backtick = "`".charCodeAt(0);
    const constructs = parser.constructs.text[backtick];
    if (Array.isArray(constructs)) {
      for (const [index, construct] of constructs.entries()) {
        if (construct.name === "codeText") {
          constructs[index] = {
            ...construct,
            tokenize(effects, ok, nok) {
              const start = this.now().offset;
              return construct.tokenize.call(
                this,
                effects,
                (code) => (ignoreInlineCode(start, this.now().offset) ? nok(code) : ok(code)),
                nok,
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
      (((imageDepth === 0 || options?.includeImageDescriptionCode === true) &&
        (token.type === "codeText" ||
          token.type === "codeFenced" ||
          token.type === "codeIndented")) ||
        (options?.includeLinkResourceRegions === true &&
          (token.type === "resource" ||
            token.type === "reference" ||
            token.type === "definition" ||
            token.type === "autolink")))
    ) {
      regions.push({
        start: token.start.offset,
        end: token.end.offset,
        block: token.type === "codeFenced" || token.type === "codeIndented",
      });
    }
  }
  return regions;
}

export function findMarkdownCodeSpans(text: string): Array<[number, number]> {
  return findMarkdownCodeRegions(text).map(({ start, end }) => [start, end]);
}
