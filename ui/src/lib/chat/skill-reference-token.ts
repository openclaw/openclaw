import { findMarkdownLinkDestinations } from "../../../../packages/markdown-core/src/markdown-link-regions.js";
import { mayHaveMarkdownWebLinks } from "../../components/markdown-link-boundary.ts";
import { matchMarkdownHttpLinks } from "../../components/markdown-link-matcher.ts";
import { createIdleImport } from "../idle-import.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

let matchLinks:
  | typeof import("../../components/markdown-web-links.ts").matchMarkdownWebLinks
  | undefined;
const markdown = createIdleImport(() => import("../../components/markdown-web-links.ts"));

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
  const links = matchLinks
    ? matchLinks(value).matches
    : matchMarkdownHttpLinks(
        value,
        mayHaveMarkdownWebLinks(value) ? findMarkdownLinkDestinations(value) : undefined,
      );
  let index = 0;
  const outside = candidates.some(({ start }) => {
    while (index < links.length && links[index]!.sourceEnd <= start) {
      index++;
    }
    return index === links.length || start < links[index]!.index;
  });
  if (outside || matchLinks) {
    return outside;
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
