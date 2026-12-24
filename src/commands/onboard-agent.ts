import { createAgent, validateAgentIdInput } from "../agents/agent-create.js";
import {
  listAgentEntries,
  resolveAmbientOwnerAgentId,
  toAgentEntriesRecord,
} from "../agents/agent-scope-config.js";
import { hasResolvedRosterBeforeMigrations } from "../config/agent-roster-provenance.js";
import { readConfigFileSnapshot, resolveConfigSnapshotHash } from "../config/config.js";
import { migrateLegacyMainSessionKeys } from "../config/sessions/legacy-main-session-migration.js";
import { projectSetupConfigChanges } from "../config/source-value-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  withFirstLocalConfigWrite,
  type FirstLocalConfigWrite,
} from "../state/first-local-config-write.js";

export type FirstOnboardingAgent = { name: string; team?: boolean };

export function validateFirstOnboardingAgentName(value: string | undefined): string | undefined {
  const name = value?.trim();
  if (!name) {
    return "Agent name is required.";
  }
  const validation = validateAgentIdInput(name);
  return validation.ok ? undefined : `${validation.message}. Choose another name.`;
}

function mergeOnboardingCandidate(params: {
  base: OpenClawConfig;
  candidate: OpenClawConfig;
  currentRuntime: OpenClawConfig;
}): OpenClawConfig {
  const merged = projectSetupConfigChanges(params.currentRuntime, params.base, params.candidate);
  return {
    ...merged,
    agents: {
      ...merged.agents,
      entries: toAgentEntriesRecord(listAgentEntries(params.currentRuntime)),
    },
  };
}

