import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChatType } from "../channels/chat-type.js";
import { prepareSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.js";
import type { AgentContextInjection } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentBootstrapHookContext } from "../hooks/internal-hook-types.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { rememberBoundedKey } from "../infra/dedupe.js";
import { isMemoryOriginEligibleForAutomaticInjection } from "../memory-host-sdk/host/types.js";
import { classifyActiveMemoryWorkspacePaths } from "../plugins/memory-runtime.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { settleCurrentReadPreparations } from "../shared/current-read-authority.js";
import { resolveUserPath } from "../utils.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
  resolveSessionAgentId,
} from "./agent-scope.js";
import type { BootstrapContextRunKind } from "./bootstrap-mode.js";
import { buildBootstrapContextForFiles } from "./embedded-agent-helpers/bootstrap.js";
import type { EmbeddedContextFile } from "./embedded-agent-helpers/context-file.js";
import type { AgentRunSessionTarget } from "./run-session-target.types.js";
import { getAgentWorkspaceAccess } from "./workspace-access.js";
import {
  resolveWorkspaceBootstrapPath,
  WORKSPACE_BOOTSTRAP_FILENAMES,
} from "./workspace-bootstrap-policy.js";
import { loadPersonalUserBootstrapFile } from "./workspace-personal-bootstrap.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_USER_FILENAME,
  filterBootstrapFilesForSession,
  getWorkspaceFileSourceRelativePath,
  isWorkspaceSetupCompleted,
  loadWorkspaceBootstrapFiles,
  type WorkspaceBootstrapFile,
  workspaceFilesShareSourceIdentity,
} from "./workspace.js";

export type BootstrapContextMode = "full" | "lightweight";

const CONTINUATION_SCAN_MAX_RECORDS = 500;
export const FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE = "openclaw:bootstrap-context:full";
const BOOTSTRAP_WARNING_DEDUPE_LIMIT = 1024;
const seenBootstrapWarnings = new Set<string>();

/** Resolves the effective bootstrap injection mode for a session agent. */
export function resolveContextInjectionMode(
  config?: OpenClawConfig,
  agentId?: string | null,
): AgentContextInjection {
  const agentMode =
    config && agentId ? resolveAgentConfig(config, agentId)?.contextInjection : undefined;
  if (agentMode === "always" || agentMode === "continuation-skip" || agentMode === "never") {
    return agentMode;
  }
  return config?.agents?.defaults?.contextInjection ?? "always";
}

