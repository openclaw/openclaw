import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";

type MarkdownCodeRegion = {
  start: number;
  end: number;
  block: boolean;
  fence?: { openEnd: number; closeStart?: number };
};

export function isInsideMarkdownCodeRegion(
  pos: number,
  regions: { start: number; end: number }[],
): boolean {
  return regions.some((region) => pos >= region.start && pos < region.end);
}

export function findMarkdownCodeRegions(
  text: string,
  options?: {
    includeFenceBounds?: boolean;
    ignoreInlineCode?: (start: number, end: number) => boolean;
  },
): MarkdownCodeRegion[] {
  if (!/[`\t]|~~~| {4}/u.test(text)) {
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

export function stripLinesOutsideCode(
  text: string,
  shouldStrip: (line: string) => boolean,
  replace?: (line: string, offset: number, regions: MarkdownCodeRegion[]) => string,
  onStrip?: (offset: number, removed: number) => void,
): string {
  let regions: MarkdownCodeRegion[] | undefined;
  return text.replace(/[^\n]*(?:\n|$)/g, (raw: string, offset: number) => {
    const line = raw.endsWith("\n") ? raw.slice(0, -1).replace(/\r$/, "") : raw;
    if (
      !shouldStrip(line) ||
      isInsideMarkdownCodeRegion(offset, (regions ??= findMarkdownCodeRegions(text)))
    ) {
      return raw;
    }
    const replacement = replace?.(line, offset, regions) ?? "";
    onStrip?.(offset, raw.length - replacement.length);
    return replacement;
  });
}

export function projectLinesOutsideCode(
  text: string,
  shouldStrip: (line: string) => boolean,
  retainStart: number,
  replace?: (line: string, offset: number, regions: MarkdownCodeRegion[]) => string,
) {
  let retainedOutputStart = retainStart;
  const projected = stripLinesOutsideCode(text, shouldStrip, replace, (offset, removed) => {
    if (offset < retainStart) {
      retainedOutputStart -= removed;
    }
  });
  return { text: projected, retainStart, retainedOutputStart };
}

export function findMarkdownCodeSpans(text: string): Array<[number, number]> {
  return findMarkdownCodeRegions(text).map(({ start, end }) => [start, end]);
}
