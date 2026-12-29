import type { Skill } from "../loading/skill-contract.js";
import type { SkillSnapshot } from "../types.js";

type SkillSource = Pick<Skill, "name" | "filePath" | "fileHost" | "resourceScope">;

export function matchesSkillSnapshotSource(
  saved: SkillSnapshot["skills"][number],
  skill: SkillSource,
): boolean | undefined {
  if (saved.name !== skill.name) {
    return false;
  }
  if (saved.source) {
    return (
      saved.source.filePath === skill.filePath &&
      saved.source.fileHost === skill.fileHost &&
      saved.source.resourceScope === skill.resourceScope
    );
  }
  if (saved.gatewayFilePath) {
    return saved.gatewayFilePath === skill.filePath && skill.fileHost === "gateway";
  }
  return undefined;
}

export function resolveSkillSourceBinding(skill: SkillSource): string {
  return JSON.stringify([skill.name, skill.filePath, skill.fileHost, skill.resourceScope]);
}

const EXECUTION_WORKSPACE_FILE_HOST = "executionWorkspaceFileHost";

type SkillRoots = NonNullable<SkillSnapshot["skillRoots"]>;

export function recordSkillRootsExecutionFileHost<T extends SkillRoots>(
  roots: T,
  host: "gateway" | undefined,
): T {
  if (host === undefined) {
    Reflect.deleteProperty(roots, EXECUTION_WORKSPACE_FILE_HOST);
  } else {
    Reflect.set(roots, EXECUTION_WORKSPACE_FILE_HOST, host);
  }
  return roots;
}

export function resolveSkillSnapshotExecutionFileHost(
  snapshot: SkillSnapshot | undefined,
): "gateway" | undefined {
  const roots = snapshot?.skillRoots;
  if (!roots) {
    return undefined;
  }
  return Reflect.get(roots, EXECUTION_WORKSPACE_FILE_HOST) === "gateway" ? "gateway" : undefined;
}
