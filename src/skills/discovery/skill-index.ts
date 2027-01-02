import type { SkillEntry } from "../types.js";
import type { SkillStatusEntry } from "./status.types.js";

export function normalizeSkillIndexName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_/]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function isSkillPromptVisible(entry: SkillEntry): boolean {
  if (entry.exposure) {
    return entry.exposure.includeInAvailableSkillsPrompt ?? true;
  }
  return !(entry.invocation ?? entry.skill).disableModelInvocation;
}

export function isSkillUserInvocable(entry: SkillEntry): boolean {
  return (entry.exposure ?? entry.invocation)?.userInvocable ?? true;
}

export function hasMissingSkillRequirements(
  skill: Pick<SkillStatusEntry, "eligible" | "disabled" | "blockedByAllowlist">,
): boolean {
  return !skill.eligible && !skill.disabled && !skill.blockedByAllowlist;
}

export function resolveSkillReadEntry<T extends { name: string; disableModelInvocation?: boolean }>(
  skills: readonly T[],
  name: string,
): T | undefined {
  const exact = skills.find((skill) => skill.name === name && !skill.disableModelInvocation);
  if (exact) {
    return exact;
  }
  const lower = name.toLowerCase();
  const matches = skills.filter(
    (skill) => !skill.disableModelInvocation && skill.name.toLowerCase() === lower,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function resolveSkillStatusEntry<T extends Pick<SkillStatusEntry, "name" | "skillKey">>(
  skills: readonly T[],
  requestedName: string,
): T | null {
  const raw = requestedName.trim();
  if (!raw) {
    return null;
  }

  const lower = raw.toLowerCase();
  const normalized = normalizeSkillIndexName(raw);
  const matchers: Array<(skill: T) => boolean> = [
    (skill) => skill.name === raw,
    (skill) => skill.skillKey === raw,
    (skill) => skill.name.toLowerCase() === lower || skill.skillKey.toLowerCase() === lower,
    (skill) =>
      Boolean(normalized) &&
      (normalizeSkillIndexName(skill.name) === normalized ||
        normalizeSkillIndexName(skill.skillKey) === normalized),
  ];
  for (const matches of matchers) {
    const candidates = skills.filter(matches);
    if (candidates.length > 0) {
      return candidates.length === 1 ? candidates[0]! : null;
    }
  }
  return null;
}
