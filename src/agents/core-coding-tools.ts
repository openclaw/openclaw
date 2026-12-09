import { readdir } from "node:fs/promises";
import path from "node:path";
import { root as fsRoot } from "../infra/fs-safe.js";
import { canAccess } from "../infra/path-existence.js";
import { resolveSkillFileHost } from "../skills/skill-file-host.js";
import type { SkillSnapshot } from "../skills/types.js";
import {
  resolveSkillReadPath,
  resolveWorkspaceSkillSourcePath,
} from "../skills/workspace-skill-read-path.js";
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
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import type { ProcessToolDefaults } from "./bash-tools.process.js";
import type { HostFileMutationPreparer } from "./host-file-write.js";
import type { ImageSanitizationLimits } from "./image-sanitization.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { createLazyProcessTool } from "./lazy-process-tool.js";
import type { MemoryWriteProvenanceObserver } from "./memory-write-provenance.js";
import { relativePathInsideSandboxRoot, resolvePathFromInput } from "./path-policy.js";
import {
  filterConcealedDirectoryEntries,
  type ResolvedPathScopePolicy,
} from "./path-scope-policy.js";
import {
  refuseCoveredPath,
  toHostScopePath,
  wrapToolWithPathScopeGuard,
} from "./path-scope-tool-guard.js";
import { buildSandboxFsMounts } from "./sandbox/fs-paths.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./sandbox/host-paths.js";
import type { SandboxContext } from "./sandbox/types.js";
import { resolveReadOnlyWorkspaceSkillMounts } from "./sandbox/workspace-mounts.js";
import { createLsTool, type LsOperations } from "./sessions/tools/ls.js";
import { resolveOwnSpillFile, type SpillOwner } from "./sessions/tools/private-temp-file.js";
import { createReadTool } from "./sessions/tools/read.js";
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

function resolveSkillReadRoots(skills?: SkillSnapshot["resolvedSkills"]): string[] | undefined {
  const roots = new Set<string>();
  for (const skill of skills ?? []) {
    if (resolveSkillFileHost(skill) === "workspace") {
      continue;
    }
    const baseDir = typeof skill.baseDir === "string" ? skill.baseDir.trim() : "";
    const filePath = typeof skill.filePath === "string" ? skill.filePath.trim() : "";
    const root = baseDir || (filePath ? path.dirname(filePath) : "");
    if (!root || !path.isAbsolute(root)) {
      continue;
    }
    roots.add(path.resolve(root));
  }
  return roots.size > 0 ? Array.from(roots) : undefined;
}

/** Route only selected workspace Skills; their paths never name Gateway files. */
function wrapWorkspaceSkillRead(
  localRead: AnyAgentTool<ReadToolDetails>,
  skills: SkillSnapshot["resolvedSkills"],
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
  /** Keep participant access within this root, except exact-session attachment reads. */
  strictWorkspaceRoot?: boolean;
  readOnly: boolean;
  sandbox?: SandboxContext;
  skillsSnapshot?: SkillSnapshot;
  skillReadResources?: SkillSnapshot["resolvedSkills"];
  skillInstructionPaths?: readonly string[];
  skillInstructionDeliveryCache?: SkillInstructionDeliveryCache;
  modelContextWindowTokens?: number;
  imageSanitization?: ImageSanitizationLimits;
  modelHasVision?: boolean;
  memoryWriteProvenance?: MemoryWriteProvenanceObserver;
  /** Per-model path visibility rules; every filesystem tool refuses covered paths through the guard. */
  pathScopePolicy?: ResolvedPathScopePolicy;
  prepareHostFileMutation?: HostFileMutationPreparer;
  applyPatchEnabled: boolean;
  applyPatchWorkspaceOnly: boolean;
  applyPatchContainmentSource?: ApplyPatchContainmentSource;
  execDefaults: ExecToolDefaults;
  processDefaults: ProcessToolDefaults;
  recordToolPrepStage?: (name: string) => void;
};

