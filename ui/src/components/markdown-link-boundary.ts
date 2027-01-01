const START_BOUNDARY_CHARACTER = "[\\s(\\[{<\"'`]";
const startBoundaryCharacter = new RegExp(`^${START_BOUNDARY_CHARACTER}$`, "u");
export const MARKDOWN_LINK_START_BOUNDARY_SOURCE = `(?:^|(?<=${START_BOUNDARY_CHARACTER}))`;

const githubBeforeCjk =
  /\/\/(?:www\.)?github\.com(?::\d+)?\/[\w-]+(?:\/[\w.-]+(?:\/(?:(?:issues|pull)\/\d+|commit\/[\da-f]+)\/?)?)?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\uFF01-\uFF60])/iuy;

export function githubLinkLengthBeforeCjk(address: string, start = 0) {
  githubBeforeCjk.lastIndex = start;
  return githubBeforeCjk.exec(address)?.[0].length;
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
