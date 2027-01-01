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

function bareAddressEnd(value: string, bodyStart: number) {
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
  let open = "";
  let close = "";
  let depth = 0;
  const delimiters = /[\s"()[\]{}'<>｜]|(?!\p{ASCII})\p{P}/gu;
  delimiters.lastIndex = bodyStart;
  for (const { 0: delimiter, index } of value.matchAll(delimiters)) {
    if (/[\s"]/u.test(delimiter)) {
      return index;
    }
    if (depth) {
      if (delimiter === close) {
        depth--;
      } else if (delimiter === open) {
        depth++;
      }
    } else if (!"([{'".includes(delimiter)) {
      return index;
    } else {
      open = delimiter;
      close = delimiter === "(" ? ")" : delimiter === "[" ? "]" : delimiter === "{" ? "}" : "'";
      depth = 1;
    }
  }
  return value.length;
}

function hasSeparateSkill(value: string, candidates: readonly { start: number }[]) {
  const bare = /https?:\/\//giu;
  const destinations = mayHaveMarkdownWebLinks(value)
    ? findMarkdownLinkDestinations(value)
    : undefined;
  function nextBare() {
    const address = bare.exec(value);
    if (address) {
      bare.lastIndex = destinations?.get(address.index) ?? bareAddressEnd(value, bare.lastIndex);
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
