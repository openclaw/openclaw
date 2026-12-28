import fs from "node:fs";
import { listAgentIds, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  type ExecPolicyOverrides,
  type ExecSessionDefaults,
  resolveNodeExecEligibilityAsync,
} from "../../agents/exec-defaults.js";
import { resolveNodeExecEligibilityLegacy } from "../../agents/exec-defaults.legacy.js";
import {
  getAgentWorkspaceAccess,
  isWorkspaceAccessUnavailableError,
} from "../../agents/workspace-access.js";
import { listReservedChatSlashCommandNames } from "../../auto-reply/commands-registry.data.js";
import { mergeSkillFilters } from "../../auto-reply/reply/skill-filter.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { dedupeByKey, indexFirstByKey } from "../../shared/dedupe-by-key.js";
import { resolveSessionSkillExecutionWorkspace } from "../loading/workspace-skill-roots.js";
import { prepareRemoteSkillConnections } from "../runtime/remote-skills.js";
import { getRemoteSkillEligibility } from "../runtime/remote.js";
import type { SkillCommandSpec } from "../types.js";
import { resolveEffectiveAgentSkillFilter } from "./agent-filter.js";
import {
  buildWorkspaceSkillCommandSpecs,
  prepareWorkspaceSkillCommandSpecs,
} from "./command-specs.js";
import { skillCommandCatalogKey } from "./skill-command-provenance.js";
export {
  expandExplicitSkillReferences,
  hasSkillReferenceCandidate,
  resolveSkillCommandInvocation,
} from "./chat-command-invocation.js";

type WorkspaceSkillCommandParams = {
  workspaceDir: string;
  cfg: OpenClawConfig;
  agentId?: string;
  skillFilter?: string[];
  sessionEntry?: ExecSessionDefaults &
    Pick<
      SessionEntry,
      | "skillLibrarySelections"
      | "skillsSnapshot"
      | "spawnedCwd"
      | "worktree"
      | "projectId"
      | "toolOverrides"
    >;
  sessionKey?: string;
  execOverrides?: ExecPolicyOverrides;
  includeAllowlistHidden?: boolean;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
};

function listPluginCommandNames(): Set<string> {
  const names = new Set<string>();
  for (const { command } of getPluginRegistryForContext()?.commands ?? []) {
    names.add(command.name);
    if (command.nativeNames?.default) {
      names.add(command.nativeNames.default);
    }
  }
  return names;
}

function resolveSkillCommandEligibility(
  nodeSkills: ReturnType<typeof resolveNodeExecEligibilityLegacy>,
) {
  return {
    nodeSkills,
    remote: getRemoteSkillEligibility({ advertiseExecNode: nodeSkills.canExec }),
  };
}

function resolveWorkspaceSkillCommandOptions(params: WorkspaceSkillCommandParams) {
  const execution =
    params.executionWorkspaceDir !== undefined
      ? {
          executionWorkspaceDir: params.executionWorkspaceDir,
          executionWorkspaceFileHost: params.executionWorkspaceFileHost,
        }
      : params.sessionEntry
        ? resolveSessionSkillExecutionWorkspace(params.sessionEntry, params.sessionEntry.spawnedCwd)
        : {};
  return {
    config: params.cfg,
    agentId: params.agentId,
    skillFilter: params.skillFilter,
    skillOverrides: params.sessionEntry?.toolOverrides?.skills,
    includeAllowlistHidden: params.includeAllowlistHidden,
    pluginMetadataSnapshot: params.pluginMetadataSnapshot,
    librarySelections: params.sessionEntry?.skillLibrarySelections,
    executionWorkspaceDir: execution.executionWorkspaceDir,
    executionWorkspaceFileHost: execution.executionWorkspaceFileHost,
  };
}

function hasRemoteWorkspace(workspaceDir: string): boolean {
  try {
    return Boolean(getAgentWorkspaceAccess(workspaceDir, "loadSkills")?.loadSkills);
  } catch (error) {
    if (isWorkspaceAccessUnavailableError(error)) {
      return true;
    }
    throw error;
  }
}