/** Checks the active SQLite transcript branch for a valid full-bootstrap marker. */
export async function hasCompletedBootstrapTurn(
  sessionTarget?: AgentRunSessionTarget,
): Promise<boolean> {
  const { agentId, sessionId, sessionKey, storePath } = sessionTarget ?? {};
  if (!agentId || !sessionId || !sessionKey || !storePath) {
    return false;
  }
  try {
    const reader = prepareSessionTranscriptHydration({ agentId, sessionId, sessionKey, storePath });
    const records = await reader.readRecentActiveEvents(CONTINUATION_SCAN_MAX_RECORDS);
    reader.assertCurrent();
    for (const entry of records.toReversed()) {
      const record = entry as { type?: string; customType?: string } | null | undefined;
      // Context before compaction/reset is not reusable on the active branch.
      if (record?.type === "compaction" || record?.type === "reset") {
        return false;
      }
      if (record?.type === "custom" && record.customType === FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Builds a session-scoped warning sink that dedupes repeated bootstrap warnings. */
export function makeBootstrapWarn(params: {
  sessionLabel: string;
  workspaceDir?: string;
  warn?: (message: string) => void;
}): ((message: string, dedupeKey?: string) => void) | undefined {
  const warn = params.warn;
  if (!warn) {
    return undefined;
  }
  const workspacePrefix = params.workspaceDir ?? "";
  return (message: string, dedupeKey?: string) => {
    // Keep distinct workspace/session/message problems independently visible.
    const key = dedupeKey ?? `${workspacePrefix}\u0000${params.sessionLabel}\u0000${message}`;
    if (!rememberBoundedKey(seenBootstrapWarnings, key, BOOTSTRAP_WARNING_DEDUPE_LIMIT)) {
      return;
    }
    warn(`${message} (sessionKey=${params.sessionLabel})`);
  };
}

function filterCompletedWorkspaceBootstrapFile(
  files: WorkspaceBootstrapFile[],
  setupCompleted: boolean,
  workspaceDir: string,
): WorkspaceBootstrapFile[] {
  if (!setupCompleted) {
    return files;
  }
  const workspaceRoot = resolveUserPath(workspaceDir);
  const rootBootstrapPath = path.join(workspaceRoot, DEFAULT_BOOTSTRAP_FILENAME);
  return files.filter((file) => {
    if (file.name !== DEFAULT_BOOTSTRAP_FILENAME) {
      return true;
    }
    const pathValue = normalizeOptionalString(file.path);
    if (!pathValue) {
      return true;
    }
    const resolvedPath = resolveWorkspaceBootstrapPath(workspaceRoot, pathValue);
    return resolvedPath !== rootBootstrapPath;
  });
}

async function isWorkspaceSetupCompletedForContext(
  workspaceDir: string,
  readOnlyState = false,
): Promise<boolean> {
  try {
    return await isWorkspaceSetupCompleted(workspaceDir, readOnlyState ? { readOnly: true } : {});
  } catch {
    return false;
  }
}

async function resolveIneligibleAutomaticMemoryFiles(params: {
  files: WorkspaceBootstrapFile[];
  workspaceDir: string;
  config?: OpenClawConfig;
  agentId?: string;
  warn?: (message: string) => void;
}): Promise<WorkspaceBootstrapFile[]> {
  const candidates = params.files.filter(
    (file) =>
      !file.missing &&
      (file.name === DEFAULT_MEMORY_FILENAME || file.name === DEFAULT_USER_FILENAME),
  );
  if (candidates.length === 0 || !params.config) {
    return [];
  }
  let agentId: string;
  try {
    agentId = params.agentId ?? resolveDefaultAgentId(params.config);
  } catch (error) {
    params.warn?.(`excluding automatic memory context: ${String(error)}`);
    return candidates;
  }
  const relativePaths = candidates.map((file) =>
    path.relative(resolveUserPath(params.workspaceDir), file.path).replaceAll(path.sep, "/"),
  );
  let classificationResult: Awaited<ReturnType<typeof classifyActiveMemoryWorkspacePaths>>;
  try {
    const access = getAgentWorkspaceAccess(params.workspaceDir);
    classificationResult = await classifyActiveMemoryWorkspacePaths({
      cfg: params.config,
      agentId,
      workspaceDir: params.workspaceDir,
      relativePaths,
      ...(access
        ? {
            readSources: candidates.map((file, index) => ({
              relativePath: relativePaths[index]!,
              canonicalRelativePath: getWorkspaceFileSourceRelativePath(file),
            })),
          }
        : {}),
    });
    if (access && getAgentWorkspaceAccess(params.workspaceDir) !== access) {
      throw new Error("Workspace access changed during memory classification");
    }
  } catch (error) {
    params.warn?.(`excluding automatic memory context: ${String(error)}`);
    return candidates;
  }
  if (classificationResult.status === "unavailable") {
    return [];
  }
  if (classificationResult.status === "unsupported") {
    params.warn?.(
      "excluding automatic memory context: selected memory runtime does not support provenance classification",
    );
    return candidates;
  }
  const origins = new Map(
    classificationResult.classifications.map((entry) => [entry.relativePath, entry.originClass]),
  );
  return candidates.filter((_file, index) => {
    const relativePath = relativePaths[index]!;
    const originClass = origins.get(relativePath);
    if (isMemoryOriginEligibleForAutomaticInjection(originClass)) {
      return false;
    }
    // Quarantine persists across turns: report each excluded file once per process.
    const warningKey = `memory-provenance-exclusion\u0000${resolveUserPath(params.workspaceDir)}\u0000${relativePath}\u0000${originClass ?? ""}`;
    if (
      params.warn &&
      rememberBoundedKey(seenBootstrapWarnings, warningKey, BOOTSTRAP_WARNING_DEDUPE_LIMIT)
    ) {
      params.warn(
        `excluding ${relativePath} from automatic memory context: memory provenance is ${originClass ?? "unclassified"}; run \`openclaw doctor\` for the last recorded write`,
      );
    }
    return true;
  });
}

/** Resolves hook-adjusted, session-filtered bootstrap files for a run. */
type BootstrapFileResolutionParams = {
  bootstrapUserProfileId?: string;
  workspaceDir: string;
  executionWorkspaceDir?: string;
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  chatType?: ChatType;
  agentId?: string;
  warn?: (message: string) => void;
  contextMode?: BootstrapContextMode;
  runKind?: BootstrapContextRunKind;
  readOnlyState?: boolean;
};

// Diagnostics project declared files without executing registered hook handlers.
type BootstrapHookApplication = "none" | "registered" | { projected: WorkspaceBootstrapFile[] };

/**
 * Warns when bootstrap-named files sit in the agent's agentDir: bootstrap injection only
 * reads from the workspace directory, so those files are silently ignored — including
 * security rules an owner may believe are enforced. See issue #29387.
 */
async function warnIgnoredAgentDirBootstrapFiles(
  params: BootstrapFileResolutionParams,
): Promise<void> {
  const { config, workspaceDir, warn } = params;
  if (!config || !warn) {
    return;
  }
  try {
    const agentId = params.agentId ?? resolveDefaultAgentId(config);
    const agentDir = resolveAgentDir(config, agentId);
    const resolvedAgentDir = resolveUserPath(agentDir);
    const resolvedWorkspaceDir = resolveUserPath(workspaceDir);
    if (path.resolve(resolvedAgentDir) === path.resolve(resolvedWorkspaceDir)) {
      return;
    }
    try {
      // Directory aliases (symlinks, links) point at the same workspace the
      // bootstrap loader actually reads, so those files are not ignored.
      if ((await fs.realpath(resolvedAgentDir)) === (await fs.realpath(resolvedWorkspaceDir))) {
        return;
      }
    } catch {
      // realpath can fail for absent directories; fall through to the check below.
    }
    const ignored: string[] = [];
    for (const name of WORKSPACE_BOOTSTRAP_FILENAMES) {
      try {
        if ((await fs.stat(path.join(agentDir, name))).isFile()) {
          ignored.push(name);
        }
      } catch {
        // Absent or unreadable: only report files we can positively see.
      }
    }
    if (ignored.length === 0) {
      return;
    }
    warn(
      `bootstrap files found in agentDir (${agentDir}) are not loaded into the system prompt: ${ignored.join(", ")}. ` +
        `Bootstrap files are only read from the workspace directory (${workspaceDir}); ` +
        "move them to the workspace (or set this agent's workspace) to apply them.",
    );
  } catch {
    // A diagnostic must never break bootstrap resolution.
  }
}

/** Prepare the same bounded workspace facts without invoking run-owned bootstrap hooks. */
export async function resolveBootstrapFilesForPreparation(
  params: BootstrapFileResolutionParams,
): Promise<WorkspaceBootstrapFile[]> {
  await warnIgnoredAgentDirBootstrapFiles(params);
  return resolveBootstrapFiles({ ...params, readOnlyState: true }, "none");
}

export async function resolveBootstrapFilesForRun(
  params: BootstrapFileResolutionParams,
): Promise<WorkspaceBootstrapFile[]> {
  await warnIgnoredAgentDirBootstrapFiles(params);
  const bootstrapFiles = await resolveBootstrapFiles(params, "registered");
  const executionWorkspaceDir =
    params.executionWorkspaceDir && resolveUserPath(params.executionWorkspaceDir);
  if (executionWorkspaceDir && executionWorkspaceDir !== resolveUserPath(params.workspaceDir)) {
    const executionAgentsPath = path.join(executionWorkspaceDir, DEFAULT_AGENTS_FILENAME);
    // Execution projects contribute instructions, never agent identity or memory.
    // This pass keeps only the project's AGENTS.md, so it skips the personal file read.
    for (const file of await resolveBootstrapFiles(
      { ...params, workspaceDir: executionWorkspaceDir, bootstrapUserProfileId: undefined },
      "registered",
    )) {
      if (
        file.name === DEFAULT_AGENTS_FILENAME &&
        !file.missing &&
        path.resolve(file.path) === executionAgentsPath
      ) {
        file.origin = { kind: "execution-project", rootPath: executionWorkspaceDir };
        bootstrapFiles.push(file);
      }
    }
  }
  return bootstrapFiles;
}

async function resolveBootstrapFiles(
  params: BootstrapFileResolutionParams,
  hooks: BootstrapHookApplication,
): Promise<WorkspaceBootstrapFile[]> {
  const access = getAgentWorkspaceAccess(params.workspaceDir);
  // Personal instructions belong to the editor's configured agent workspace,
  // independently of the worktree that owns project bootstrap files.
  const personalWorkspaceDir = resolveUserPath(
    params.bootstrapUserProfileId && params.config
      ? resolveAgentWorkspaceDir(params.config, resolveSessionAgentId(params))
      : params.workspaceDir,
  );
  const personalAccess = getAgentWorkspaceAccess(personalWorkspaceDir);
  const sessionKey = params.sessionKey ?? params.sessionId;
  const session = {
    sessionKey,
    chatType: params.chatType,
    workspaceDir: params.workspaceDir,
  };
  const sessionAgentId =
    params.agentId ??
    (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : undefined);
  const configuredSharedUserDir =
    params.config && sessionAgentId
      ? resolveAgentConfig(params.config, sessionAgentId)?.sharedUserDir
      : undefined;
  const sharedUserDir = configuredSharedUserDir && resolveUserPath(configuredSharedUserDir);
  const [workspaceSetupCompleted, rawFiles, sharedUserFiles, personalFile] =
    await settleCurrentReadPreparations([
      isWorkspaceSetupCompletedForContext(params.workspaceDir, params.readOnlyState),
      loadWorkspaceBootstrapFiles(
        params.workspaceDir,
        sharedUserDir
          ? WORKSPACE_BOOTSTRAP_FILENAMES.filter((name) => name !== DEFAULT_USER_FILENAME)
          : undefined,
      ),
      sharedUserDir ? loadWorkspaceBootstrapFiles(sharedUserDir, [DEFAULT_USER_FILENAME]) : [],
      loadPersonalUserBootstrapFile(
        personalWorkspaceDir,
        params.bootstrapUserProfileId,
        params.warn,
      ),
    ] as const);
  for (const file of rawFiles) {
    file.origin = { kind: "agent-workspace", rootPath: resolveUserPath(params.workspaceDir) };
  }
  const sharedUserFile = sharedUserFiles[0];
  if (sharedUserFile) {
    // Operator-owned and outside the workspace, so memory provenance does not classify it.
    sharedUserFile.origin = { kind: "other", rootPath: sharedUserDir };
    const nextIndex = rawFiles.findIndex(
      (file) =>
        WORKSPACE_BOOTSTRAP_FILENAMES.indexOf(file.name) >
        WORKSPACE_BOOTSTRAP_FILENAMES.indexOf(DEFAULT_USER_FILENAME),
    );
    rawFiles.splice(nextIndex < 0 ? rawFiles.length : nextIndex, 0, sharedUserFile);
  } else if (sharedUserDir) {
    params.warn?.(`shared USER.md not found in ${sharedUserDir}`);
  }
  const userIndex = rawFiles.findIndex((file) => file.name === DEFAULT_USER_FILENAME);
  if (personalFile) {
    rawFiles.splice(userIndex < 0 ? rawFiles.length : userIndex + 1, 0, personalFile);
  }
  const ineligibleAutomaticMemoryFiles = await resolveIneligibleAutomaticMemoryFiles({
    files: rawFiles.filter(
      (file) =>
        file !== sharedUserFile &&
        !(file === personalFile && personalWorkspaceDir !== resolveUserPath(params.workspaceDir)),
    ),
    workspaceDir: params.workspaceDir,
    config: params.config,
    agentId: params.agentId,
    warn: params.warn,
  });
  if (personalFile && personalWorkspaceDir !== resolveUserPath(params.workspaceDir)) {
    ineligibleAutomaticMemoryFiles.push(
      ...(await resolveIneligibleAutomaticMemoryFiles({
        files: [personalFile],
        workspaceDir: personalWorkspaceDir,
        config: params.config,
        agentId: params.agentId,
        warn: params.warn,
      })),
    );
  }
  const rootMemoryFile = rawFiles.find(
    (file) => file.name === DEFAULT_MEMORY_FILENAME && !file.missing,
  );
  const protectedRootMemoryFile =
    rootMemoryFile && filterBootstrapFilesForSession([rootMemoryFile], session).length === 0
      ? rootMemoryFile
      : undefined;
  const protectedFiles = [
    ...(protectedRootMemoryFile ? [protectedRootMemoryFile] : []),
    ...ineligibleAutomaticMemoryFiles,
  ];
  const sessionFiles = filterCompletedWorkspaceBootstrapFile(
    filterBootstrapFilesForSession(rawFiles, session).filter(
      (file) =>
        !ineligibleAutomaticMemoryFiles.some((ineligible) =>
          workspaceFilesShareSourceIdentity(file, ineligible),
        ),
    ),
    workspaceSetupCompleted,
    params.workspaceDir,
  );
  // Lightweight runs omit bootstrap context.
  const bootstrapFiles = params.contextMode === "lightweight" ? [] : sessionFiles;

  let hooked = bootstrapFiles;
  if (hooks === "registered") {
    const hookSessionKey = params.sessionKey ?? params.sessionId ?? "unknown";
    const context: AgentBootstrapHookContext = {
      workspaceDir: params.workspaceDir,
      bootstrapFiles,
      cfg: params.config,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId: sessionAgentId,
    };
    const event = createInternalHookEvent("agent", "bootstrap", hookSessionKey, context);
    await triggerInternalHook(event);
    // SAFETY: This agent:bootstrap event uses the context contract supplied above.
    const updated = (event.context as AgentBootstrapHookContext).bootstrapFiles;
    hooked = Array.isArray(updated) ? updated : bootstrapFiles;
  }
  const updated = typeof hooks === "object" ? [...hooked, ...hooks.projected] : hooked;
  const sessionFiltered = filterBootstrapFilesForSession(updated, session);
  // Hooks can relabel or alias loader-produced records. Reapply lexical/session
  // policy first, then enforce protected sources captured by the pinned opens.
  const afterHooks =
    protectedFiles.length === 0
      ? sessionFiltered
      : sessionFiltered.filter(
          (file) =>
            !protectedFiles.some((protectedFile) => {
              if (workspaceFilesShareSourceIdentity(file, protectedFile)) {
                return true;
              }
              const filePath = normalizeOptionalString(file.path);
              const protectedPath = normalizeOptionalString(protectedFile.path);
              return Boolean(
                filePath && protectedPath && path.resolve(filePath) === path.resolve(protectedPath),
              );
            }),
        );
  const filteredUpdated = filterCompletedWorkspaceBootstrapFile(
    afterHooks,
    workspaceSetupCompleted,
    params.workspaceDir,
  );
  if (
    getAgentWorkspaceAccess(params.workspaceDir) !== access ||
    getAgentWorkspaceAccess(personalWorkspaceDir) !== personalAccess
  ) {
    throw new Error("Workspace access changed while preparing bootstrap context");
  }
  const { workspaceDir, warn } = params;
  const workspaceRoot = resolveUserPath(workspaceDir);
  const seenPaths = new Set<string>();
  const sanitized: WorkspaceBootstrapFile[] = [];
  for (const file of filteredUpdated) {
    const pathValue = normalizeOptionalString(file.path) ?? "";
    if (!pathValue) {
      warn?.(
        `skipping bootstrap file "${file.name}" — missing or invalid "path" field (hook may have used "filePath" instead)`,
      );
      continue;
    }
    const resolvedPath = resolveWorkspaceBootstrapPath(workspaceRoot, pathValue);
    const dedupeKey = path.normalize(path.relative(workspaceRoot, resolvedPath));
    if (seenPaths.has(dedupeKey)) {
      continue;
    }
    seenPaths.add(dedupeKey);
    sanitized.push({ ...file, path: resolvedPath });
  }
  return sanitized;
}

/** Resolves both raw bootstrap metadata and bounded context files for a run. */
export async function resolveBootstrapContextForRun(
  params: BootstrapFileResolutionParams,
): Promise<{
  bootstrapFiles: WorkspaceBootstrapFile[];
  contextFiles: EmbeddedContextFile[];
}> {
  const bootstrapFiles = await resolveBootstrapFilesForRun(params);
  const contextFiles = buildBootstrapContextForFiles(bootstrapFiles, params);
  return { bootstrapFiles, contextFiles };
}

/** Applies declared additions through the normal bootstrap filters and budgets. */
export async function resolveBootstrapContextWithProjectedHookFiles(
  params: Pick<BootstrapFileResolutionParams, "workspaceDir" | "config" | "agentId">,
  projected: WorkspaceBootstrapFile[],
): ReturnType<typeof resolveBootstrapContextForRun> {
  const bootstrapFiles = await resolveBootstrapFiles(
    { ...params, readOnlyState: true },
    { projected },
  );
  const contextFiles = buildBootstrapContextForFiles(bootstrapFiles, params);
  return { bootstrapFiles, contextFiles };
}
