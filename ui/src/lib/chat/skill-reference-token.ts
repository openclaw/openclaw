import {
  githubLinkLengthBeforeCjk,
  markdownWebLinkRegions,
} from "../../components/markdown-link-boundary.ts";
import { createIdleImport } from "../idle-import.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

let matchLinks:
  | typeof import("../../components/markdown-web-links.ts").matchMarkdownWebLinks
  | undefined;
const markdown = createIdleImport(() => import("../../components/markdown-web-links.ts"));

function hasSeparateSkill(value: string, candidates: readonly { start: number }[]) {
  const angled = /<https?:\/\/(?:\\.|[^\\<>\r\n])*/giu;
  const bare = /(?<!<)https?:\/\/[^ \t\r\n"]*/giu;
  let destinations: Map<number, number> | undefined;
  function nextBare() {
    const address = bare.exec(value);
    if (address) {
      const scheme = address[0].indexOf(":") + 1;
      const github = githubLinkLengthBeforeCjk(address[0].slice(scheme));
      if (github !== undefined || value[bare.lastIndex] === '"') {
        destinations ??= markdownWebLinkRegions(value).destinations;
        const length = github === undefined ? address[0].length : scheme + github;
        bare.lastIndex = destinations.get(address.index) ?? address.index + length;
      }
    }
    return address;
  }
  let angle = angled.exec(value);
  let address = nextBare();
  return candidates.some(({ start }) => {
    while (angle && angled.lastIndex <= start) {
      angle = angled.exec(value);
    }
    if (angle && angle.index < start) {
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
