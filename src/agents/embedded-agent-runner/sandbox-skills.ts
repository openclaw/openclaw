import path from "node:path";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";
import { indexFirstByKey } from "../../shared/dedupe-by-key.js";
import {
  MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS,
  resolveAgentWorkdirSandboxSkillsRoot,
} from "../../shared/sandbox-workspace-paths.js";
import { resolveExplicitSkillSelectionFileHost } from "../../skills/discovery/skill-command-provenance.js";
import { projectSkillsPromptCatalog } from "../../skills/loading/skill-prompt-catalog.js";
import { prepareSkillReadIndex } from "../../skills/runtime/skill-read-index.js";
import { clearSkillFileHost } from "../../skills/skill-file-host.js";
import type {
  SkillEligibilityContext,
  ExplicitSkillSelection,
  SkillSnapshot,
  SkillUsagePath,
  SkillEntry,
} from "../../skills/types.js";
import { resolveSkillReadPath } from "../../skills/workspace-skill-read-path.js";
import type { SandboxContext } from "../sandbox/types.js";
import { resolveSessionSkillResourceCatalog } from "../session-placement-skill-resources.js";

type SandboxSkillRuntimeContext = Pick<SandboxContext, "enabled"> &
  Partial<
    Pick<
      SandboxContext,
      | "backendId"
      | "skillsEligibility"
      | "skillsWorkspaceDir"
      | "containerWorkdir"
      | "workspaceAccess"
      | "skillUsagePaths"
      | "skillsSelectionBound"
      | "skillsPending"
      | "readOnlyResourceMounts"
    >
  >;

