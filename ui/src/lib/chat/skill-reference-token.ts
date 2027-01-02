import { findMarkdownLinkDestinations } from "../../../../packages/markdown-core/src/markdown-link-regions.js";
import { mayHaveMarkdownWebLinks } from "../../components/markdown-link-boundary.ts";
import { matchMarkdownHttpLinks } from "../../components/markdown-link-matcher.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

export function isEscapedReference(value: string, dollar: number): boolean {
  let backslashes = 0;
  for (let cursor = dollar - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

export function hasSkillOutsideWebAddresses(
  value: string,
  candidates: readonly { start: number }[],
) {
  if (!candidates.length) {
    return false;
  }
  return candidates.some(skillOutsideWebAddresses(value));
}

export function skillOutsideWebAddresses(value: string) {
  if (!/https?:\/\//iu.test(value)) {
    return () => true;
  }
  const links = matchMarkdownHttpLinks(
    value,
    mayHaveMarkdownWebLinks(value) ? findMarkdownLinkDestinations(value) : undefined,
  );
  let index = 0;
  return ({ start }: { start: number }) => {
    while (index < links.length && links[index]!.sourceEnd <= start) {
      index++;
    }
    return index === links.length || start < links[index]!.index;
  };
}
