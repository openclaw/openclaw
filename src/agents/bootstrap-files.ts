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
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
  resolveSessionAgentId,
} from "./agent-scope.js";
import type { BootstrapContextRunKind } from "./bootstrap-mode.js";
import {
  buildBootstrapContextForFiles,
  resolveBootstrapFileLimits,
  type BootstrapProfileBudget,
} from "./embedded-agent-helpers/bootstrap.js";
import type { EmbeddedContextFile } from "./embedded-agent-helpers/context-file.js";
import type { AgentRunSessionTarget } from "./run-session-target.types.js";
import { getAgentWorkspaceAccess } from "./workspace-access.js";
import {
  resolveWorkspaceBootstrapPath,
  WORKSPACE_BOOTSTRAP_FILENAMES,
} from "./workspace-bootstrap-policy.js";
import { loadPersonalUserBootstrapFile } from "./workspace-personal-bootstrap.js";
import { isFileMemoryStarter, loadOptionalWorkspaceTemplate } from "./workspace-template-load.js";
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

type BootstrapFileResolutionParams = {
  profileBudget?: BootstrapProfileBudget;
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

type BootstrapHookApplication = "none" | "registered" | { projected: WorkspaceBootstrapFile[] };

export async function resolveBootstrapFilesForPreparation(
  params: BootstrapFileResolutionParams,
): Promise<WorkspaceBootstrapFile[]> {
  return resolveBootstrapFiles({ ...params, readOnlyState: true }, "none");
}

export async function resolveBootstrapFilesForRun(
  params: BootstrapFileResolutionParams,
): Promise<WorkspaceBootstrapFile[]> {
  const bootstrapFiles = await resolveBootstrapFiles(params, "registered");
  const executionWorkspaceDir =
    params.executionWorkspaceDir && resolveUserPath(params.executionWorkspaceDir);
  if (executionWorkspaceDir && executionWorkspaceDir !== resolveUserPath(params.workspaceDir)) {
    const executionAgentsPath = path.join(executionWorkspaceDir, DEFAULT_AGENTS_FILENAME);
    for (const file of await resolveBootstrapFiles(
      {
        ...params,
        workspaceDir: executionWorkspaceDir,
        bootstrapUserProfileId: undefined,
        profileBudget: undefined,
      },
      "registered",
    )) {
      if (
        file.name === DEFAULT_AGENTS_FILENAME &&
        !file.missing &&
        path.resolve(file.path) === executionAgentsPath
      ) {
        file.origin = { kind: "execution-project", rootPath: executionWorkspaceDir };
        // A bootstrap hook can already have loaded this project's instructions.
        // Keep its budget position but use the execution workspace's copy and origin.
        const existing = bootstrapFiles.findIndex((entry) => entry.path === executionAgentsPath);
        if (existing === -1) {
          bootstrapFiles.push(file);
        } else {
          bootstrapFiles[existing] = file;
        }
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
  const bootstrapFiles = params.contextMode === "lightweight" ? [] : sessionFiles;

  // Hooks can restore a lightweight slot, replace its object or mutate it in place.
  // Snapshot eligible sources before exposing them to hooks.
  const slots = sessionFiles.map((source) => ({
    source,
    path: source.path,
    name: source.name,
    origin: source.origin && { ...source.origin },
  }));
  const byPath = new Map(slots.map((slot) => [slot.path, slot]));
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
    let resolvedPath = resolveWorkspaceBootstrapPath(workspaceRoot, pathValue);
    let slot = byPath.get(resolvedPath);
    if (!slot && params.profileBudget) {
      // Check the loader's source identity before spreading the object. A directory
      // alias must share the root file's slot, but nested files keep their own paths.
      const alias = slots.find(
        (candidate) =>
          candidate.origin?.kind === "agent-workspace" &&
          workspaceFilesShareSourceIdentity(file, candidate.source),
      );
      const defaults = alias && resolveBootstrapFileLimits(params).profileBudget?.defaults;
      if (alias && defaults && Object.hasOwn(defaults.files, alias.name)) {
        slot = alias;
        resolvedPath = alias.path;
      }
    }
    const dedupeKey = path.normalize(path.relative(workspaceRoot, resolvedPath));
    if (seenPaths.has(dedupeKey)) {
      continue;
    }
    seenPaths.add(dedupeKey);
    const projected = { ...file, path: resolvedPath };
    if (slot?.origin) {
      projected.origin = slot.origin;
    }
    if (file.content && isFileMemoryStarter(file.name, file.content)) {
      projected.content = (await loadOptionalWorkspaceTemplate(file.name)) ?? file.content;
    }
    sanitized.push(projected);
  }
  return sanitized;
}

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
