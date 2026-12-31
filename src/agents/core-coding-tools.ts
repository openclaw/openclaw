import path from "node:path";
import { maxBytesForKind } from "@openclaw/media-core/constants";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { root as fsRoot } from "../infra/fs-safe.js";
import { canAccess } from "../infra/path-existence.js";
import { createSkillReadPathResolver } from "../skills/runtime/resource-root.js";
import {
  resolvePromptSkillReadRoots,
  type SkillReadResources,
} from "../skills/runtime/skill-read-index.js";
import { resolveSkillFileHost } from "../skills/skill-file-host.js";
import type { SkillSnapshot } from "../skills/types.js";
import {
  resolveSkillReadPath,
  resolveWorkspaceSkillSourcePath,
} from "../skills/workspace-skill-read-path.js";
import { bindAgentToolAvailability } from "./agent-tool-availability.js";
import {
  bindAgentToolActionDescriptor,
  type AgentToolActionDescriptor,
} from "./agent-tool-metadata.js";
import { getToolParamsRecord, normalizeFileToolPathParam } from "./agent-tools.params.js";
import {
  createHostWorkspaceEditTool,
  createHostWorkspaceWriteTool,
  createOpenClawReadTool,
  createSandboxedEditTool,
  createSandboxedReadTool,
  createSandboxedWriteTool,
  resolveAdaptiveReadMaxBytes,
  type SkillInstructionDeliveryCache,
  wrapReadToolWithSkillContent,
  wrapToolWorkspaceRootGuardWithOptions,
  wrapSandboxFileToolPath,
} from "./agent-tools.read.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import type { ApplyPatchContainmentSource } from "./apply-patch-containment-hint.js";
import { createApplyPatchTool } from "./apply-patch.js";
import type { RunnerExecToolDefaults } from "./bash-tools.exec-types.js";
import type { ProcessToolDefaults } from "./bash-tools.process.js";
import { createBashSandboxConfig } from "./bash-tools.shared.js";
import type { HostFileMutationPreparer } from "./host-file-write.js";
import type { ImageSanitizationLimits } from "./image-sanitization.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { createLazyProcessTool } from "./lazy-process-tool.js";
import { relativePathInsideSandboxRoot, resolvePathFromInput } from "./path-policy.js";
import { resolveSandboxedBridgeMediaPath } from "./sandbox-media-paths.js";
import { buildSandboxFsMounts } from "./sandbox/fs-paths.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./sandbox/host-paths.js";
import type { SandboxContext } from "./sandbox/types.js";
import { resolveReadOnlyWorkspaceSkillMounts } from "./sandbox/workspace-mounts.js";
import { createLsTool, type LsOperations } from "./sessions/tools/ls.js";
import {
  readOwnSpillExpiry,
  resolveOwnSpillFile,
  type SpillOwner,
} from "./sessions/tools/private-temp-file.js";
import { createReadTool, createSkillRootReadTool } from "./sessions/tools/read.js";
import type { ReadToolDetails } from "./sessions/tools/tool-contracts.js";
import { SANDBOX_SUBAGENT_ATTACHMENTS_MOUNT } from "./subagents/subagent-attachment-paths.js";
import { bindAgentToolReplaySafety } from "./tool-replay-safety.js";
import { resolveToolResultBudget } from "./tool-result-limits.js";
import { getAgentWorkspaceAccess, WorkspaceAccessUnavailableError } from "./workspace-access.js";

const filesystemAction: AgentToolActionDescriptor = Object.freeze({
  family: "data",
  operation: "filesystem",
});
const processAction: AgentToolActionDescriptor = Object.freeze({
  family: "tool",
  operation: "process",
});

