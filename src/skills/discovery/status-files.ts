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
import type { SkillStatusEntry, WorkspaceSkillStatusFacts } from "./status.types.js";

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
  let clawhubInstallCount: number | undefined;
  for (const lock of new Set([workspaceLock, managedLock])) {
    if (lock.kind === "missing") {
      continue;
    }
    if (lock.kind === "malformed" || Array.isArray(lock.lock.skills)) {
      clawhubInstallCount = undefined;
      break;
    }
    clawhubInstallCount = (clawhubInstallCount ?? 0) + Object.keys(lock.lock.skills).length;
  }
  const missingFiles = new Map<string, NonNullable<SkillStatusEntry["missingFiles"]>>();
  for (const { file, target, line } of findMissingSkillFiles(
    params.entries.flatMap(({ skill }) => (skill.readContent === undefined ? [skill] : [])),
    [params.workspaceDir],
    "status",
  )) {
    const found = missingFiles.get(file) ?? { count: 0, first: { target, line } };
    found.count++;
    missingFiles.set(file, found);
  }
  return {
    ...(clawhubInstallCount !== undefined && { clawhubInstallCount }),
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
      const missing = missingFiles.get(entry.skill.filePath);
      const content =
        card && params.skillCardKey === skillKey
          ? readLocalSkillCardContentSync(entry.skill.baseDir)
          : undefined;
      return {
        name: entry.skill.name,
        filePath: entry.skill.filePath,
        ...(clawhub ? { clawhub } : {}),
        ...(card ? { skillCard: { ...card, ...(content !== undefined ? { content } : {}) } } : {}),
        ...(missing ? { missingFiles: missing } : {}),
      };
    }),
  };
}
