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

function hasSeparateSkill(value: string, candidates: readonly { start: number }[]) {
  const bare = /https?:\/\/[^ \t\r\n"]*/giu;
  const destinations = mayHaveMarkdownWebLinks(value)
    ? findMarkdownLinkDestinations(value)
    : undefined;
  function nextBare() {
    const address = bare.exec(value);
    if (address) {
      const scheme = address[0].indexOf(":") + 1;
      const github = githubLinkLengthBeforeCjk(address[0].slice(scheme));
      const length = github === undefined ? address[0].length : scheme + github;
      bare.lastIndex = destinations?.get(address.index) ?? address.index + length;
    }
    return address;
  }
  const ranges = destinations?.entries();
  let range = ranges?.next().value;
  let address = nextBare();
  return candidates.some(({ start }) => {
    while (range && range[1] <= start) {
      range = ranges?.next().value;
    }
    if (range && range[0] <= start) {
      return false;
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