function containerJoin(root: string, ...parts: string[]): string {
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const suffix = parts
    .map((part) => part.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/");
  return suffix ? `${normalizedRoot}/${suffix}` : normalizedRoot;
}

function mapPathFromWorkspaceToContainer(params: {
  filePath: string | undefined;
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
}): string | undefined {
  if (!params.filePath || !path.isAbsolute(params.filePath)) {
    return params.filePath;
  }
  const relativePath = path.relative(
    path.resolve(params.sourceWorkspaceDir),
    path.resolve(params.filePath),
  );
  if (isPathRelativeEscape(relativePath)) {
    return params.filePath;
  }
  if (!relativePath) {
    return params.targetWorkspaceDir.replace(/\\/g, "/");
  }
  return containerJoin(params.targetWorkspaceDir, ...relativePath.split(path.sep).filter(Boolean));
}

export function mapSandboxSkillEntriesForPrompt(params: {
  entries?: SkillEntry[];
  skillsWorkspaceDir: string;
  skillsPromptWorkspaceDir: string;
}): SkillEntry[] | undefined {
  if (!params.entries || params.skillsWorkspaceDir === params.skillsPromptWorkspaceDir) {
    return params.entries;
  }
  const mapPath = (filePath: string | undefined) =>
    mapPathFromWorkspaceToContainer({
      filePath,
      sourceWorkspaceDir: params.skillsWorkspaceDir,
      targetWorkspaceDir: params.skillsPromptWorkspaceDir,
    });
  return params.entries.map((entry) => {
    const filePath = mapPath(entry.skill.filePath) ?? entry.skill.filePath;
    const baseDir = mapPath(entry.skill.baseDir) ?? entry.skill.baseDir;
    const sourceInfoPath = mapPath(entry.skill.sourceInfo.path) ?? entry.skill.sourceInfo.path;
    const sourceInfoBaseDir = mapPath(entry.skill.sourceInfo.baseDir);
    return {
      ...entry,
      skill: {
        ...entry.skill,
        filePath,
        baseDir,
        sourceInfo: {
          ...entry.skill.sourceInfo,
          path: sourceInfoPath,
          ...(sourceInfoBaseDir === undefined ? {} : { baseDir: sourceInfoBaseDir }),
        },
      },
    };
  });
}

export function resolveSandboxSkillRuntimeInputs(params: {
  sandbox?: SandboxSkillRuntimeContext | null;
  skillsAnchorWorkspace: string;
  skillsSnapshot?: SkillSnapshot;
}): {
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  skillsPromptWorkspaceDir: string;
  skillsSnapshot?: SkillSnapshot;
  skillsWorkspaceDir: string;
  workspaceOnly: boolean;
  selectedSkills?: Pick<SkillEntry["skill"], "name" | "filePath">[];
  skillOverrides?: SkillSnapshot["skillOverrides"];
  skillsPending?: string;
} {
  if (params.sandbox?.enabled === true) {
    const skillsWorkspaceDir = params.sandbox.skillsWorkspaceDir ?? params.skillsAnchorWorkspace;
    const skillsPromptWorkspaceDir =
      params.sandbox.workspaceAccess === "rw" &&
      params.sandbox.skillsWorkspaceDir &&
      params.sandbox.containerWorkdir
        ? containerJoin(
            params.sandbox.containerWorkdir,
            ...MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS,
          )
        : ((params.sandbox.backendId === "docker" || params.sandbox.backendId === "podman"
            ? resolveAgentWorkdirSandboxSkillsRoot({
                workspaceAccess: params.sandbox.workspaceAccess,
                workdir: params.sandbox.containerWorkdir,
              })
            : undefined) ??
          params.sandbox.containerWorkdir ??
          skillsWorkspaceDir);
    const delivered = resolveSessionSkillResourceCatalog(params.sandbox.readOnlyResourceMounts);
    if (delivered) {
      return {
        skillsWorkspaceDir,
        skillsPromptWorkspaceDir: params.sandbox.containerWorkdir ?? skillsWorkspaceDir,
        skillsSnapshot: delivered.snapshot,
        workspaceOnly: true,
      };
    }
    const snapshot = params.skillsSnapshot;
    const sourceReadPathBySkillName = indexFirstByKey(
      snapshot?.resolvedSkills ?? [],
      (skill) => skill.name,
    );
    const skillUsagePaths = params.sandbox.skillUsagePaths?.map((entry) => {
      const sourceSkill = sourceReadPathBySkillName.get(entry.skillName);
      const catalogSkill = snapshot?.skills.find((skill) => skill.name === entry.skillName);
      const sourceReadPath = entry.sourceRevision
        ? undefined
        : sourceSkill
          ? resolveSkillReadPath(sourceSkill)
          : catalogSkill && catalogSkill.gatewayFilePath === undefined
            ? resolveSkillReadPath(
                { name: entry.skillName, filePath: entry.skillFile },
                "workspace",
              )
            : undefined;
      return {
        ...entry,
        readPath:
          skillsWorkspaceDir === skillsPromptWorkspaceDir
            ? entry.readPath
            : (mapPathFromWorkspaceToContainer({
                filePath: entry.readPath,
                sourceWorkspaceDir: skillsWorkspaceDir,
                targetWorkspaceDir: skillsPromptWorkspaceDir,
              }) ?? entry.readPath),
        ...(sourceReadPath && sourceReadPath !== entry.skillFile ? { sourceReadPath } : {}),
      };
    });
    let selectedSnapshot =
      params.skillsSnapshot &&
      !params.skillsSnapshot.prompt.trim() &&
      !params.skillsSnapshot.discoverySkills?.length
        ? params.skillsSnapshot
        : undefined;
    if (
      !params.sandbox.skillsSelectionBound &&
      snapshot &&
      (snapshot.librarySelections?.length ||
        (snapshot.discoverySkills && skillUsagePaths?.length) ||
        snapshot.resolvedSkills?.some((skill) => !skill.baseDir) ||
        snapshot.discoverySkills?.some((skill) => !skill.baseDir))
    ) {
      const usageBySkillName = indexFirstByKey(skillUsagePaths ?? [], (usage) => usage.skillName);
      const mapSkill = (skill: NonNullable<SkillSnapshot["resolvedSkills"]>[number]) => {
        if (!skill.baseDir) {
          return skill;
        }
        const materialized = usageBySkillName.get(skill.name);
        if (!materialized) {
          throw new Error(`Selected skill ${skill.name} was not delivered to the sandbox.`);
        }
        return clearSkillFileHost({
          ...skill,
          filePath: materialized.readPath,
          baseDir: path.posix.dirname(materialized.readPath),
        });
      };
      const resolvedSkills = snapshot.resolvedSkills
        ?.filter(
          (skill) =>
            snapshot.librarySelections?.length ||
            !skill.baseDir ||
            usageBySkillName.has(skill.name),
        )
        .map(mapSkill);
      const discoverySkills = snapshot.discoverySkills
        ?.filter((skill) => !skill.baseDir || usageBySkillName.has(skill.name))
        .map(mapSkill);
      if (!resolvedSkills) {
        throw new Error("Selected skill snapshot must be hydrated before sandbox delivery.");
      }
      const prompt = projectSkillsPromptCatalog(snapshot.prompt, resolvedSkills);
      selectedSnapshot = { ...snapshot, resolvedSkills, discoverySkills, prompt };
      prepareSkillReadIndex(selectedSnapshot);
    }
    return {
      ...(params.sandbox.skillsEligibility
        ? { skillsEligibility: params.sandbox.skillsEligibility }
        : {}),
      ...(skillUsagePaths ? { skillUsagePaths } : {}),
      ...(params.sandbox.skillsPending ? { skillsPending: params.sandbox.skillsPending } : {}),
      skillsPromptWorkspaceDir,
      skillsSnapshot: selectedSnapshot,
      ...(params.sandbox.skillsSelectionBound
        ? {
            skillsSnapshot: undefined,
            skillOverrides: snapshot?.skillOverrides,
            selectedSkills: (params.sandbox.skillUsagePaths ?? []).map((usage) => ({
              name: usage.skillName,
              filePath: usage.readPath,
            })),
          }
        : {}),
      skillsWorkspaceDir,
      workspaceOnly: true,
    };
  }
  return {
    ...(params.sandbox?.skillUsagePaths ? { skillUsagePaths: params.sandbox.skillUsagePaths } : {}),
    skillsPromptWorkspaceDir: params.skillsAnchorWorkspace,
    skillsSnapshot: params.skillsSnapshot,
    skillsWorkspaceDir: params.skillsAnchorWorkspace,
    workspaceOnly: false,
  };
}

export function remapSkillReferencePaths(
  text: string,
  paths?: readonly Pick<SkillUsagePath, "skillFile" | "readPath" | "sourceReadPath">[],
): string {
  let result = text;
  const items = paths ?? [];
  for (const item of items) {
    if (item.sourceReadPath) {
      result = result.replaceAll(
        item.sourceReadPath.slice(0, -"SKILL.md".length),
        item.readPath.slice(0, -"SKILL.md".length),
      );
    }
  }
  for (const item of indexFirstByKey(items, (entry) => entry.skillFile).values()) {
    const matches = items.filter((candidate) => candidate.skillFile === item.skillFile);
    const physicalTarget =
      matches.find((candidate) => candidate.sourceReadPath === undefined) ??
      (matches.length === 1 ? matches[0] : undefined);
    if (physicalTarget) {
      result = result.replaceAll(
        item.skillFile.slice(0, -"SKILL.md".length),
        physicalTarget.readPath.slice(0, -"SKILL.md".length),
      );
    }
  }
  return result;
}

export function remapExplicitSkillSelectionPath(
  selection: ExplicitSkillSelection,
  paths?: readonly Pick<SkillUsagePath, "skillFile" | "readPath" | "sourceReadPath">[],
): string {
  const fileHost = resolveExplicitSkillSelectionFileHost(selection);
  const match = paths?.find(
    (item) =>
      item.skillFile === selection.path &&
      (fileHost === "workspace"
        ? item.sourceReadPath !== undefined
        : fileHost === "gateway"
          ? item.sourceReadPath === undefined
          : true),
  );
  return match?.readPath ?? selection.path;
}
