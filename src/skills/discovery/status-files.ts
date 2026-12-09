import path from "node:path";
import {
  readLocalSkillCardContentSync,
  readLocalSkillCardSync,
  resolveClawHubSkillStatusLinkSync,
} from "../lifecycle/clawhub-status.js";
import { readClawHubSkillsLockfileStatusSync } from "../lifecycle/clawhub-store.js";
import { resolveSkillSource } from "../loading/source.js";
import { resolveSkillKey } from "../skill-key.js";
import type { SkillEntry } from "../types.js";
import { findMissingSkillFiles } from "./missing-files.js";
import type { WorkspaceSkillStatusFacts } from "./status.types.js";

/** Read beside the skill files; Gateway configuration still determines eligibility. */
export function readWorkspaceSkillStatusFacts(params: {
  entries: readonly SkillEntry[];
  workspaceDir: string;
  managedSkillsDir: string;
  skillCardKey?: string;
}): WorkspaceSkillStatusFacts {
  const workspaceLock = readClawHubSkillsLockfileStatusSync(params.workspaceDir);
  const managedParent = path.dirname(path.resolve(params.managedSkillsDir));
  const managedLock =
    managedParent === path.resolve(params.workspaceDir)
      ? workspaceLock
      : readClawHubSkillsLockfileStatusSync(managedParent);
  let missingFiles = new Set<string>();
  try {
    missingFiles = new Set(
      findMissingSkillFiles(
        params.entries.flatMap(({ skill }) => (skill.readContent === undefined ? [skill] : [])),
        [params.workspaceDir],
      ).map((finding) => finding.file),
    );
  } catch {
    // An unreadable skill file must not fail the status read; `openclaw skills lint` reports it.
  }
  return {
    workspaceDir: params.workspaceDir,
    managedSkillsDir: params.managedSkillsDir,
    files: params.entries.map((entry) => {
      const source = resolveSkillSource(entry.skill);
      const bundled = source === "openclaw-bundled" || source === "openclaw-custodian";
      const managed = source === "openclaw-managed";
      const skillKey = resolveSkillKey(entry);
      const clawhub =
        params.workspaceDir && !bundled
          ? resolveClawHubSkillStatusLinkSync({
              workspaceDir: managed ? managedParent : params.workspaceDir,
              skillDir: entry.skill.baseDir,
              skillKey,
              lockRead: managed ? managedLock : workspaceLock,
              lockfileScope: managed ? "managed" : "workspace",
            })
          : undefined;
      const card = readLocalSkillCardSync(entry.skill.baseDir);
      const content =
        card && params.skillCardKey === skillKey
          ? readLocalSkillCardContentSync(entry.skill.baseDir)
          : undefined;
      return {
        name: entry.skill.name,
        filePath: entry.skill.filePath,
        ...(clawhub ? { clawhub } : {}),
        ...(card ? { skillCard: { ...card, ...(content !== undefined ? { content } : {}) } } : {}),
        ...(missingFiles.has(entry.skill.filePath) ? { missingFiles: true as const } : {}),
      };
    }),
  };
}
