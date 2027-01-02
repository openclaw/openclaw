import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

function normalizeSkillCommandLookup(value: string | undefined): string {
  return normalizeLowercaseStringOrEmpty(value).replace(/[\s_]+/g, "-");
}

export function findSkillCommand<
  T extends { name: string; skillName?: string; librarySlug?: string },
>(skillCommands: readonly T[], rawName: string): T | undefined {
  const normalized = normalizeSkillCommandLookup(rawName);
  if (!normalized) {
    return undefined;
  }
  const literal = normalizeLowercaseStringOrEmpty(rawName);
  const exact = skillCommands.find(
    (entry) =>
      normalizeLowercaseStringOrEmpty(entry.name) === literal ||
      normalizeLowercaseStringOrEmpty(entry.skillName) === literal,
  );
  if (exact) {
    return exact;
  }
  const folded = skillCommands.find(
    (entry) =>
      normalizeSkillCommandLookup(entry.name) === normalized ||
      normalizeSkillCommandLookup(entry.skillName) === normalized,
  );
  if (folded) {
    return folded;
  }
  const slugMatches = skillCommands.filter(
    (entry) =>
      entry.librarySlug !== undefined &&
      normalizeSkillCommandLookup(entry.librarySlug) === normalized,
  );
  return slugMatches.length === 1 ? slugMatches[0] : undefined;
}
