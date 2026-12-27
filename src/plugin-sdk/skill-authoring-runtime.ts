import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureCurrentPluginInstanceAuthority } from "../plugins/plugin-instance-scope.js";
import * as authoring from "../skills/lifecycle/skill-authoring.js";

export {
  MAX_SKILL_DESCRIPTION_BYTES,
  MAX_SKILL_SUPPORT_FILE_BYTES,
  normalizeSkillFilePath,
  parseSkillFrontmatter,
  SKILL_FILE,
  SkillAuthoringError,
  splitSkillFrontmatter,
  type SkillAuthoringErrorCode,
  type SkillAuthoringFinding,
} from "../skills/lifecycle/skill-authoring.js";

export function validateSkillFile(
  params: Parameters<typeof authoring.validateSkillFileContent>[0],
): { description?: string } {
  return authoring.validateSkillFileContent({
    ...params,
    filePath: authoring.normalizeSkillFilePath(params.filePath),
  });
}

export type SkillAuthoringTarget = { config: OpenClawConfig; agentId: string };

function captureSkillsRoot(operation: string, target: SkillAuthoringTarget) {
  const authority = captureCurrentPluginInstanceAuthority();
  if (!authority) {
    throw new Error(
      `${operation} must run inside a plugin call (tool, hook, command, or service).`,
    );
  }
  authority.assertCurrent();
  const { record, assertCurrent } = authority;
  if (!record.agentSkillsDir) {
    throw new authoring.SkillAuthoringError(
      "no_skills_root",
      `Plugin ${record.id} declares no agentSkillsDir in openclaw.plugin.json, so it has no skills root to author.`,
    );
  }
  const skillsRoot = authoring.resolveAgentSkillsRoot({
    config: target.config,
    agentId: target.agentId,
    dirName: record.agentSkillsDir,
  });
  return { skillsRoot, pluginId: record.id, assertCurrent };
}

export function resolveSkillsRoot(target: SkillAuthoringTarget): string {
  return captureSkillsRoot("resolveSkillsRoot", target).skillsRoot;
}

export async function readSkillFile(
  params: SkillAuthoringTarget & { skillName: string; filePath: string },
): Promise<string | null> {
  const { skillsRoot } = captureSkillsRoot("readSkillFile", params);
  const filePath = authoring.normalizeSkillFilePath(params.filePath);
  return await authoring.readSkillDirFile(
    authoring.resolveSkillDir(skillsRoot, params.skillName),
    filePath,
  );
}

export async function listSkillFiles(
  params: SkillAuthoringTarget & { skillName: string },
): Promise<{ files: string[]; sizeBytes: number; updatedAtMs: number }> {
  const { skillsRoot } = captureSkillsRoot("listSkillFiles", params);
  return await authoring.listSkillDirFiles(authoring.resolveSkillDir(skillsRoot, params.skillName));
}

function resolveSkillCopyDir(skillsRoot: string, copyDir: string): string {
  if (path.isAbsolute(copyDir)) {
    throw new authoring.SkillAuthoringError(
      "path_escape",
      `Skill copy "${copyDir}" must be relative.`,
    );
  }
  let dir = skillsRoot;
  for (const segment of copyDir.split(/[\\/]/u)) {
    dir = authoring.resolveSkillDir(dir, segment);
  }
  return dir;
}

export async function readSkillCopyFile(
  params: SkillAuthoringTarget & { copyDir: string; filePath: string },
): Promise<string | null> {
  const { skillsRoot } = captureSkillsRoot("readSkillCopyFile", params);
  return await authoring.readSkillDirFile(
    resolveSkillCopyDir(skillsRoot, params.copyDir),
    authoring.normalizeSkillFilePath(params.filePath),
  );
}

export async function listSkillCopyFiles(
  params: SkillAuthoringTarget & { copyDir: string },
): Promise<{ files: string[]; sizeBytes: number; updatedAtMs: number }> {
  const { skillsRoot } = captureSkillsRoot("listSkillCopyFiles", params);
  return await authoring.listSkillDirFiles(resolveSkillCopyDir(skillsRoot, params.copyDir));
}

function composeAssertCurrent(host: () => void, caller?: () => void): () => void {
  return caller
    ? () => {
        host();
        caller();
      }
    : host;
}

export async function writeSkillFile(
  params: SkillAuthoringTarget & {
    skillName: string;
    filePath: string;
    content: string;
    maxSkillBytes?: number;
    assertCurrent?: () => void;
  },
): Promise<{ description?: string }> {
  const { skillsRoot, assertCurrent } = captureSkillsRoot("writeSkillFile", params);
  return await authoring.writeSkillRootFile({
    ...params,
    skillsRoot,
    assertCurrent: composeAssertCurrent(assertCurrent, params.assertCurrent),
  });
}

export async function removeSkillFile(
  params: SkillAuthoringTarget & {
    skillName: string;
    filePath: string;
    assertCurrent?: () => void;
  },
): Promise<void> {
  const { skillsRoot, assertCurrent } = captureSkillsRoot("removeSkillFile", params);
  await authoring.removeSkillRootFile({
    ...params,
    skillsRoot,
    assertCurrent: composeAssertCurrent(assertCurrent, params.assertCurrent),
  });
}

export async function commitSkillChange<T>(
  params: SkillAuthoringTarget & {
    skillName: string;
    apply: () => Promise<T>;
    beforeDispatch?: (result: T) => Promise<void>;
  },
): Promise<T> {
  const { skillsRoot, pluginId, assertCurrent } = captureSkillsRoot("commitSkillChange", params);
  return await authoring.commitSkillRootChange({
    ...params,
    skillsRoot,
    source: "plugin",
    pluginId,
    assertCurrent,
  });
}
