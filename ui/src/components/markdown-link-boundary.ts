const START_BOUNDARY_CHARACTER = "[\\s(\\[{<\"'`]";
const startBoundaryCharacter = new RegExp(`^${START_BOUNDARY_CHARACTER}$`, "u");
export const MARKDOWN_LINK_START_BOUNDARY_SOURCE = `(?:^|(?<=${START_BOUNDARY_CHARACTER}))`;

export function githubLinkLengthBeforeCjk(address: string) {
  return /^\/\/(?:www\.)?github\.com(?::\d+)?\/[\w-]+(?:\/[\w.-]+(?:\/(?:(?:issues|pull)\/\d+|commit\/[\da-f]+)\/?)?)?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\uFF01-\uFF60])/iu.exec(
    address,
  )?.[0].length;
}

function skipDestinationSpace(source: string, end: number): number {
  let start = end;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) {
    start--;
  }
  return start;
}

export function mayStartMarkdownDestination(source: string, index: number) {
  let start = skipDestinationSpace(source, index);
  if (source[start - 1] === "\n" || source[start - 1] === "\r") {
    start = skipDestinationSpace(source, start - (source.endsWith("\r\n", start) ? 2 : 1));
  }
  const prefix = source.slice(Math.max(0, start - 2), start);
  return (prefix === "](" || prefix === "]:") && source.lastIndexOf("[", start - 3) >= 0;
}

export function hasMarkdownLinkBoundaries(value: string, start: number, end: number): boolean {
  const before = value[start - 1];
  const after = value[end];
  return (
    (before === undefined || startBoundaryCharacter.test(before)) &&
    (after === undefined || /\s/.test(after) || ".,;:!?)]}>\"'".includes(after))
  );
}
