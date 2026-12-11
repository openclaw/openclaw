import fs from "node:fs";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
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
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { dedupeByKey } from "../../shared/dedupe-by-key.js";
import { resolveSessionSkillExecutionWorkspace } from "../loading/workspace-skill-roots.js";
import { prepareRemoteSkillConnections } from "../runtime/remote-skills.js";
import { getRemoteSkillEligibility } from "../runtime/remote.js";
import type { SkillCommandSpec } from "../types.js";
import { resolveEffectiveAgentSkillFilter } from "./agent-filter.js";
import {
  buildWorkspaceSkillCommandSpecs,
  prepareWorkspaceSkillCommandSpecs,
} from "./command-specs.js";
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

function resolveWorkspaceSkillCommandOptions(
  params: WorkspaceSkillCommandParams,
  nodeSkills: ReturnType<typeof resolveNodeExecEligibilityLegacy>,
) {
  const eligibility = {
    nodeSkills,
    remote: getRemoteSkillEligibility({ advertiseExecNode: nodeSkills.canExec }),
  };
  // Invocation consumers receive only the session entry; resolve its execution skill
  // root exactly as the runtime catalog does so listed commands are also invocable.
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
    eligibility,
    pluginMetadataSnapshot: params.pluginMetadataSnapshot,
    librarySelections: params.sessionEntry?.skillLibrarySelections,
    executionWorkspaceDir: execution.executionWorkspaceDir,
    executionWorkspaceFileHost: execution.executionWorkspaceFileHost,
  };
}

// Native menus use Gateway-owned Skills only when a workspace is remote. A stopped
// binding still denotes a remote workspace; it must not expose a stale local copy.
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
    ...resolveWorkspaceSkillCommandOptions(params, resolveNodeExecEligibilityLegacy(params)),
    reservedNames: listReservedChatSlashCommandNames(),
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
      ...resolveWorkspaceSkillCommandOptions(params, nodeSkills),
      reservedNames: listReservedChatSlashCommandNames(),
    },
    assertCurrent,
  );
  assertCurrent?.();
  return commands;
}

/** Resolve Gateway-bundled commands with the active Harness eligibility checks. */
export async function prepareBundledSkillCommandForWorkspace(
  params: WorkspaceSkillCommandParams & { skillName: string },
): Promise<SkillCommandSpec | undefined> {
  await prepareRemoteSkillConnections();
  const nodeSkills = await resolveNodeExecEligibilityAsync(params);
  const commands = await prepareWorkspaceSkillCommandSpecs(params.workspaceDir, {
    ...resolveWorkspaceSkillCommandOptions(params, nodeSkills),
    reservedNames: listReservedChatSlashCommandNames(),
    bundledSkillName: params.skillName,
  });
  return commands.find(
    (command) =>
      command.skillSource === "bundled" &&
      command.skillName.trim().toLowerCase() === params.skillName.trim().toLowerCase(),
  );
}

function createSkillCommandCatalog() {
  const reservedNames = listReservedChatSlashCommandNames();
  const listedSkillFiles = new Map<string, Set<string> | undefined>();
  const commands: SkillCommandSpec[] = [];
  const skillName = (cmd: SkillCommandSpec) =>
    normalizeOptionalLowercaseString(cmd.skillName) ?? cmd.name;
  return {
    reservations: { reservedNames, listedSkillFiles },
    append(workspace: SkillCommandSpec[]) {
      for (const cmd of workspace) {
        reservedNames.add(cmd.name);
      }
      const local = dedupeByKey(workspace, (cmd) => cmd.sourceFilePath ?? skillName(cmd)).filter(
        (cmd) => !listedSkillFiles.has(skillName(cmd)),
      );
      for (const cmd of local) {
        const key = skillName(cmd);
        let files = listedSkillFiles.get(key);
        if (cmd.sourceFilePath) {
          files ??= new Set<string>();
          files.add(cmd.sourceFilePath);
        }
        listedSkillFiles.set(key, files);
        commands.push(cmd);
      }
    },
    sorted: () =>
      commands.toSorted((left, right) => left.skillName.localeCompare(right.skillName, "en")),
  };
}