function wrapWorkspaceSkillRead(
  localRead: AnyAgentTool<ReadToolDetails>,
  skills: SkillReadResources["skills"] | undefined,
  options: CoreCodingToolsOptions,
): AnyAgentTool<ReadToolDetails> {
  const remoteSkills = skills?.filter((skill) => resolveSkillFileHost(skill) === "workspace") ?? [];
  const localSkills = skills?.filter((skill) => resolveSkillFileHost(skill) !== "workspace") ?? [];
  if (remoteSkills.length === 0) {
    return localRead;
  }
  const access = getAgentWorkspaceAccess(
    options.skillsSnapshot?.skillRoots?.agentWorkspaceDir ?? options.codingRoot,
    "loadSkills",
  );
  const reader = access?.loadSkills ? access.skillResources : undefined;
  return {
    ...localRead,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const record = getToolParamsRecord(params);
      const input = record?.path ?? record?.file_path;
      const requestedPath =
        typeof input === "string" ? normalizeFileToolPathParam(input) : undefined;
      const virtualMatch = requestedPath
        ? remoteSkills
            .map((skill) => ({
              skill,
              sourcePath: resolveWorkspaceSkillSourcePath(skill, requestedPath),
            }))
            .find((candidate) => candidate.sourcePath !== undefined)
        : undefined;
      const physicalPath =
        requestedPath && !virtualMatch
          ? resolvePathFromInput(requestedPath, options.codingRoot)
          : undefined;
      const physicalMatches = physicalPath
        ? remoteSkills.filter(
            (candidate) => relativePathInsideSandboxRoot(candidate.baseDir, physicalPath) !== null,
          )
        : [];
      const physicalMatch =
        physicalMatches.length === 1 &&
        physicalPath &&
        !(await canAccess(physicalPath)) &&
        !localSkills.some(
          (candidate) => relativePathInsideSandboxRoot(candidate.baseDir, physicalPath) !== null,
        )
          ? physicalMatches[0]
          : undefined;
      const skill = virtualMatch?.skill ?? physicalMatch;
      const sourcePath = virtualMatch?.sourcePath ?? (physicalMatch ? physicalPath : undefined);
      if (!skill || !sourcePath) {
        return localRead.execute(toolCallId, params, signal, onUpdate);
      }
      if (!reader) {
        throw new WorkspaceAccessUnavailableError(
          "Remote workspace Skill resources are unavailable.",
        );
      }
      const active = AbortSignal.any(
        [signal, options.abortSignal].filter((value): value is AbortSignal => Boolean(value)),
      );
      const remoteRead = createReadTool(options.codingRoot, {
        maxBytes: resolveAdaptiveReadMaxBytes(options),
        modelBudget: resolveToolResultBudget(options.modelContextWindowTokens),
        modelHasVision: options.modelHasVision,
        operations: {
          resolvePath: () => sourcePath,
          resolveQueueKey: (filePath) => `workspace-skill:${filePath}`,
          access: async () => active.throwIfAborted(),
          readFile: async () => {
            active.throwIfAborted();
            if (sourcePath === skill.filePath) {
              return Buffer.from(await reader.readInstructions(skill.filePath, { signal: active }));
            }
            const { prepareSkillBundle } = await import("../skills/library/bundle.js");
            const files = await reader.readSkillFiles(skill, { allowMissingRoot: false });
            active.throwIfAborted();
            const relative = relativePathInsideSandboxRoot(skill.baseDir, sourcePath)!;
            const bundlePath =
              !skill.baseDir.startsWith("/") && path.win32.isAbsolute(skill.baseDir)
                ? relative.split("\\").join("/")
                : relative;
            const file =
              files && prepareSkillBundle(files).files.find((entry) => entry.path === bundlePath);
            if (!file) {
              throw Object.assign(new Error(`Skill file not found: ${sourcePath}`), {
                code: "ENOENT",
              });
            }
            return file.bytes;
          },
        },
      });
      return createOpenClawReadTool(remoteRead, {
        modelContextWindowTokens: options.modelContextWindowTokens,
        imageSanitization: options.imageSanitization,
        cwd: options.codingRoot,
      }).execute(toolCallId, { ...record, path: sourcePath }, active, onUpdate);
    },
  };
}

type CoreCodingToolsOptions = {
  abortSignal?: AbortSignal;
  spillOwner?: SpillOwner;
  attachmentReadRoot?: string;
  codingRoot: string;
  containmentRoot: string;
  includeBaseCodingTools: boolean;
  shellTools: "disabled" | "patch-only" | "full";
  workspaceOnly: boolean;
  strictWorkspaceRoot?: boolean;
  readOnly: boolean;
  sandbox?: SandboxContext;
  skillsSnapshot?: SkillSnapshot;
  skillReadResources?: SkillReadResources;
  skillInstructionPaths?: readonly string[];
  skillInstructionDeliveryCache?: SkillInstructionDeliveryCache;
  modelContextWindowTokens?: number;
  imageSanitization?: ImageSanitizationLimits;
  mediaMaxMb?: number;
  modelHasVision?: boolean;
  onReadAudio?: import("./sessions/tools/read.js").ReadToolOptions["onReadAudio"];
  prepareHostFileMutation?: HostFileMutationPreparer;
  applyPatchEnabled: boolean;
  applyPatchWorkspaceOnly: boolean;
  applyPatchContainmentSource?: ApplyPatchContainmentSource;
  execDefaults: RunnerExecToolDefaults;
  processDefaults: ProcessToolDefaults;
  recordToolPrepStage?: (name: string) => void;
};

