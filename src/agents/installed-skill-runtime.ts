import path from "node:path";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import {
  hasUnavailableSkillSecretOwners,
  isSkillSecretOwnerUnavailable,
} from "../skills/loading/config.js";
import { prepareSkillResourceRoot } from "../skills/runtime/refresh.js";
import {
  allowsShippedSkillHardlinks,
  isStandaloneSkill,
  openSkillReadRoot,
  prepareSkillReadRoot,
} from "../skills/runtime/resource-root.js";
import { resolveSkillFileHost } from "../skills/skill-file-host.js";
import { SKILL_READ_UNAVAILABLE_MESSAGE } from "../skills/skill-read-error.js";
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
  const keys = new Map(snapshot.skills.map((skill) => [skill.name, skill.skillKey]));
  const unavailableOwners = hasUnavailableSkillSecretOwners();
  const workspace = !sandbox?.enabled
    ? getAgentWorkspaceAccess(params.workspaceDir, "loadSkills")
    : undefined;
  return candidates
    .filter(
      (skill) =>
        !skill.disableModelInvocation &&
        (!fallback || fallback.has(skill.name)) &&
        (!unavailableOwners || keys.get(skill.name) !== undefined) &&
        !isSkillSecretOwnerUnavailable(keys.get(skill.name) ?? skill.name),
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
          signal?.throwIfAborted();
          if (isStandaloneSkill(skill)) {
            const files = await workspace.skillResources.readSkillFiles(skill, {
              allowMissingRoot: false,
            });
            const instructions = files?.find((file) => file.path === path.basename(skill.filePath));
            signal?.throwIfAborted();
            params.assertCurrent?.();
            if (!instructions) {
              throw new Error(SKILL_READ_UNAVAILABLE_MESSAGE);
            }
            return Buffer.from(instructions.content, instructions.encoding ?? "utf8").toString(
              "utf8",
            );
          }
          const content = await workspace.skillResources.readInstructions(skill.filePath, {
            signal,
          });
          params.assertCurrent?.();
          return content;
        };
      }
      const localFile =
        !sandbox?.enabled &&
        !reader &&
        fileHost !== "workspace" &&
        (fileHost === "gateway" || !workspace?.loadSkills) &&
        path.isAbsolute(skill.filePath);
      if (!reader && isStandaloneSkill(skill)) {
        const readRoot =
          localFile && skill.resourceRootIdentity
            ? prepareSkillReadRoot(path.dirname(skill.filePath), skill.resourceRootIdentity)
            : undefined;
        const hardlinks =
          readRoot &&
          !("error" in readRoot.identity) &&
          allowsShippedSkillHardlinks(skill, readRoot.identity.realPath)
            ? "allow"
            : "reject";
        const prepareRead = async (signal?: AbortSignal) => {
          signal?.throwIfAborted();
          assertCurrent();
          if (!readRoot) {
            throw new Error(SKILL_READ_UNAVAILABLE_MESSAGE);
          }
          return await openSkillReadRoot(readRoot);
        };
        reader = async ({ signal }) => {
          const root = await prepareRead(signal);
          const { buffer } = await root.read(path.basename(skill.filePath), {
            symlinks: "reject",
            hardlinks,
            maxBytes: promptListed.has(skill.name) ? undefined : MAX_SKILL_INSTRUCTION_BYTES,
          });
          signal?.throwIfAborted();
          assertCurrent();
          return buffer.toString("utf8");
        };
        readSearchContent = async (maxBytes, signal) => {
          const root = await prepareRead(signal);
          const opened = await root.open(path.basename(skill.filePath), {
            symlinks: "reject",
            hardlinks,
          });
          try {
            const buffer = Buffer.alloc(maxBytes + 1);
            const count = await readFileWindowFully(opened.handle, buffer, 0, { signal });
            signal?.throwIfAborted();
            assertCurrent();
            const truncated = count > maxBytes;
            return {
              content: new TextDecoder().decode(buffer.subarray(0, Math.min(count, maxBytes)), {
                stream: truncated,
              }),
              truncated,
            };
          } finally {
            await opened.handle.close();
          }
        };
      }
      const resourceRoot =
        localFile && !isStandaloneSkill(skill)
          ? prepareSkillResourceRoot(path.dirname(skill.filePath), skill.resourceRootIdentity)
          : undefined;
      void resourceRoot?.catch(() => undefined);
      const contentHash =
        sandbox?.enabled && typeof deliveredContent === "string"
          ? resource?.contentHash
          : skill.contentHash;
      return {
        instructionDelivery: params.instructionDelivery,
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
