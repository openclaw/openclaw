import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";

type MarkdownCodeRegion = {
  start: number;
  end: number;
  block: boolean;
  fence?: { openEnd: number; closeStart?: number };
  indented?: { lineStart: number; text: string };
};

export function findMarkdownCodeRegions(
  text: string,
  options?: {
    includeFenceBounds?: boolean;
    includeIndentedText?: boolean;
    definedIdentifiers?: string[];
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
  const blocks = parser.document().write(preprocess()(text, undefined, true));
  if (options?.definedIdentifiers) {
    parser.defined = options.definedIdentifiers;
  }
  const events = postprocess(blocks);
  const regions: MarkdownCodeRegion[] = [];
  let imageDepth = 0;
  let indented: MarkdownCodeRegion["indented"];
  for (const [phase, token, context] of events) {
    if (indented) {
      if (phase === "exit" && token.type === "codeIndented") {
        indented = undefined;
      } else if (
        phase === "enter" &&
        (token.type === "codeFlowValue" || token.type === "lineEnding")
      ) {
        indented.text += context.sliceSerialize(token);
      }
      continue;
    }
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
      const region: MarkdownCodeRegion = {
        start: token.start.offset,
        end: token.end.offset,
        block: token.type !== "codeText",
      };
      if (options?.includeIndentedText && token.type === "codeIndented") {
        indented = { lineStart: token.start.offset - (token.start.column - 1), text: "" };
        region.indented = indented;
      }
      regions.push(region);
    }
  }
  return regions;
}

export function findMarkdownCodeSpans(text: string): Array<[number, number]> {
  return findMarkdownCodeRegions(text).map(({ start, end }) => [start, end]);
}
