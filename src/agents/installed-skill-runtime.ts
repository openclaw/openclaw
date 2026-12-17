import path from "node:path";
import {
  hasUnavailableSkillSecretOwners,
  isSkillSecretOwnerUnavailable,
} from "../skills/loading/config.js";
import { prepareSkillResourceRoot } from "../skills/runtime/refresh.js";
import { resolveSkillFileHost } from "../skills/skill-file-host.js";
import type { SkillSnapshot } from "../skills/types.js";
import { resolveSkillReadPath } from "../skills/workspace-skill-read-path.js";
import { resolveCodeModeSkills, type CodeModeSkillReader } from "./code-mode-skills.js";
import { MAX_SKILL_INSTRUCTION_BYTES, type InstalledSkill } from "./installed-skill-catalog.js";
import type { SandboxContext } from "./sandbox/types.js";
import { resolveSessionSkillResourceCatalog } from "./session-placement-skill-resources.js";
import { getAgentWorkspaceAccess, WorkspaceAccessUnavailableError } from "./workspace-access.js";

export function prepareInstalledSkillCatalog(params: {
  snapshot: SkillSnapshot | undefined;
  workspaceDir: string;
  sandbox?: SandboxContext | null;
  assertCurrent?: () => void;
  instructionDelivery?: InstalledSkill["instructionDelivery"];
}): InstalledSkill[] {
  const { snapshot, sandbox } = params;
  if (!snapshot) {
    return [];
  }
  const delivered = sandbox?.enabled
    ? resolveSessionSkillResourceCatalog(sandbox.readOnlyResourceMounts)
    : undefined;
  const deliveredByName = new Map(
    delivered?.snapshot.discoverySkills?.map((skill) => [skill.name, skill]),
  );
  const candidates = snapshot.discoverySkills ?? snapshot.resolvedSkills ?? [];
  const promptListed = new Set(
    resolveCodeModeSkills({ skillsPrompt: snapshot.prompt, candidates }).map((skill) => skill.name),
  );
  const fallback = snapshot.discoverySkills ? undefined : promptListed;
  const entries = new Map(snapshot.skills.map((skill) => [skill.name, skill]));
  const unavailableOwners = hasUnavailableSkillSecretOwners();
  const workspace = !sandbox?.enabled
    ? getAgentWorkspaceAccess(params.workspaceDir, "loadSkills")
    : undefined;
  return candidates
    .filter(
      (skill) =>
        !skill.disableModelInvocation &&
        (!fallback || fallback.has(skill.name)) &&
        (!unavailableOwners || entries.get(skill.name)?.skillKey !== undefined) &&
        !isSkillSecretOwnerUnavailable(entries.get(skill.name)?.skillKey ?? skill.name),
    )
    .map((skill) => {
      const fileHost = resolveSkillFileHost(skill);
      const resource = deliveredByName.get(skill.name);
      const deliveredContent =
        resource?.filePath === skill.filePath ? resource.readContent : undefined;
      const assertCurrent = () => {
        params.assertCurrent?.();
        delivered?.assertCurrent();
      };
      let reader: CodeModeSkillReader | undefined;
      let readSearchContent: InstalledSkill["readSearchContent"];
      if (sandbox?.enabled) {
        const readInstructions = async (maxBytes: number | undefined, signal?: AbortSignal) => {
          params.assertCurrent?.();
          if (!sandbox.fsBridge) {
            throw new Error("Sandbox filesystem bridge is unavailable for skill reads.");
          }
          const content = await sandbox.fsBridge.readFile({
            filePath: skill.filePath,
            cwd: sandbox.containerWorkdir,
            signal,
            maxBytes,
          });
          params.assertCurrent?.();
          return content.toString("utf8");
        };
        reader = ({ signal }) =>
          readInstructions(
            promptListed.has(skill.name) ? undefined : MAX_SKILL_INSTRUCTION_BYTES,
            signal,
          );
        readSearchContent = readInstructions;
      } else if (
        workspace?.loadSkills &&
        (fileHost === "workspace" ||
          (fileHost !== "gateway" &&
            !snapshot.librarySelections?.some((selection) => selection.name === skill.name)))
      ) {
        reader = async ({ signal }) => {
          params.assertCurrent?.();
          if (!workspace.skillResources) {
            throw new WorkspaceAccessUnavailableError(
              "Remote workspace skill reads are unavailable",
            );
          }
          const content = await workspace.skillResources.readInstructions(skill.filePath, {
            signal,
          });
          params.assertCurrent?.();
          return content;
        };
      }
      const resourceRoot =
        !sandbox?.enabled &&
        !reader &&
        fileHost !== "workspace" &&
        (fileHost === "gateway" || !workspace?.loadSkills) &&
        path.isAbsolute(skill.filePath)
          ? prepareSkillResourceRoot(path.dirname(skill.filePath), skill.resourceRootIdentity)
          : undefined;
      void resourceRoot?.catch(() => undefined);
      const contentHash =
        sandbox?.enabled && typeof deliveredContent === "string"
          ? resource?.contentHash
          : skill.contentHash;
      return {
        instructionDelivery: params.instructionDelivery,
        resolveReaderSource: async () => {
          let skillDir = skill.baseDir;
          let workspaceDir = params.workspaceDir;
          if (sandbox?.enabled) {
            const source = entries.get(skill.name)?.source;
            workspaceDir = snapshot.skillRoots?.agentWorkspaceDir ?? sandbox.agentWorkspaceDir;
            if (
              !source ||
              source.fileHost === "workspace" ||
              (source.fileHost !== "gateway" &&
                getAgentWorkspaceAccess(workspaceDir, "loadSkills")?.loadSkills)
            ) {
              return undefined;
            }
            skillDir = path.dirname(source.filePath);
            const matches = delivered
              ? typeof deliveredContent === "string" &&
                delivered.mounts.some(
                  (mount) =>
                    mount.hostPath === skillDir &&
                    skill.filePath === path.posix.join(mount.containerPath, "SKILL.md"),
                )
              : sandbox.fsPreparation?.protectedSkills.some(
                  (mount) =>
                    mount.name === skill.name &&
                    mount.sourceFile === source.filePath &&
                    skill.filePath === path.posix.join(mount.containerRoot, "SKILL.md"),
                );
            if (!matches) {
              return undefined;
            }
          } else if (!resourceRoot) {
            return undefined;
          }
          if (skill.pluginId) {
            return { pluginId: skill.pluginId };
          }
          const managed = skill.source === "openclaw-managed";
          if (!managed && skill.source !== "openclaw-workspace") {
            return undefined;
          }
          const { resolveClawHubSkillStatusLinkSync } =
            await import("../skills/lifecycle/clawhub-status.js");
          const link = resolveClawHubSkillStatusLinkSync({
            workspaceDir: managed ? path.dirname(path.dirname(skillDir)) : workspaceDir,
            skillDir,
            skillKey: entries.get(skill.name)?.skillKey ?? skill.name,
            lockfileScope: managed ? "managed" : "workspace",
          });
          return link?.valid ? { clawhub: link } : undefined;
        },
        catalogRevision: contentHash,
        name: skill.name,
        promptListed: promptListed.has(skill.name),
        description: [skill.description, skill.locationNote].filter(Boolean).join("\n"),
        location: resolveSkillReadPath(skill),
        locationNote: skill.locationNote,
        source: {
          filePath: skill.filePath,
          readContent: sandbox?.enabled ? deliveredContent : skill.readContent,
        },
        reader,
        resourceRoot,
        assertCurrent,
        readSearchContent,
      };
    });
}
