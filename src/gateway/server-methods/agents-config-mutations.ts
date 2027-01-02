import path from "node:path";
import { createAgent } from "../../agents/agent-create.js";
import { hasAgentRosterProperty, tryResolveSoleAgentId } from "../../agents/agent-roster.js";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { parseIdentityMarkdown, sanitizeAgentIdentityLine } from "../../agents/identity-file.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { DEFAULT_IDENTITY_FILENAME } from "../../agents/workspace-bootstrap-policy.js";
import { readWorkspaceFileWithGuards } from "../../agents/workspace-file-read.js";
import {
  applyAgentConfig,
  findAgentEntryIndex,
  listAgentEntries,
  pruneAgentConfig,
} from "../../commands/agents.config.js";
import { mutateConfigFileWithRetry, transformConfigFileWithRetry } from "../../config/config.js";
import { containsEnvVarReference } from "../../config/env-substitution.js";
import type { ConfigWriteOptions } from "../../config/io.js";
import { resolveIsConfigReadOnly } from "../../config/paths.js";
import {
  attachRuntimeConfigWriteApplication,
  copyRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import { resolveSessionTranscriptsDirForAgent } from "../../config/sessions.js";
import type { AgentConfig } from "../../config/types.agents.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import type { GatewayRequestContext } from "./types.js";

type AgentDeleteMutationResult = {
  workspaceDir: string;
  agentDir: string;
  sessionsDir: string;
  removedBindings: number;
};

export class AgentConfigPreconditionError extends Error {}

export class AgentModelSelectionError extends Error {}

type AgentConfigUpdate = Omit<Parameters<typeof applyAgentConfig>[1], "agentDir"> & {
  agentRuntime?: string;
};

function isModelOnlyUpdate(params: AgentConfigUpdate): boolean {
  return (
    Boolean(params.model) &&
    params.name === undefined &&
    params.workspace === undefined &&
    params.identity === undefined
  );
}

export function validateAgentModelSelectionUpdate(
  params: AgentConfigUpdate & { emoji?: string; avatar?: string },
): string | undefined {
  if (!params.agentRuntime) {
    return undefined;
  }
  if (
    !isModelOnlyUpdate(params) ||
    params.emoji !== undefined ||
    params.avatar !== undefined ||
    !params.model
  ) {
    return "Runtime selection requires a model-only update.";
  }
  if (splitTrailingAuthProfile(params.model).profile) {
    return "Choose a model without an OpenClaw sign-in override for this runtime.";
  }
  return undefined;
}

export function isConfiguredAgent(cfg: OpenClawConfig, agentId: string): boolean {
  return findAgentEntryIndex(listAgentEntries(cfg), agentId) >= 0;
}

export function isImplicitAgentModelUpdate(
  cfg: OpenClawConfig,
  params: AgentConfigUpdate,
): boolean {
  return (
    !hasAgentRosterProperty(cfg) &&
    tryResolveSoleAgentId(cfg) === params.agentId &&
    isModelOnlyUpdate(params) &&
    params.agentRuntime !== undefined
  );
}

export function createAgentConfigEntry(
  params: Omit<Parameters<typeof createAgent>[0], "transformConfig">,
  writeOptions?: ConfigWriteOptions,
) {
  return createAgent({
    ...params,
    transformConfig: (mutation) =>
      transformConfigFileWithRetry({
        ...mutation,
        writeOptions: copyRuntimeConfigWriteApplication(writeOptions, mutation.writeOptions ?? {}),
      }),
  });
}

export async function updateAgentConfigEntry(
  params: AgentConfigUpdate & {
    assertCurrent?: () => void;
    validate?: (cfg: OpenClawConfig) => void;
  },
  writeOptions?: ConfigWriteOptions,
) {
  const selectionModules = params.agentRuntime
    ? await Promise.all([
        import("../../agents/model-runtime-choice.js"),
        import("../../commands/models/shared.js"),
        import("../../system-agent/setup-model-selection.js"),
      ])
    : undefined;
  let validateSelection: (() => string | undefined) | undefined;
  return mutateConfigFileWithRetry({
    afterWrite: { mode: "auto" },
    writeOptions: copyRuntimeConfigWriteApplication(writeOptions, {
      ...(params.identity ? { allowConfigSizeDrop: true } : {}),
      assertConfigPathForWrite: () => {
        params.assertCurrent?.();
        const error = validateSelection?.();
        if (error) {
          throw new AgentModelSelectionError(error);
        }
      },
    }),
    mutate: async (draft) => {
      validateSelection = undefined;
      params.validate?.(draft);
      const configured = isConfiguredAgent(draft, params.agentId);
      if (!configured && !isImplicitAgentModelUpdate(draft, params)) {
        throw new AgentConfigPreconditionError(`agent "${params.agentId}" not found`);
      }
      let next = draft;
      if (params.model && selectionModules) {
        const [runtimeChoice, modelConfig, modelSelection] = selectionModules;
        const target = modelConfig.resolveModelTarget({ raw: params.model, cfg: draft });
        const choice = await runtimeChoice.preparePublishedModelRuntimeChoice({
          cfg: draft,
          agentId: params.agentId,
          provider: target.provider,
          model: target.model,
          runtimeId: params.agentRuntime,
        });
        if (choice.kind === "unavailable") {
          throw new AgentModelSelectionError(choice.message);
        }
        validateSelection = choice.validate;
        next = await modelSelection.applySystemAgentModelSelection({
          config: draft,
          model: params.model,
          agentRuntimeId: choice.runtimeId,
          ...(configured ? { targetAgentId: params.agentId } : { runtimeInDefaults: true }),
        });
      }
      const latestNextConfig = configured
        ? applyAgentConfig(next, {
            agentId: params.agentId,
            ...(params.name ? { name: params.name } : {}),
            ...(params.workspace ? { workspace: params.workspace } : {}),
            ...(!params.agentRuntime && params.model !== undefined ? { model: params.model } : {}),
            ...(params.identity ? { identity: params.identity } : {}),
          })
        : next;
      Object.assign(draft, latestNextConfig);
    },
  });
}

export async function saveAgentIdentityEdit(
  cfg: OpenClawConfig,
  gateway: Pick<GatewayRequestContext, "getRuntimeConfig" | "getAcceptedConfigSource">,
  agentId: string,
  edit: { filePath: string; before?: string; content: string },
  assertCurrent: (() => void) | undefined,
): Promise<string | undefined> {
  const previous = resolveAgentConfig(cfg, agentId)?.identity?.name;
  const dir = resolveAgentWorkspaceDir(cfg, agentId);
  if (
    !isConfiguredAgent(cfg, agentId) ||
    getAgentWorkspaceAccess(dir) ||
    path.resolve(dir, DEFAULT_IDENTITY_FILENAME) !== edit.filePath
  ) {
    return undefined;
  }
  const readName = (content: string) =>
    sanitizeAgentIdentityLine(parseIdentityMarkdown(content)?.name ?? "");
  const name = readName(edit.content);
  const before = edit.before === undefined ? undefined : readName(edit.before);
  if (before === name && edit.before !== edit.content) {
    return undefined;
  }
  const live = name === sanitizeAgentIdentityLine(previous ?? "");
  if (!name || (live && !assertCurrent)) {
    return undefined;
  }
  if (!assertCurrent) {
    return "The name in IDENTITY.md differs from agent settings. Only the owner can save the new name in settings.";
  }
  const managed = resolveIsConfigReadOnly();
  const verifyOnly = managed || before === undefined || before === name;
  const failed =
    "OpenClaw couldn’t confirm the name in agent settings. Check the saved name and update it there if needed.";
  const moved =
    "The agent’s workspace changed. Settings were left unchanged. Retry the rename in the current workspace.";
  const savedNotice = (saved?: OpenClawConfig, recovery = false) => {
    if (saved && resolveAgentWorkspaceDir(saved, agentId) !== dir) {
      return moved;
    }
    if (!saved || resolveAgentConfig(saved, agentId)?.identity?.name !== name) {
      if (managed) {
        return "The name is in IDENTITY.md. Agent settings are managed externally. Update the name in the deployment settings.";
      }
      return !saved
        ? failed
        : "Agent settings have a different name. Update the name there to keep it after a restart.";
    }
    const active = resolveAgentConfig(gateway.getRuntimeConfig(), agentId);
    if (active?.identity?.name !== name) {
      return "The name was saved in settings. Restart the Gateway to apply it before confirming the live name.";
    }
    if (verifyOnly) {
      return undefined;
    }
    const notice = recovery
      ? "The new name is saved and live. Restart the Gateway to recover from a reload error."
      : "OpenClaw saved the new name in agent settings.";
    const label = active.name?.trim();
    return label && label !== name
      ? `${notice} The agent list and terminal still show the separately configured label.`
      : notice;
  };
  if (verifyOnly) {
    return savedNotice(gateway.getAcceptedConfigSource?.());
  }
  const file = await readWorkspaceFileWithGuards({
    workspaceDir: dir,
    filePath: edit.filePath,
    rejectAliases: true,
  });
  if (!file.ok || readName(file.content) !== name || containsEnvVarReference(name)) {
    return failed;
  }
  const application = createRuntimeConfigWriteApplication(
    captureGatewayRootWorkAdmissionContinuationScope()?.run,
  );
  let refusal: string | undefined = failed;
  try {
    const committed = await updateAgentConfigEntry(
      {
        agentId,
        identity: { name },
        assertCurrent: () => {
          try {
            assertCurrent();
          } catch (error) {
            refusal = undefined;
            throw error;
          }
        },
        validate: (latest) => {
          if (resolveAgentWorkspaceDir(latest, agentId) !== dir || getAgentWorkspaceAccess(dir)) {
            refusal = moved;
            throw new AgentConfigPreconditionError("Agent workspace changed");
          }
          const current = resolveAgentConfig(latest, agentId)?.identity?.name;
          if (current === name || (current !== previous && current !== before)) {
            refusal = current === name ? savedNotice(latest) : failed;
            throw new AgentConfigPreconditionError("Agent identity changed");
          }
        },
      },
      attachRuntimeConfigWriteApplication({}, application),
    );
    const status = application.claimed ? await application.result : "unclaimed";
    if (status === "superseded") {
      return failed;
    }
    return savedNotice(
      committed.persistedSourceConfig ?? committed.nextConfig,
      status === "applied-restart-required",
    );
  } catch (error) {
    if (refusal === undefined || isAbortError(error)) {
      throw error;
    }
    return refusal;
  }
}

export async function deleteAgentConfigEntry(params: {
  agentId: string;
  validate?: (agent: AgentConfig) => void;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  allowMissing?: boolean;
  writeOptions?: ConfigWriteOptions;
}): Promise<{
  nextConfig: OpenClawConfig;
  result: AgentDeleteMutationResult | undefined;
}> {
  const committed = await mutateConfigFileWithRetry<AgentDeleteMutationResult | undefined>({
    afterWrite: { mode: "auto" },
    writeOptions: copyRuntimeConfigWriteApplication(params.writeOptions, {
      allowedAgentRosterRemovals: [params.agentId],
      assertConfigPathForWrite: params.assertCurrent,
      beforeCommit: params.assertCurrentAsync,
      allowConfigSizeDrop: true,
    }),
    mutate: (draft) => {
      params.assertCurrent?.();
      const configured = isConfiguredAgent(draft, params.agentId);
      if (!configured && !params.allowMissing) {
        throw new AgentConfigPreconditionError(`agent "${params.agentId}" not found`);
      }
      const entries = listAgentEntries(draft);
      const agent = entries[findAgentEntryIndex(entries, params.agentId)];
      if (agent) {
        params.validate?.(agent);
      }
      const workspaceDir = agent ? resolveAgentWorkspaceDir(draft, params.agentId) : "";
      const agentDir = resolveAgentDir(draft, params.agentId);
      const sessionsDir = resolveSessionTranscriptsDirForAgent(params.agentId);
      const result = pruneAgentConfig(draft, params.agentId);
      Object.assign(draft, result.config);
      if (!agent) {
        return undefined;
      }
      return {
        workspaceDir,
        agentDir,
        sessionsDir,
        removedBindings: result.removedBindings,
      };
    },
  });
  return {
    nextConfig: committed.nextConfig,
    result: committed.result,
  };
}