export function createCoreCodingTools(options: CoreCodingToolsOptions): AnyAgentTool[] {
  const spillOwner = options.spillOwner;
  const sandbox = options.sandbox;
  const sandboxRoot = sandbox?.workspaceDir;
  const sandboxFsBridge = sandbox?.fsBridge;
  const allowWorkspaceWrites = sandbox?.workspaceAccess !== "ro";
  if (
    sandboxRoot &&
    !sandboxFsBridge &&
    (options.includeBaseCodingTools || options.shellTools !== "disabled")
  ) {
    throw new Error("Sandbox filesystem bridge is unavailable.");
  }

  const skills = options.strictWorkspaceRoot
    ? undefined
    : (options.skillReadResources?.skills ?? options.skillsSnapshot?.resolvedSkills);
  const skillReadRoots =
    sandboxRoot || options.strictWorkspaceRoot
      ? undefined
      : (options.skillReadResources?.hostRoots ??
        resolvePromptSkillReadRoots(options.skillsSnapshot));
  const resolveSelectedSkillRead =
    options.workspaceOnly && skillReadRoots?.length
      ? createSkillReadPathResolver(skillReadRoots, [options.codingRoot, options.containmentRoot])
      : () => undefined;
  const attachmentReadRoot = !sandboxRoot ? options.attachmentReadRoot : undefined;
  const skillReadRootPaths = skillReadRoots?.map((root) => root.directoryPath);
  const hostReadRoots = attachmentReadRoot
    ? [...(skillReadRootPaths ?? []), attachmentReadRoot]
    : skillReadRootPaths;
  const needsReadOnlyWorkspaceSkillMounts =
    options.shellTools !== "disabled" || (options.includeBaseCodingTools && options.workspaceOnly);
  const readOnlyWorkspaceSkillMounts =
    sandbox && needsReadOnlyWorkspaceSkillMounts
      ? (sandbox.fsPreparation?.readOnlyWorkspaceSkillMounts ??
        resolveReadOnlyWorkspaceSkillMounts({
          workspaceDir: sandbox.workspaceDir,
          agentWorkspaceDir: sandbox.agentWorkspaceDir,
          skillsWorkspaceDir: sandbox.skillsWorkspaceDir,
          workdir: sandbox.containerWorkdir,
          workspaceAccess: sandbox.workspaceAccess,
        }))
      : [];

  const sandboxFileMounts =
    sandbox &&
    ((options.includeBaseCodingTools && options.workspaceOnly) ||
      (options.shellTools !== "disabled" &&
        options.applyPatchEnabled &&
        options.applyPatchWorkspaceOnly))
      ? (sandboxFsBridge?.pathMappings ?? buildSandboxFsMounts(sandbox))
      : [];
  const sandboxWorkspaceMounts = sandbox
    ? sandboxFileMounts.filter(
        (mount) =>
          relativePathInsideSandboxRoot(sandbox.containerWorkdir, mount.containerRoot) !== null,
      )
    : [];
  const sandboxReadMounts = options.strictWorkspaceRoot
    ? sandboxFileMounts.filter(
        (mount) =>
          sandboxWorkspaceMounts.includes(mount) ||
          (mount.containerRoot === SANDBOX_SUBAGENT_ATTACHMENTS_MOUNT &&
            options.attachmentReadRoot !== undefined &&
            resolveSandboxHostPathViaExistingAncestor(mount.hostRoot) ===
              resolveSandboxHostPathViaExistingAncestor(options.attachmentReadRoot)),
      )
    : sandboxFileMounts;

  const guardWorkspaceTool = (tool: AnyAgentTool) =>
    options.workspaceOnly
      ? wrapToolWorkspaceRootGuardWithOptions(
          tool,
          sandboxRoot ?? options.containmentRoot,
          sandboxRoot
            ? {
                containerMounts: sandboxWorkspaceMounts,
                containerWorkdir: sandbox.containerWorkdir,
                bridge: sandboxFsBridge,
                normalizeGuardedPathParams: true,
              }
            : {
                resolutionCwd: options.codingRoot,
                containmentSource: options.applyPatchContainmentSource,
                normalizeGuardedPathParams: true,
                allowLinkedWorktrees: !options.strictWorkspaceRoot && tool.name !== "ls",
              },
        )
      : tool;

  const base: AnyAgentTool[] = [];
  if (options.includeBaseCodingTools) {
    const readDirectory = sandboxFsBridge?.readDirectory?.bind(sandboxFsBridge);
    const listingOperations: LsOperations | undefined = readDirectory
      ? {
          readDirectory: (filePath, signal) =>
            readDirectory({ filePath, cwd: sandbox?.containerWorkdir, signal }),
        }
      : options.workspaceOnly && !sandbox
        ? {
            readDirectory: async (filePath) => {
              const root = await fsRoot(options.containmentRoot);
              return (
                await root.list(path.relative(options.containmentRoot, filePath), {
                  withFileTypes: true,
                })
              ).map(({ name, isDirectory }) => ({ name, isDirectory }));
            },
          }
        : undefined;
    if (!sandbox || readDirectory) {
      const ls = createLsTool(options.codingRoot, {
        operations: listingOperations,
        modelBudget: resolveToolResultBudget(options.modelContextWindowTokens),
      });
      const guardedLs = guardWorkspaceTool(ls);
      base.push(
        bindAgentToolReplaySafety(
          sandboxRoot
            ? wrapSandboxFileToolPath(guardedLs, {
                root: sandboxRoot,
                bridge: sandboxFsBridge!,
                defaultPath: ".",
              })
            : guardedLs,
          "bounded-read",
        ),
      );
    }
    let viewerAvailable = false;
    const resolveImageViewerPath = async (
      filePath: string,
      buffer: Buffer,
      contentType: string,
    ) => {
      if (!viewerAvailable) {
        return undefined;
      }
      const mb = asPositiveFiniteNumber(options.mediaMaxMb);
      const override = mb === undefined ? undefined : Math.floor(mb * 1024 * 1024);
      const maxBytes = override ?? maxBytesForKind("image");
      if (buffer.length > maxBytes) {
        try {
          const media = await import("../media/web-media.js");
          if (buffer.length > media.resolveWebMediaSourceReadCap(override)) {
            return undefined;
          }
          await media.optimizeImageBufferForWebMedia({ buffer, contentType, maxBytes });
        } catch {
          return undefined;
        }
      }
      if (sandbox && sandboxFsBridge) {
        try {
          const root = sandbox.workspaceDir;
          const input = sandboxFsBridge.resolvePath({ filePath, cwd: root });
          const relative = relativePathInsideSandboxRoot(
            sandbox.containerWorkdir,
            input.containerPath,
          );
          if (relative === null || relative.startsWith("@")) {
            return undefined;
          }
          const { resolved } = await resolveSandboxedBridgeMediaPath({
            sandbox: { root, bridge: sandboxFsBridge, workspaceOnly: options.workspaceOnly },
            mediaPath: input.containerPath,
          });
          const viewer = sandboxFsBridge.resolvePath({ filePath: resolved, cwd: root });
          return viewer.hostPath === input.hostPath && viewer.containerPath === input.containerPath
            ? input.containerPath
            : undefined;
        } catch {
          return undefined;
        }
      }
      if (relativePathInsideSandboxRoot(options.containmentRoot, filePath) === null) {
        return undefined;
      }
      const relative = path.relative(options.codingRoot, filePath);
      return relative.startsWith("@") ? undefined : "./" + relative.split(path.sep).join("/");
    };
    const read = sandboxRoot
      ? createSandboxedReadTool({
          root: sandboxRoot,
          bridge: sandboxFsBridge!,
          modelContextWindowTokens: options.modelContextWindowTokens,
          imageSanitization: options.imageSanitization,
          modelHasVision: options.modelHasVision,
          resolveImageViewerPath,
          onReadAudio: options.onReadAudio,
        })
      : createSkillRootReadTool(
          options.codingRoot,
          {
            maxBytes: resolveAdaptiveReadMaxBytes(options),
            modelBudget: resolveToolResultBudget(options.modelContextWindowTokens),
            modelHasVision: options.modelHasVision,
            resolveImageViewerPath,
            onReadAudio: options.onReadAudio,
          },
          resolveSelectedSkillRead,
        );
    const guarded = options.workspaceOnly
      ? wrapToolWorkspaceRootGuardWithOptions(
          read,
          sandboxRoot ?? options.containmentRoot,
          sandboxRoot
            ? {
                containerMounts: sandboxReadMounts,
                containerWorkdir: sandbox.containerWorkdir,
                bridge: sandboxFsBridge,
                readPathValidation: "bridge",
              }
            : {
                additionalRoots: hostReadRoots,
                containmentSource: options.applyPatchContainmentSource,
                allowLinkedWorktrees: !options.strictWorkspaceRoot,
                resolutionCwd: options.codingRoot,
                normalizeGuardedPathParams: true,
                ownFile: spillOwner
                  ? async (filePath) => {
                      const expired = await readOwnSpillExpiry(spillOwner, filePath);
                      if (expired) {
                        throw new Error(expired);
                      }
                      return resolveOwnSpillFile(spillOwner, filePath);
                    }
                  : undefined,
              },
        )
      : read;
    const wrapped = sandboxRoot
      ? guarded
      : createOpenClawReadTool(guarded, {
          modelContextWindowTokens: options.modelContextWindowTokens,
          imageSanitization: options.imageSanitization,
          cwd: options.codingRoot,
        });
    const readWithSkills = wrapReadToolWithSkillContent(
      sandboxRoot ? wrapped : wrapWorkspaceSkillRead(wrapped, skills, options),
      skills?.map((skill) => ({
        filePath: resolveSkillReadPath(skill),
        readContent: skill.readContent,
      })),
      {
        modelContextWindowTokens: options.modelContextWindowTokens,
        imageSanitization: options.imageSanitization,
        cwd: options.codingRoot,
        containerWorkdir: sandbox?.containerWorkdir,
        instructionPaths: options.skillInstructionPaths,
        instructionDeliveryCache: options.skillInstructionDeliveryCache,
      },
    );
    base.push(
      bindAgentToolAvailability(bindAgentToolReplaySafety(readWithSkills, "bounded-read"), {
        prepare(_tool, callableTools) {
          viewerAvailable = callableTools.has("view_image");
        },
      }),
    );
    if (!options.readOnly && !sandboxRoot) {
      for (const createTool of [createHostWorkspaceEditTool, createHostWorkspaceWriteTool]) {
        const tool = createTool(options.codingRoot, options);
        base.push(guardWorkspaceTool(tool));
      }
    }
  }

  if (options.includeBaseCodingTools && !options.readOnly && sandboxRoot && allowWorkspaceWrites) {
    const toolOptions = {
      root: sandboxRoot,
      bridge: sandboxFsBridge!,
      abortSignal: options.abortSignal,
    };
    for (const createTool of [createSandboxedEditTool, createSandboxedWriteTool]) {
      const tool = createTool(toolOptions);
      base.push(guardWorkspaceTool(tool));
    }
  }
  options.recordToolPrepStage?.("base-coding-tools");

  const shell: AnyAgentTool[] = [];
  if (
    options.shellTools !== "disabled" &&
    options.applyPatchEnabled &&
    (!sandboxRoot || allowWorkspaceWrites)
  ) {
    shell.push(
      createApplyPatchTool({
        cwd: options.codingRoot,
        root: options.containmentRoot,
        sandbox:
          sandboxRoot && allowWorkspaceWrites
            ? {
                root: sandboxRoot,
                bridge: sandboxFsBridge!,
                workspaceMounts: sandboxWorkspaceMounts,
              }
            : undefined,
        workspaceOnly: options.applyPatchWorkspaceOnly,
        strictWorkspaceRoot: options.strictWorkspaceRoot,
        containmentSource: options.applyPatchContainmentSource,
        prepareHostFileMutation: options.prepareHostFileMutation,
        abortSignal: options.abortSignal,
      }),
    );
  }
  if (options.shellTools === "full") {
    shell.push(
      createLazyExecTool({
        ...options.execDefaults,
        scratchRoot: options.containmentRoot,
        participationRoot: options.execDefaults.participation ? options.containmentRoot : undefined,
        ...(sandbox?.required ? { sandboxRequired: true } : {}),
        cwd: options.codingRoot,
        sandbox: sandbox
          ? createBashSandboxConfig(sandbox, readOnlyWorkspaceSkillMounts)
          : undefined,
      }),
      createLazyProcessTool({
        ...options.processDefaults,
        ...(sandbox ? { sandboxContainerName: sandbox.containerName } : {}),
      }),
    );
  }
  options.recordToolPrepStage?.("shell-tools");

  base.forEach((tool) => bindAgentToolActionDescriptor(tool, filesystemAction));
  shell.forEach((tool) => bindAgentToolActionDescriptor(tool, processAction));
  return [...base, ...shell];
}
