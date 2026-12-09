import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";

type MarkdownCodeRegion = {
  start: number;
  end: number;
  block: boolean;
  fence?: { openEnd: number; closeStart?: number };
};

/** Read exact original UTF-16 code ranges without building a Markdown tree. */
export function findMarkdownCodeRegions(
  text: string,
  options?: { includeIndentedCode?: boolean; includeFenceBounds?: boolean },
): MarkdownCodeRegion[] {
  if (!/[`~\t]| {4}/u.test(text)) {
    return [];
  }
  const events = postprocess(
    parse({ extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()] })
      .document()
      .write(preprocess()(text, undefined, true)),
  );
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
    // Resolved image labels become alt text, so their inline code is not protected.
    if (
      phase === "enter" &&
      imageDepth === 0 &&
      (token.type === "codeText" ||
        token.type === "codeFenced" ||
        (token.type === "codeIndented" && options?.includeIndentedCode !== false))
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
