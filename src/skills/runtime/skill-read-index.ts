import path from "node:path";
import type { Skill } from "../loading/skill-contract.js";
import { resolveSkillFileHost } from "../skill-file-host.js";
import type { SkillEntry, SkillSnapshot } from "../types.js";
import { resolveSkillReadPath } from "../workspace-skill-read-path.js";
import { captureSkillReadRoot, prepareSkillReadRoot, type SkillReadRoot } from "./resource-root.js";

export type SkillReadResources = {
  skills: readonly Skill[];
  hostRoots: readonly SkillReadRoot[];
};

type SkillReadFacts = {
  index: ReadonlyMap<string, Skill>;
  resources?: { resolved: SkillReadResources; discoverable: SkillReadResources };
};

// Keep derived facts outside the plain-data contract, scoped to the exact snapshot.
const skillReadFacts = new WeakMap<SkillSnapshot, SkillReadFacts>();

function resolveSkillReadRoots(skills: readonly Skill[], previous: readonly SkillReadRoot[] = []) {
  const roots = new Map(previous.map((root) => [root.directoryPath, root]));
  for (const skill of skills) {
    if (resolveSkillFileHost(skill) === "workspace") {
      continue;
    }
    const baseDir = typeof skill.baseDir === "string" ? skill.baseDir.trim() : "";
    const filePath = typeof skill.filePath === "string" ? skill.filePath.trim() : "";
    const root = baseDir || (filePath ? path.dirname(filePath) : "");
    if (root && path.isAbsolute(root)) {
      const directoryPath = path.resolve(root);
      if (!roots.has(directoryPath)) {
        const identity =
          filePath && path.resolve(path.dirname(filePath)) === directoryPath
            ? skill.resourceRootIdentity
            : undefined;
        roots.set(
          directoryPath,
          identity
            ? prepareSkillReadRoot(directoryPath, identity)
            : captureSkillReadRoot(directoryPath),
        );
      }
    }
  }
  return [...roots.values()];
}

function selectDiscoverableSkills(snapshot: SkillSnapshot, resolved: readonly Skill[]) {
  const names = new Set(resolved.map((skill) => skill.name));
  return (snapshot.discoverySkills ?? []).filter((skill) => {
    if (names.has(skill.name)) {
      return false;
    }
    names.add(skill.name);
    return true;
  });
}

function getSkillReadFacts(snapshot: SkillSnapshot): SkillReadFacts {
  const existing = skillReadFacts.get(snapshot);
  if (existing) {
    return existing;
  }
  const index = new Map<string, Skill>();
  for (const skill of snapshot.resolvedSkills ?? []) {
    if (!skill.name.trim()) {
      continue;
    }
    const filePath = skill.filePath.trim();
    const baseDir = skill.baseDir.trim();
    if (filePath) {
      index.set(resolveSkillReadPath(skill), skill);
    }
    if (resolveSkillFileHost(skill) === "workspace") {
      continue;
    }
    if (filePath.startsWith("node://")) {
      index.set(filePath, skill);
    } else if (path.isAbsolute(filePath)) {
      index.set(path.resolve(filePath), skill);
    }
    if (path.isAbsolute(baseDir)) {
      index.set(path.resolve(baseDir, "SKILL.md"), skill);
    }
  }
  const facts = { index };
  skillReadFacts.set(snapshot, facts);
  return facts;
}

function prepareSnapshotResources(snapshot: SkillSnapshot, facts: SkillReadFacts) {
  if (facts.resources) {
    return facts.resources;
  }
  const skills = snapshot.resolvedSkills ?? [];
  const resolved = { skills, hostRoots: resolveSkillReadRoots(skills) };
  const discoveries = selectDiscoverableSkills(snapshot, skills);
  const discoverable = discoveries.length
    ? {
        skills: [...skills, ...discoveries],
        hostRoots: resolveSkillReadRoots(discoveries, resolved.hostRoots),
      }
    : resolved;
  return (facts.resources = { resolved, discoverable });
}

/** Publish read facts for an owned, immutable snapshot. */
export function prepareSkillReadIndex(snapshot: SkillSnapshot): ReadonlyMap<string, Skill> {
  const facts = getSkillReadFacts(snapshot);
  prepareSnapshotResources(snapshot, facts);
  return facts.index;
}

/** Attribution can see caller-owned SDK snapshots and does not publish roots. */
export function resolveSkillReadIndex(snapshot: SkillSnapshot): ReadonlyMap<string, Skill> {
  return getSkillReadFacts(snapshot).index;
}

/** Direct SDK callers can supply their own mutable snapshot. */
export function resolvePromptSkillReadRoots(snapshot: SkillSnapshot | undefined) {
  if (snapshot?.resolvedSkills) {
    return (
      skillReadFacts.get(snapshot)?.resources?.resolved.hostRoots ??
      resolveSkillReadRoots(snapshot.resolvedSkills)
    );
  }
  return undefined;
}

function selectAdditionalLibrarySkills(
  snapshot: SkillSnapshot,
  skills: readonly Skill[],
  libraryEntries: readonly SkillEntry[],
) {
  const additions: Skill[] = [];
  for (const { skill } of libraryEntries) {
    if (
      snapshot.skills.some((entry) => entry.name === skill.name) &&
      !skills.some((entry) => entry.name === skill.name) &&
      !additions.some((entry) => entry.name === skill.name)
    ) {
      additions.push(skill);
    }
  }
  return additions;
}

/** Transfer captures its own mutable copy for appending explicit selections. */
export function resolveSkillResourceCandidates(
  snapshot: SkillSnapshot,
  libraryEntries: readonly SkillEntry[],
) {
  const resolved = snapshot.resolvedSkills ?? [];
  const skills = [...resolved, ...selectDiscoverableSkills(snapshot, resolved)];
  skills.push(...selectAdditionalLibrarySkills(snapshot, skills, libraryEntries));
  return skills;
}

/** Resource access includes eligible immutable pins beyond the prompt projection. */
export function prepareSkillReadResources(
  snapshot: SkillSnapshot | undefined,
  libraryEntries: readonly SkillEntry[],
) {
  if (!snapshot) {
    return undefined;
  }
  const { discoverable } = prepareSnapshotResources(snapshot, getSkillReadFacts(snapshot));
  if (libraryEntries.length === 0) {
    return discoverable;
  }
  const additions = selectAdditionalLibrarySkills(snapshot, discoverable.skills, libraryEntries);
  // The library loader builds each pin's baseDir from the absolute state directory
  // and a validated revision. Only pins missing from discovery need to be added.
  return additions.length
    ? {
        skills: [...discoverable.skills, ...additions],
        hostRoots: resolveSkillReadRoots(additions, discoverable.hostRoots),
      }
    : discoverable;
}
