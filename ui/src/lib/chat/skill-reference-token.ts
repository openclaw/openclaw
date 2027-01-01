import { findMarkdownLinkDestinations } from "../../../../packages/markdown-core/src/markdown-link-regions.js";
import {
  githubLinkLengthBeforeCjk,
  mayHaveMarkdownWebLinks,
} from "../../components/markdown-link-boundary.ts";
import { createIdleImport } from "../idle-import.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

let matchLinks:
  | typeof import("../../components/markdown-web-links.ts").matchMarkdownWebLinks
  | undefined;
const markdown = createIdleImport(() => import("../../components/markdown-web-links.ts"));

function balancedPathEnds(value: string) {
  const ends = new Map<number, number>();
  for (const [open, delimiters] of [
    ["(", /[()\s"]/gu],
    ["[", /[[\]\s"]/gu],
    ["{", /[{}\s"]/gu],
  ] as const) {
    const stack: number[] = [];
    for (const { 0: char, index } of value.matchAll(delimiters)) {
      if (char === open) {
        stack.push(index);
      } else if (/[\s"]/u.test(char)) {
        stack.length = 0;
      } else {
        const start = stack.pop();
        if (start !== undefined) {
          ends.set(start, index + 1);
        }
      }
    }
  }
  return ends;
}

function bareAddressEnd(
  value: string,
  bodyStart: number,
  pairedEnd: (index: number) => number | undefined,
) {
  const slashes = bodyStart - 2;
  const github = githubLinkLengthBeforeCjk(value, slashes);
  if (github !== undefined) {
    return slashes + github;
  }
  const authority = /(?:\[[\da-f:.]+\]|(?:[^\p{P}\s<>｜]|[._-])+)(?::\d+)?/iuy;
  authority.lastIndex = bodyStart;
  if (!authority.test(value)) {
    return bodyStart;
  }
  if (!/[/?#]/u.test(value[authority.lastIndex] ?? "")) {
    return authority.lastIndex;
  }
  const delimiters = /[\s"()[\]{}'<>｜]|(?!\p{ASCII})\p{P}/gu;
  delimiters.lastIndex = authority.lastIndex;
  for (let match = delimiters.exec(value); match; match = delimiters.exec(value)) {
    if (match[0] === "'") {
      const quote = /'[^\s"']{1,100}'|'(?=[^\p{P}\s<>｜]|-)/uy;
      quote.lastIndex = match.index;
      if (quote.test(value)) {
        delimiters.lastIndex = quote.lastIndex;
        continue;
      }
    }
    const end = "([{".includes(match[0]) && pairedEnd(match.index);
    if (!end) {
      return match.index;
    }
    delimiters.lastIndex = end;
  }
  return value.length;
}

function hasSeparateSkill(value: string, candidates: readonly { start: number }[]) {
  const bare = /(?<!_)(?<![^\p{Z}\p{P}\p{Cc}<>｜])https?:\/\//giu;
  let pairs: Map<number, number> | undefined;
  const pairedEnd = (index: number) => (pairs ??= balancedPathEnds(value)).get(index);
  const destinations = mayHaveMarkdownWebLinks(value)
    ? findMarkdownLinkDestinations(value)
    : undefined;
  function nextBare() {
    const address = bare.exec(value);
    if (address) {
      bare.lastIndex =
        destinations?.get(address.index) ?? bareAddressEnd(value, bare.lastIndex, pairedEnd);
    }
    return address;
  }
  const webScheme = /https?:\/\//iy;
  const ranges = destinations?.entries();
  let range = ranges?.next().value;
  let address = nextBare();
  return candidates.some(({ start }) => {
    while (range && range[1] <= start) {
      range = ranges?.next().value;
    }
    if (range && range[0] <= start) {
      webScheme.lastIndex = range[0];
      if (webScheme.test(value)) {
        return false;
      }
    }
    while (address && bare.lastIndex <= start) {
      address = nextBare();
    }
    return !address || start < address.index;
  });
}

export function hasSkillOutsideWebAddresses(
  value: string,
  candidates: readonly { start: number }[],
  refresh?: (loaded: boolean) => void,
) {
  if (!candidates.length) {
    return false;
  }
  if (!/https?:\/\//iu.test(value)) {
    return true;
  }
  if (!matchLinks) {
    if (hasSeparateSkill(value, candidates)) {
      return true;
    }
    void markdown.load().then(
      (module) => {
        matchLinks = module.matchMarkdownWebLinks;
        refresh?.(true);
      },
      () => refresh?.(false),
    );
    return undefined;
  }
  const { matches: links } = matchLinks(value);
  let index = 0;
  return candidates.some(({ start }) => {
    while (index < links.length && links[index]!.sourceEnd <= start) {
      index++;
    }
    return index === links.length || start < links[index]!.index;
  });
}