/** Directory entries for a run that configured no workspace boundary of its own. */
async function defaultReadDirectoryEntries(filePath: string) {
  return (await readdir(filePath, { withFileTypes: true })).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
  }));
}

/** Materialize only the core file and shell families selected by the runtime owner. */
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

  const skillReadResources = options.strictWorkspaceRoot
    ? undefined
    : (options.skillReadResources ?? options.skillsSnapshot?.resolvedSkills);
  const skillReadRoots = sandboxRoot ? undefined : resolveSkillReadRoots(skillReadResources);
  const attachmentReadRoot = !sandboxRoot ? options.attachmentReadRoot : undefined;
  const hostReadRoots = [
    ...(skillReadRoots ?? []),
    ...(attachmentReadRoot ? [attachmentReadRoot] : []),
  ];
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

  // Older external SDK bridges predate pathMappings. Only absence selects
  // their reconstructed admission; a supplied empty table is authoritative.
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
  // Declared mount read exceptions do not grant writes or enumeration outside
  // the container workspace. Both sets reuse the same effective selection.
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
                ...(options.pathScopePolicy ? { pathScopePolicy: options.pathScopePolicy } : {}),
              }
            : {
                resolutionCwd: options.codingRoot,
                containmentSource: options.applyPatchContainmentSource,
                normalizeGuardedPathParams: true,
                allowLinkedWorktrees: !options.strictWorkspaceRoot && tool.name !== "ls",
                ...(options.pathScopePolicy ? { pathScopePolicy: options.pathScopePolicy } : {}),
              },
        )
      : wrapToolWithPathScopeGuard(tool, {
          pathScopePolicy: options.pathScopePolicy,
          resolutionCwd: options.codingRoot,
          // A sandbox addresses container paths while the rules name host paths; the bridge is what
          // lets the guard compare the two namespaces instead of missing every rule.
          ...(sandboxFsBridge ? { bridge: sandboxFsBridge } : {}),
        });

  const base: AnyAgentTool[] = [];
  if (options.includeBaseCodingTools) {
    const readDirectory = sandboxFsBridge?.readDirectory?.bind(sandboxFsBridge);
    // Concealed entries are removed where the entries exist. Every listing route shares this
    // projection, so a directory path needs no filtering copy of its own.
    const concealEntries = <T extends { name: string }>(directoryPath: string, entries: T[]): T[] =>
      filterConcealedDirectoryEntries(options.pathScopePolicy, directoryPath, entries);
    const listingOperations: LsOperations | undefined = readDirectory
      ? {
          readDirectory: async (filePath, signal) =>
            concealEntries(
              // A sandbox lists container paths, but the rules are host paths, so the listing is
              // filtered through the same projection the guard uses — including a remote bridge
              // that reports no host path and only declares its mount table.
              sandboxFsBridge
                ? toHostScopePath(filePath, {
                    bridge: sandboxFsBridge,
                    resolutionCwd: sandbox?.containerWorkdir,
                  })
                : filePath,
              await readDirectory({ filePath, cwd: sandbox?.containerWorkdir, signal }),
            ),
        }
      : options.workspaceOnly && !sandbox
        ? {
            readDirectory: async (filePath) => {
              const root = await fsRoot(options.containmentRoot);
              return concealEntries(
                filePath,
                (
                  await root.list(path.relative(options.containmentRoot, filePath), {
                    withFileTypes: true,
                  })
                ).map(({ name, isDirectory }) => ({ name, isDirectory })),
              );
            },
          }
        : options.pathScopePolicy && options.pathScopePolicy.entries.length > 0
          ? {
              // A plain run still owns its own listing when rules exist, so concealment cannot be
              // skipped just because no workspace boundary was configured.
              readDirectory: async (filePath) =>
                concealEntries(filePath, await defaultReadDirectoryEntries(filePath)),
            }
          : undefined;
    if (!sandbox || readDirectory) {
      const ls = createLsTool(options.codingRoot, {
        operations: listingOperations,
        modelBudget: resolveToolResultBudget(options.modelContextWindowTokens),
      });
      // Skill-content read exceptions do not grant directory enumeration outside the workspace.
      const guardedLs = guardWorkspaceTool(ls);
      // Resolve the default directory before the guard as well as execution.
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
    const read = sandboxRoot
      ? createSandboxedReadTool({
          root: sandboxRoot,
          bridge: sandboxFsBridge!,
          modelContextWindowTokens: options.modelContextWindowTokens,
          imageSanitization: options.imageSanitization,
          modelHasVision: options.modelHasVision,
        })
      : createReadTool(options.codingRoot, {
          maxBytes: resolveAdaptiveReadMaxBytes(options),
          modelBudget: resolveToolResultBudget(options.modelContextWindowTokens),
          modelHasVision: options.modelHasVision,
          // The variant search and the "Did you mean" list run inside the read tool, so the rules
          // are admitted on the file it actually resolved rather than on the raw argument.
          ...(options.pathScopePolicy
            ? {
                assertAdmissible: (absolutePath: string) =>
                  refuseCoveredPath(options.pathScopePolicy, absolutePath),
              }
            : {}),
        });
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
                ...(options.pathScopePolicy ? { pathScopePolicy: options.pathScopePolicy } : {}),
              }
            : {
                additionalRoots: hostReadRoots.length > 0 ? hostReadRoots : undefined,
                containmentSource: options.applyPatchContainmentSource,
                allowLinkedWorktrees: !options.strictWorkspaceRoot,
                resolutionCwd: options.codingRoot,
                normalizeGuardedPathParams: true,
                ...(options.pathScopePolicy ? { pathScopePolicy: options.pathScopePolicy } : {}),
                ownFile: spillOwner
                  ? (filePath) => resolveOwnSpillFile(spillOwner, filePath)
                  : undefined,
              },
        )
      : read;
    // Relative read semantics (including optional daily journals) run before
    // the guard forwards its checked absolute path to the filesystem reader.
    const wrapped = sandboxRoot
      ? guarded
      : createOpenClawReadTool(guarded, {
          modelContextWindowTokens: options.modelContextWindowTokens,
          imageSanitization: options.imageSanitization,
          cwd: options.codingRoot,
        });
    base.push(
      bindAgentToolReplaySafety(
        wrapReadToolWithSkillContent(
          sandboxRoot ? wrapped : wrapWorkspaceSkillRead(wrapped, skillReadResources, options),
          skillReadResources?.map((skill) => ({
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
        ),
        "bounded-read",
      ),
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
      memoryWriteProvenance: options.memoryWriteProvenance,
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
        pathScopePolicy: options.pathScopePolicy,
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
        memoryWriteProvenance: options.memoryWriteProvenance,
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
          ? {
              containerName: sandbox.containerName,
              workspaceDir: sandbox.workspaceDir,
              containerWorkdir: sandbox.containerWorkdir,
              workdirValidation: sandbox.backend?.workdirValidation,
              validateWorkdir: sandbox.backend?.validateWorkdir?.bind(sandbox.backend),
              discardPreparedWorkdir: sandbox.backend?.discardPreparedWorkdir?.bind(
                sandbox.backend,
              ),
              workdirRoots: sandbox.backend?.workdirRoots,
              readOnlyWorkspaceSkillMounts,
              env: sandbox.backend?.env ?? sandbox.docker.env,
              prepareProcessCleanup: sandbox.backend?.prepareProcessCleanup?.bind(sandbox.backend),
              buildExecSpec: sandbox.backend?.buildExecSpec.bind(sandbox.backend),
              finalizeExec: sandbox.backend?.finalizeExec?.bind(sandbox.backend),
            }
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
