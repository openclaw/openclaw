import { REBuilder } from "linkify-it";

const START_BOUNDARY_CHARACTER = "[\\s(\\[{<\"'`]";
const startBoundaryCharacter = new RegExp(`^${START_BOUNDARY_CHARACTER}$`, "u");
export const MARKDOWN_LINK_START_BOUNDARY_SOURCE = `(?:^|(?<=${START_BOUNDARY_CHARACTER}))`;

const githubBeforeCjk =
  /\/\/(?:www\.)?github\.com(?::\d+)?\/[\w-]+(?:\/[\w.-]+(?:\/(?:(?:issues|pull)\/\d+|commit\/[\da-f]+)\/?)?)?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\uFF01-\uFF60])/iuy;

let httpGrammar: REBuilder | undefined;

function markdownHttpGrammar() {
  return (httpGrammar ??= new REBuilder({ schema_names: ["http:", "https:"] }));
}

export function markdownHttpLength(text: string, pos: number, quote = text.indexOf('"', pos)) {
  const pattern = markdownHttpGrammar().get_http_validator();
  pattern.lastIndex = pos;
  const match = pattern.exec(quote < 0 ? text : text.slice(0, quote))?.[0] ?? "";
  githubBeforeCjk.lastIndex = 0;
  return githubBeforeCjk.exec(match)?.[0].length ?? match.length;
}

export function* markdownHttpRanges(text: string) {
  const schema = new RegExp(markdownHttpGrammar().get_schema_search());
  let quote = 0;
  for (let match = schema.exec(text); match; match = schema.exec(text)) {
    if (quote >= 0 && quote < schema.lastIndex) {
      quote = text.indexOf('"', schema.lastIndex);
    }
    const length = markdownHttpLength(text, schema.lastIndex, quote);
    if (length > 0) {
      const start = match.index + match[1]!.length;
      const end = schema.lastIndex + length;
      yield { start, end };
      schema.lastIndex = end - 1;
    }
  }
}

const possibleReferenceDefinition = /\]:(?![ \t]*[^\s<\]]+[ \t]+[^\s"'(])/u;

export function mayHaveMarkdownWebLinks(source: string) {
  return (
    (source.includes("[") && (source.includes("](") || possibleReferenceDefinition.test(source))) ||
    /<https?:\/\//iu.test(source)
  );
}

export function hasMarkdownLinkBoundaries(value: string, start: number, end: number): boolean {
  const before = value[start - 1];
  const after = value[end];
  return (
    (before === undefined || startBoundaryCharacter.test(before)) &&
    (after === undefined || /\s/.test(after) || ".,;:!?)]}>\"'".includes(after))
  );
}
