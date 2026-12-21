import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { shouldHandleTextCommands } from "../auto-reply/commands-text-routing.js";
import { isRestartEnabled } from "../config/commands.flags.js";
import { resolveNativeCommandsEnabled } from "../config/commands.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import { describeSystemAgentConfigConflict } from "../system-agent/setup-config-snapshot.js";
import type { PreparedTtsPreferences } from "../tts/tts-preferences.js";
import { buildTtsSystemPromptHintAsync } from "../tts/tts-settings.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { resolveMainSessionDelegationMode } from "./delegation-guidance.js";
import type { ParticipationCeiling } from "./participation-ceiling.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { buildAgentSystemPrompt, buildAgentSystemPromptParts } from "./system-prompt.js";
import { resolveOpenClawToolsFsPolicy } from "./tool-fs-policy.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.types.js";

type ConfiguredAgentSystemPromptParams = Parameters<typeof buildAgentSystemPrompt>[0] & {
  config?: OpenClawConfig;
  agentId?: string;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  participationCeiling?: ParticipationCeiling;
  requireWorkspaceOnly?: true;
  trigger?: string;
  prepareSessionProjectGuidance?: () => Promise<string | undefined>;
  preparedTtsPreferences?: PreparedTtsPreferences;
  tools?: { name: string; parameters: unknown }[];
  preparedModelRuntime?: Pick<PreparedModelRuntimeSnapshot, "configuredModelAliases">;
};

function buildModelAliasLines(owner: ConfiguredAgentSystemPromptParams["preparedModelRuntime"]) {
  if (!owner) {
    return [];
  }
  return (owner.configuredModelAliases ?? [])
    .toSorted((a, b) => a.alias.localeCompare(b.alias))
    .map(({ alias, provider, model }) => `- ${alias}: ${provider}/${model}`);
}

export function callableAgentToolNames(tools: readonly { name: string }[]): string[] {
  return tools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name);
}

async function resolveConfiguredRenderParams(
  params: ConfiguredAgentSystemPromptParams,
): Promise<Parameters<typeof buildAgentSystemPrompt>[0]> {
  const {
    config,
    tools,
    sessionPermissionPolicy,
    participationCeiling,
    requireWorkspaceOnly,
    trigger,
    agentId: explicitAgentId,
    preparedModelRuntime,
    preparedTtsPreferences,
    prepareSessionProjectGuidance,
    ...renderParams
  } = params;
  const agentId = explicitAgentId ?? (tools ? params.runtimeInfo?.agentId : undefined);
  if (tools) {
    const callableTools = tools.filter(isAgentToolExecutionAvailable);
    renderParams.toolNames = callableTools.map((tool) => tool.name);
    renderParams.messageTool = callableTools.find(
      (tool) => tool.name.trim().toLowerCase() === "message",
    );
    const byServer = new Map<string, string>();
    for (const tool of callableTools) {
      const mcp = classifyAgentToolSource(tool).mcp;
      const server = mcp?.serverName?.trim();
      const instructions = mcp?.instructions?.trim();
      if (!server || !instructions || byServer.has(server)) {
        continue;
      }
      byServer.set(server, instructions);
    }
    renderParams.mcpServerInstructions = [...byServer].map(([server, instructions]) => ({
      server,
      instructions,
    }));
  }
  // A participant ceiling constrains references for this turn, not the shared session workspace banner.
  const fsWorkspaceOnly =
    resolveOpenClawToolsFsPolicy({
      cfg: config,
      agentId,
      sessionPermissionPolicy,
      requireWorkspaceOnly,
      trigger,
    })?.workspaceOnly ?? false;
  const fsReadRoot =
    renderParams.fsReadRoot ?? participationCeiling?.source?.root ?? sessionPermissionPolicy?.root;
  const fsStrictWorkspaceRoot = participationCeiling !== undefined;
  if (!config) {
    return sessionPermissionPolicy || participationCeiling || requireWorkspaceOnly || trigger
      ? { ...renderParams, fsWorkspaceOnly, fsReadRoot, fsStrictWorkspaceRoot }
      : renderParams;
  }
  const channel = normalizeOptionalLowercaseString(renderParams.runtimeInfo?.channel) ?? "";
  const includeFullSections =
    renderParams.promptMode !== "minimal" && renderParams.promptMode !== "none";
  if (
    renderParams.toolNames?.includes("session_project") ||
    renderParams.capabilityToolNames?.includes("session_project")
  ) {
    renderParams.sessionProjectGuidance = await prepareSessionProjectGuidance?.();
  }
  return {
    ...renderParams,
    openClawSetupIssue: describeSystemAgentConfigConflict(config),
    restartCommandsEnabled: isRestartEnabled(config),
    reasoningCommandsEnabled:
      shouldHandleTextCommands({ cfg: config, surface: channel }) ||
      resolveNativeCommandsEnabled({
        providerId: channel,
        providerSetting: config.channels?.[channel]?.commands?.native,
        globalSetting: config.commands?.native,
        config,
      }),
    ownerDisplay: "raw",
    ownerDisplaySecret: undefined,
    subagentDelegationMode: resolveMainSessionDelegationMode({
      config,
      agentId,
      sessionKey: renderParams.runtimeInfo?.sessionKey,
    }),
    ttsHint: includeFullSections
      ? await buildTtsSystemPromptHintAsync(config, agentId, {
          preparedTtsPreferences,
          messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
        })
      : undefined,
    modelAliasLines: includeFullSections ? buildModelAliasLines(preparedModelRuntime) : [],
    memoryCitationsMode: config.memory?.citations,
    fsWorkspaceOnly,
    fsReadRoot,
    fsStrictWorkspaceRoot,
  };
}

export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
  return buildAgentSystemPrompt(await resolveConfiguredRenderParams(params));
}

export async function buildConfiguredAgentSystemPromptParts(
  params: ConfiguredAgentSystemPromptParams,
) {
  return buildAgentSystemPromptParts(await resolveConfiguredRenderParams(params));
}