type AgentSkillCommandParams = {
  cfg: OpenClawConfig;
  agentIds?: string[];
  sessionEntry?: WorkspaceSkillCommandParams["sessionEntry"];
  sessionKey?: string;
  execOverrides?: ExecPolicyOverrides;
  /** Admitted project root for a single-agent catalog; callers own its authorization. */
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
};

function* resolveAgentSkillCommandWorkspaces(params: AgentSkillCommandParams, allowRemote = false) {
  const agentIds = params.agentIds ?? listAgentIds(params.cfg);
  const hasSingleAgentContext = agentIds.length === 1;
  const workspaceAgents: Array<{
    agentId: string;
    workspaceDir: string;
    skillFilter?: string[];
    gatewayOnly: boolean;
  }> = [];
  for (const agentId of agentIds) {
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    const remote = allowRemote
      ? Boolean(getAgentWorkspaceAccess(workspaceDir, "loadSkills")?.loadSkills)
      : hasRemoteWorkspace(workspaceDir);
    if (!remote) {
      if (!fs.existsSync(workspaceDir)) {
        logVerbose(`Skipping agent "${agentId}": workspace does not exist: ${workspaceDir}`);
        continue;
      }
      try {
        fs.realpathSync(workspaceDir);
      } catch {
        logVerbose(`Skipping agent "${agentId}": cannot resolve workspace: ${workspaceDir}`);
        continue;
      }
    }
    workspaceAgents.push({
      agentId,
      workspaceDir,
      gatewayOnly: remote && !allowRemote,
      skillFilter: resolveEffectiveAgentSkillFilter(params.cfg, agentId),
    });
  }

  for (const { agentId, workspaceDir, skillFilter, gatewayOnly } of workspaceAgents) {
    yield {
      workspaceDir,
      params: {
        cfg: params.cfg,
        agentId,
        workspaceDir,
        skillFilter,
        ...(hasSingleAgentContext
          ? {
              sessionEntry: params.sessionEntry,
              sessionKey: params.sessionKey,
              execOverrides: params.execOverrides,
              executionWorkspaceDir: params.executionWorkspaceDir,
              executionWorkspaceFileHost: params.executionWorkspaceFileHost,
            }
          : {}),
      },
      gatewayOnly,
    };
  }
}

/** @deprecated Await prepareSkillCommandsForAgents; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function listSkillCommandsForAgents(params: AgentSkillCommandParams): SkillCommandSpec[] {
  warnPluginSdkDeprecation({
    family: "skill-command-discovery",
    method: "listSkillCommandsForAgents",
    replacement: "prepareSkillCommandsForAgents",
  });
  const catalog = createSkillCommandCatalog();
  for (const {
    workspaceDir,
    params: workspaceParams,
    gatewayOnly,
  } of resolveAgentSkillCommandWorkspaces(params)) {
    catalog.append(
      buildWorkspaceSkillCommandSpecs(workspaceDir, {
        ...resolveWorkspaceSkillCommandOptions(
          workspaceParams,
          resolveNodeExecEligibilityLegacy(workspaceParams),
        ),
        gatewayOnly,
        ...catalog.reservations,
      }),
    );
  }
  return catalog.sorted();
}

export async function prepareSkillCommandsForAgents(
  params: AgentSkillCommandParams & { signal?: AbortSignal },
): Promise<SkillCommandSpec[]> {
  params.signal?.throwIfAborted();
  await prepareRemoteSkillConnections();
  params.signal?.throwIfAborted();
  const catalog = createSkillCommandCatalog();
  for (const {
    workspaceDir,
    params: workspaceParams,
    gatewayOnly,
  } of resolveAgentSkillCommandWorkspaces(params, true)) {
    const nodeSkills = await resolveNodeExecEligibilityAsync(workspaceParams);
    params.signal?.throwIfAborted();
    const commands = await racePromiseWithAbortSignal(
      prepareWorkspaceSkillCommandSpecs(workspaceDir, {
        ...resolveWorkspaceSkillCommandOptions(workspaceParams, nodeSkills),
        gatewayOnly,
        ...catalog.reservations,
      }),
      params.signal,
    );
    params.signal?.throwIfAborted();
    catalog.append(commands);
  }
  return catalog.sorted();
}
