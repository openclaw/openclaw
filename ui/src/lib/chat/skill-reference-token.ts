import {
  githubLinkLengthBeforeCjk,
  mayStartMarkdownDestination,
} from "../../components/markdown-link-boundary.ts";
import { createIdleImport } from "../idle-import.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

let matchLinks:
  | typeof import("../../components/markdown-web-links.ts").matchMarkdownWebLinks
  | undefined;
const markdown = createIdleImport(() => import("../../components/markdown-web-links.ts"));

function hasSeparateSkill(value: string, candidates: readonly { start: number }[]) {
  const possibleAddress = /<https?:\/\/(?:\\.|[^\\<>\r\n])*|https?:\/\/[^ \t\r\n]*/giu;
  let candidate = 0;
  for (let address; (address = possibleAddress.exec(value));) {
    if (candidates[candidate]!.start < address.index) {
      return true;
    }
    if (!address[0].startsWith("<") && !mayStartMarkdownDestination(value, address.index)) {
      const scheme = address[0].indexOf(":") + 1;
      const github = githubLinkLengthBeforeCjk(address[0].slice(scheme));
      if (github !== undefined) {
        possibleAddress.lastIndex = address.index + scheme + github;
      }
    }
    while (candidates[candidate]!.start < possibleAddress.lastIndex) {
      if (++candidate === candidates.length) {
        return false;
      }
    }
  }
  return true;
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
