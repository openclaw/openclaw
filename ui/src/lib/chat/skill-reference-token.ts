import { findMarkdownLinkDestinations } from "../../../../packages/markdown-core/src/markdown-link-regions.js";
import { mayHaveMarkdownWebLinks } from "../../components/markdown-link-boundary.ts";
import { matchMarkdownHttpLinks } from "../../components/markdown-link-matcher.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

export function hasSkillOutsideWebAddresses(
  value: string,
  candidates: readonly { start: number }[],
) {
  if (!candidates.length) {
    return false;
  }
  if (!/https?:\/\//iu.test(value)) {
    return true;
  }
  const links = matchMarkdownHttpLinks(
    value,
    mayHaveMarkdownWebLinks(value) ? findMarkdownLinkDestinations(value) : undefined,
  );
  let index = 0;
  return candidates.some(({ start }) => {
    while (index < links.length && links[index]!.sourceEnd <= start) {
      index++;
    }
    return index === links.length || start < links[index]!.index;
  });
}
