import path from "node:path";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { Skill } from "./skill-contract.js";
import { compactSkillPath } from "./skill-paths.js";

export type SkillCollision = { winner: Skill; loser: Skill };
const skillsLogger = createSubsystemLogger("skills");
const reportedSkillCollisions = new Map<string, string>();
const reportedGroupsBySource = new Map<string, Set<string>>();

export function reportSkillPrecedenceCollisions(
  collisions: SkillCollision[],
  sourceKey: string,
): void {
  const groups = new Map<
    string,
    SkillCollision & {
      winnerRoot: string;
      loserRoot: string;
      names: Set<string>;
      contents: Set<string>;
    }
  >();
  for (const { winner, loser } of collisions) {
    if (
      winner.contentHash &&
      winner.contentHash === loser.contentHash &&
      winner.name === loser.name &&
      winner.description === loser.description &&
      winner.disableModelInvocation === loser.disableModelInvocation
    ) {
      continue;
    }
    const winnerRoot = winner.discoveryRoot?.path ?? winner.baseDir;
    const loserRoot = loser.discoveryRoot?.path ?? loser.baseDir;
    const key = JSON.stringify([winnerRoot, loserRoot, winner.source, loser.source]);
    const group = groups.get(key) ?? {
      winner,
      loser,
      winnerRoot,
      loserRoot,
      names: new Set<string>(),
      contents: new Set<string>(),
    };
    group.names.add(winner.name);
    group.contents.add(
      JSON.stringify(
        [winner, loser].map((skill) => [
          skill.name,
          skill.contentHash ?? skill.filePath,
          skill.description,
          skill.disableModelInvocation,
          skill.discoveryRoot?.worktree,
        ]),
      ),
    );
    groups.set(key, group);
  }
  for (const key of reportedGroupsBySource.get(sourceKey) ?? []) {
    if (!groups.has(key)) {
      reportedSkillCollisions.delete(key);
    }
  }
  if (groups.size > 0) {
    reportedGroupsBySource.set(sourceKey, new Set(groups.keys()));
  } else {
    reportedGroupsBySource.delete(sourceKey);
  }
  for (const [key, group] of groups) {
    // oxlint-disable-next-line unicorn/no-array-sort -- The Set spread is a private array.
    const digest = sha256Hex(JSON.stringify([...group.contents].sort()));
    if (reportedSkillCollisions.get(key) === digest) {
      continue;
    }
    reportedSkillCollisions.set(key, digest);
    // oxlint-disable-next-line unicorn/no-array-sort -- The Set spread is a private array.
    const names = [...group.names].sort();
    const sample = names.slice(0, 3).map((name) => name.slice(0, 128));
    if (names.length > sample.length) {
      sample.push(`+${names.length - sample.length} more`);
    }
    const { winner, loser, winnerRoot, loserRoot } = group;
    const isWorkspaceSource = (source: string) =>
      source === "openclaw-workspace" || source === "agents-skills-project";
    const lowerTrust =
      (isWorkspaceSource(winner.source) &&
        (loser.source === "openclaw-bundled" || loser.source === "openclaw-custodian")) ||
      (winner.discoveryRoot?.worktree &&
        !loser.discoveryRoot?.worktree &&
        isWorkspaceSource(loser.source));
    skillsLogger[lowerTrust ? "warn" : "info"]("Skill precedence collisions resolved.", {
      winnerSource: winner.source,
      loserSource: loser.source,
      winnerRoot,
      loserRoot,
      skillCount: names.length,
      skills: sample,
      consoleMessage:
        `${compactSkillPath(winnerRoot)} shadows ${names.length} skills from ` +
        `${compactSkillPath(loserRoot)} (${sample.join(", ")})`,
    });
  }
}

type SkillRecord = {
  skill: Pick<Skill, "filePath" | "baseDir" | "fileHost" | "source" | "resourceScope"> &
    Partial<Pick<Skill, "sourceInfo">>;
  syncSourceDir?: string;
  instructionRealPath?: string;
};

export function skillRecordIdentity(record: SkillRecord): string {
  const origin = record.skill.sourceInfo;
  const originPath =
    record.skill.source === "openclaw-extra" &&
    origin?.source === "openclaw-extra" &&
    typeof origin.path === "string" &&
    path.isAbsolute(origin.path)
      ? origin.path
      : undefined;
  const filePath =
    record.instructionRealPath ??
    originPath ??
    (record.syncSourceDir === undefined
      ? record.skill.filePath
      : path.join(
          record.syncSourceDir,
          path.relative(record.skill.baseDir, record.skill.filePath),
        ));
  return JSON.stringify([record.skill.fileHost, record.skill.source, filePath]);
}

export function shouldKeepDirectorySkill(
  existing: SkillRecord | undefined,
  incoming: SkillRecord,
): boolean {
  return (
    existing !== undefined &&
    existing.skill.resourceScope !== "file" &&
    incoming.skill.resourceScope === "file" &&
    skillRecordIdentity(existing) === skillRecordIdentity(incoming)
  );
}

export function preferDirectorySkillRecords<T extends SkillRecord>(records: T[]): T[] {
  if (!records.some(({ skill }) => skill.resourceScope === "file")) {
    return records;
  }
  const directoryFiles = new Set(
    records.filter(({ skill }) => skill.resourceScope !== "file").map(skillRecordIdentity),
  );
  return records.filter(
    (record) =>
      record.skill.resourceScope !== "file" || !directoryFiles.has(skillRecordIdentity(record)),
  );
}

export function mergeSkillRecords<T extends { skill: Skill }>(
  records: T[],
  sourceKey: string,
  collisions?: SkillCollision[] | false,
): T[] {
  const discoveredCollisions = collisions ?? [];
  const merged = new Map<string, T>();
  for (const record of preferDirectorySkillRecords(records)) {
    const replaced = merged.get(record.skill.name);
    if (discoveredCollisions && replaced && record.skill.filePath !== replaced.skill.filePath) {
      discoveredCollisions.push({ winner: record.skill, loser: replaced.skill });
    }
    merged.set(record.skill.name, record);
  }
  if (collisions === undefined && discoveredCollisions) {
    reportSkillPrecedenceCollisions(discoveredCollisions, sourceKey);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- The Map spread is a private array.
  return [...merged.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name, "en"));
}

export function appendLowerPrecedenceSkillRecords<T extends { skill: Skill }>(
  entries: T[],
  lower: readonly T[],
  onCollision: (winner: T, loser: T) => void,
): void {
  if (lower.length === 0) {
    return;
  }
  const winners = new Map(entries.map((entry) => [entry.skill.name, entry]));
  for (const entry of lower) {
    const winner = winners.get(entry.skill.name);
    if (winner) {
      onCollision(winner, entry);
    } else {
      winners.set(entry.skill.name, entry);
      entries.push(entry);
    }
  }
}