/** @deprecated Await prepareSkillCommandsForWorkspace; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function listSkillCommandsForWorkspace(
  params: WorkspaceSkillCommandParams,
): SkillCommandSpec[] {
  warnPluginSdkDeprecation({
    family: "skill-command-discovery",
    method: "listSkillCommandsForWorkspace",
    replacement: "prepareSkillCommandsForWorkspace",
  });
  return buildWorkspaceSkillCommandSpecs(params.workspaceDir, {
    ...resolveWorkspaceSkillCommandOptions(params),
    eligibility: resolveSkillCommandEligibility(resolveNodeExecEligibilityLegacy(params)),
    reservedNames: listReservedChatSlashCommandNames(),
    pluginCommandNames: listPluginCommandNames(),
    gatewayOnly: hasRemoteWorkspace(params.workspaceDir),
  });
}

export async function prepareSkillCommandsForWorkspace(
  params: WorkspaceSkillCommandParams,
  assertCurrent?: () => void,
): Promise<SkillCommandSpec[]> {
  assertCurrent?.();
  await prepareRemoteSkillConnections();
  assertCurrent?.();
  const nodeSkills = await resolveNodeExecEligibilityAsync(params);
  assertCurrent?.();
  const commands = await prepareWorkspaceSkillCommandSpecs(
    params.workspaceDir,
    {
      ...resolveWorkspaceSkillCommandOptions(params),
      eligibility: resolveSkillCommandEligibility(nodeSkills),
      reservedNames: listReservedChatSlashCommandNames(),
      pluginCommandNames: listPluginCommandNames(),
    },
    assertCurrent,
  );
  assertCurrent?.();
  return commands;
}

export async function prepareBundledSkillCommandForWorkspace(
  params: WorkspaceSkillCommandParams & { skillName: string },
): Promise<SkillCommandSpec | undefined> {
  await prepareRemoteSkillConnections();
  const nodeSkills = await resolveNodeExecEligibilityAsync(params);
  const commands = await prepareWorkspaceSkillCommandSpecs(params.workspaceDir, {
    ...resolveWorkspaceSkillCommandOptions(params),
    eligibility: resolveSkillCommandEligibility(nodeSkills),
    reservedNames: listReservedChatSlashCommandNames(),
    pluginCommandNames: listPluginCommandNames(),
    bundledSkillName: params.skillName,
  });
  return commands.find(
    (command) =>
      command.skillSource === "bundled" &&
      command.skillName.trim().toLowerCase() === params.skillName.trim().toLowerCase(),
  );
}

function mergeSkillCommandCatalogs(
  workspaces: SkillCommandSpec[][],
  collectReservedNames?: Set<string>,
): SkillCommandSpec[] {
  const candidates = workspaces.flatMap((commands) =>
    dedupeByKey(commands, skillCommandCatalogKey),
  );
  const shared = indexFirstByKey(candidates, (cmd) => cmd.name);
  for (const workspace of workspaces) {
    for (const cmd of workspace) {
      collectReservedNames?.add(cmd.name);
      const listed = shared.get(cmd.name);
      if (
        listed &&
        (listed.skillName !== cmd.skillName || listed.sourceFilePath !== cmd.sourceFilePath)
      ) {
        shared.delete(cmd.name);
      }
    }
  }
  return [...shared.values()].toSorted((left, right) =>
    left.skillName.localeCompare(right.skillName, "en"),
  );
}

type AgentSkillCommandParams = {
  cfg: OpenClawConfig;
  agentIds?: string[];
  collectReservedNames?: Set<string>;
  skillFilter?: string[];
  sessionEntry?: WorkspaceSkillCommandParams["sessionEntry"];
  sessionKey?: string;
  execOverrides?: ExecPolicyOverrides;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
};

function* resolveAgentSkillCommandWorkspaces(params: AgentSkillCommandParams, allowRemote = false) {
  const agentIds = params.agentIds ?? listAgentIds(params.cfg);
  const hasSingleAgentContext = agentIds.length === 1;
  const workspaceAgents: Array<{
    workspaceDir: string;
    params: WorkspaceSkillCommandParams;
    options: ReturnType<typeof resolveWorkspaceSkillCommandOptions>;
    libraryOnly: boolean;
    gatewayOnly: boolean;
  }> = [];
  for (const agentId of agentIds) {
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    const workspaceParams = {
      cfg: params.cfg,
      agentId,
      workspaceDir,
      skillFilter: mergeSkillFilters(
        params.skillFilter,
        resolveEffectiveAgentSkillFilter(params.cfg, agentId),
      ),
      ...(hasSingleAgentContext
        ? {
            sessionEntry: params.sessionEntry,
            sessionKey: params.sessionKey,
            execOverrides: params.execOverrides,
            executionWorkspaceDir: params.executionWorkspaceDir,
            executionWorkspaceFileHost: params.executionWorkspaceFileHost,
          }
        : {}),
    };
    const options = resolveWorkspaceSkillCommandOptions(workspaceParams);
    const remote = allowRemote
      ? Boolean(getAgentWorkspaceAccess(workspaceDir, "loadSkills")?.loadSkills)
      : hasRemoteWorkspace(workspaceDir);
    let libraryOnly = false;
    if (!remote && !options.executionWorkspaceDir) {
      try {
        fs.realpathSync(workspaceDir);
      } catch {
        if (!options.librarySelections?.length) {
          logVerbose(`Skipping agent "${agentId}": cannot resolve workspace: ${workspaceDir}`);
          continue;
        }
        libraryOnly = true;
      }
    }
    workspaceAgents.push({
      workspaceDir,
      params: workspaceParams,
      options,
      libraryOnly,
      gatewayOnly: remote && !allowRemote,
    });
  }
  yield* workspaceAgents;
}

/** @deprecated Await prepareSkillCommandsForAgents; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function listSkillCommandsForAgents(params: AgentSkillCommandParams): SkillCommandSpec[] {
  warnPluginSdkDeprecation({
    family: "skill-command-discovery",
    method: "listSkillCommandsForAgents",
    replacement: "prepareSkillCommandsForAgents",
  });
  const reservedNames = listReservedChatSlashCommandNames();
  const pluginCommandNames = listPluginCommandNames();
  const entries: SkillCommandSpec[][] = [];
  for (const {
    workspaceDir,
    params: workspaceParams,
    options,
    libraryOnly,
    gatewayOnly,
  } of resolveAgentSkillCommandWorkspaces(params)) {
    entries.push(
      buildWorkspaceSkillCommandSpecs(workspaceDir, {
        ...options,
        eligibility: resolveSkillCommandEligibility(
          libraryOnly ? { canExec: false } : resolveNodeExecEligibilityLegacy(workspaceParams),
        ),
        libraryOnly,
        gatewayOnly,
        reservedNames,
        pluginCommandNames,
      }),
    );
  }
  return mergeSkillCommandCatalogs(entries, params.collectReservedNames);
}

export async function prepareSkillCommandsForAgents(
  params: AgentSkillCommandParams & { signal?: AbortSignal },
): Promise<SkillCommandSpec[]> {
  params.signal?.throwIfAborted();
  await prepareRemoteSkillConnections();
  params.signal?.throwIfAborted();
  const reservedNames = listReservedChatSlashCommandNames();
  const pluginCommandNames = listPluginCommandNames();
  const entries: SkillCommandSpec[][] = [];
  for (const {
    workspaceDir,
    params: workspaceParams,
    options,
    libraryOnly,
    gatewayOnly,
  } of resolveAgentSkillCommandWorkspaces(params, true)) {
    const nodeSkills = libraryOnly
      ? { canExec: false }
      : await resolveNodeExecEligibilityAsync(workspaceParams);
    params.signal?.throwIfAborted();
    const commands = await racePromiseWithAbortSignal(
      prepareWorkspaceSkillCommandSpecs(workspaceDir, {
        ...options,
        eligibility: resolveSkillCommandEligibility(nodeSkills),
        libraryOnly,
        gatewayOnly,
        reservedNames,
        pluginCommandNames,
      }),
      params.signal,
    );
    params.signal?.throwIfAborted();
    entries.push(commands);
  }
  return mergeSkillCommandCatalogs(entries, params.collectReservedNames);
}
