import { createIdleImport } from "../idle-import.ts";

export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

let matchLinks:
  | typeof import("../../components/markdown-web-links.ts").matchMarkdownWebLinks
  | undefined;
const markdown = createIdleImport(() => import("../../components/markdown-web-links.ts"));

export function hasSkillOutsideWebAddresses(
  value: string,
  candidates: readonly { start: number }[],
  refresh?: () => void,
) {
  if (!candidates.length) {
    return false;
  }
  if (
    !/https?:\/\//iu.test(value) ||
    candidates.some(({ start }) => start === 0 || /\s/u.test(value.charAt(start - 1)))
  ) {
    return true;
  }
  if (!matchLinks) {
    void markdown
      .load()
      .then((module) => {
        matchLinks = module.matchMarkdownWebLinks;
        refresh?.();
      })
      .catch(() => undefined);
    return false;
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