export async function ensureOnboardingAgent(params: {
  firstLocalConfigWrite?: FirstLocalConfigWrite;
  config: OpenClawConfig;
  workspace: string;
  firstAgent?: FirstOnboardingAgent;
  preserveCandidateRoster?: boolean;
  baseConfig?: OpenClawConfig;
  expectedConfigHash?: string | null;
  beforePersistentApply?: () => void;
  skipBootstrap?: true;
}): Promise<{
  config: OpenClawConfig;
  configBase: OpenClawConfig;
  agentId: string;
  bootstrapPending: boolean;
  createdAgent: boolean;
  createdAgentIds?: string[];
  sessionMigrationWarnings?: string[];
  configHash?: string;
}> {
  if (params.firstAgent) {
    const validationError = validateFirstOnboardingAgentName(params.firstAgent.name);
    if (validationError) {
      throw new Error(validationError);
    }
  }
  const hasExpectedConfigHash = Object.hasOwn(params, "expectedConfigHash");
  let before = hasExpectedConfigHash ? await readConfigFileSnapshot() : undefined;
  if (before?.exists && !before.valid) {
    throw new Error("Cannot create the first agent from an invalid OpenClaw config.");
  }
  if (before && (resolveConfigSnapshotHash(before) ?? null) !== params.expectedConfigHash) {
    throw new Error("OpenClaw config changed before first-agent creation. Retry setup.");
  }
  const candidateRoster = listAgentEntries(params.config);
  const firstEntry = candidateRoster[0];
  const hasCandidateRoster =
    candidateRoster.length > 0 &&
    (params.preserveCandidateRoster ||
      candidateRoster.length !== 1 ||
      firstEntry?.id !== "main" ||
      Object.keys(firstEntry).some((key) => key !== "id"));
  if (params.firstAgent?.team) {
    before ??= await readConfigFileSnapshot();
    if (hasCandidateRoster || hasResolvedRosterBeforeMigrations(before)) {
      throw new Error(
        "The requested team was not created because an agent roster already exists. Use `openclaw agents team create` to add a team.",
      );
    }
  }
  if (hasCandidateRoster) {
    return {
      config: params.config,
      configBase: params.baseConfig ?? params.config,
      agentId: resolveAmbientOwnerAgentId(params.config),
      bootstrapPending: false,
      createdAgent: false,
    };
  }
  before ??= await readConfigFileSnapshot();
  if (before.exists && !before.valid) {
    throw new Error("Cannot create the first agent from an invalid OpenClaw config.");
  }
  const effective = before.config;
  const candidateBase = params.baseConfig ?? effective;
  if (before.exists && hasResolvedRosterBeforeMigrations(before)) {
    return {
      config: mergeOnboardingCandidate({
        base: candidateBase,
        candidate: params.config,
        currentRuntime: effective,
      }),
      configBase: effective,
      agentId: resolveAmbientOwnerAgentId(effective),
      bootstrapPending: false,
      createdAgent: false,
    };
  }
  const firstAgentName = params.firstAgent?.name.trim() ?? "main";
  const agentId = normalizeAgentId(firstAgentName);
  const { resolveDefaultProactiveCadenceMs } = await import("../cron/default-proactive-job.js");
  const createOptions = {
    bootstrapFirstAgent: true,
    ...(hasExpectedConfigHash ? { expectedConfigHash: params.expectedConfigHash } : {}),
    beforePersistentApply: params.beforePersistentApply,
  };
  const createFirst = async (firstLocalConfigWrite?: FirstLocalConfigWrite) =>
    params.firstAgent?.team
      ? await (
          await import("../agents/agent-team.js")
        ).createAgentTeam({
          ...createOptions,
          ...(firstLocalConfigWrite ? { firstLocalConfigWrite } : {}),
          coordinator: firstAgentName,
          workspaceRoot: params.workspace,
        })
      : await createAgent({
          ...createOptions,
          ...(firstLocalConfigWrite ? { firstLocalConfigWrite } : {}),
          proactiveCadenceMs: resolveDefaultProactiveCadenceMs(params.config, agentId),
          entry: {
            id: agentId,
            ...(params.firstAgent ? { name: firstAgentName } : {}),
            workspace: params.workspace,
          },
          bootstrapMain: agentId === "main",
          skipBootstrap: params.skipBootstrap ?? params.config.agents?.defaults?.skipBootstrap,
          skipOptionalBootstrapFiles: params.config.agents?.defaults?.skipOptionalBootstrapFiles,
        });
  const created =
    params.firstLocalConfigWrite || before.exists
      ? await createFirst(params.firstLocalConfigWrite)
      : await withFirstLocalConfigWrite(
          async (firstWrite) => {
            if (!firstWrite) {
              return createFirst();
            }
            const { withPluginLifecycleLease } =
              await import("../plugins/plugin-lifecycle-lease.js");
            return withPluginLifecycleLease({}, () => createFirst(firstWrite));
          },
          before,
          process.env,
          params.config,
        );
  if (created.status === "error") {
    throw new Error(created.message);
  }
  const createdTeam = "coordinatorId" in created;
  const after = await readConfigFileSnapshot();
  if (!after.valid) {
    throw new Error("Agent creation wrote an invalid OpenClaw config.");
  }
  if (created.configHash && after.hash !== created.configHash) {
    throw new Error("OpenClaw config changed after first-agent creation. Retry setup.");
  }
  const config = mergeOnboardingCandidate({
    base: candidateBase,
    candidate: params.config,
    currentRuntime: after.config,
  });
  const sessionMigration = await migrateLegacyMainSessionKeys({
    cfg: after.config,
    mode: "detect",
  });
  const sessionMigrationWarnings = sessionMigration.warnings;
  return {
    config,
    configBase: after.config,
    agentId: createdTeam ? created.coordinatorId : created.agentId,
    bootstrapPending: createdTeam ? false : created.bootstrapPending,
    createdAgentIds: createdTeam ? created.agents.map((agent) => agent.agentId) : [created.agentId],
    createdAgent: created.status === "created",
    ...(created.configHash ? { configHash: created.configHash } : {}),
    ...(sessionMigrationWarnings.length > 0 ? { sessionMigrationWarnings } : {}),
  };
}
