/**
 * Config-aware system prompt builder.
 *
 * This module gathers agent/config knobs before rendering the canonical system
 * prompt so callers do not duplicate owner, TTS, alias, memory, or FS policy.
 */
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { shouldHandleTextCommands } from "../auto-reply/commands-text-routing.js";
import { isRestartEnabled } from "../config/commands.flags.js";
import { resolveNativeCommandsEnabled } from "../config/commands.js";
import type { SessionDeliveryState } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import { describeSystemAgentConfigConflict } from "../system-agent/setup-config-snapshot.js";
import type { PreparedTtsPreferences } from "../tts/tts-preferences.js";
import {
  buildScopedTtsSystemPromptHintAsync,
  buildTtsSystemPromptHintAsync,
} from "../tts/tts-settings.js";
import { resolveMainSessionDelegationMode } from "./delegation-guidance.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "./tool-fs-policy.js";

type ConfiguredAgentSystemPromptParams = Parameters<typeof buildAgentSystemPrompt>[0] & {
  config?: OpenClawConfig;
  agentId?: string;
  prepareSessionProjectGuidance?: () => Promise<string | undefined>;
  preparedTtsPreferences?: PreparedTtsPreferences;
  sessionPromptDelivery?: SessionDeliveryState;
  runtimeAccountId?: string | null;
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

/** Builds the agent system prompt after applying config-derived prompt fields. */
export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
  const {
    config,
    tools,
    agentId: explicitAgentId,
    preparedModelRuntime,
    preparedTtsPreferences,
    sessionPromptDelivery,
    runtimeAccountId,
    prepareSessionProjectGuidance,
    ...renderParams
  } = params;
  const agentId = explicitAgentId ?? (tools ? params.runtimeInfo?.agentId : undefined);
  if (tools) {
    renderParams.toolNames = tools.map((tool) => tool.name);
    renderParams.messageTool = tools.find((tool) => tool.name.trim().toLowerCase() === "message");
    /**
     * Server-level MCP guidance for the servers that still back at least one tool in this
     * prompt. Deriving it from the effective tool set keeps servers whose tools were all
     * filtered out, denied, or catalog-hidden from contributing guidance.
     */
    const byServer = new Map<string, string>();
    for (const tool of tools) {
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
  if (!config) {
    return buildAgentSystemPrompt(renderParams);
  }
  const channel = normalizeOptionalLowercaseString(renderParams.runtimeInfo?.channel) ?? "";
  const voiceScope =
    sessionPromptDelivery?.kind === "external"
      ? {
          channelId: sessionPromptDelivery.context.channel,
          accountId: sessionPromptDelivery.context.accountId,
        }
      : sessionPromptDelivery
        ? undefined
        : { channelId: channel, accountId: runtimeAccountId ?? undefined };
  const includeFullSections =
    renderParams.promptMode !== "minimal" && renderParams.promptMode !== "none";
  if (
    renderParams.toolNames?.includes("session_project") ||
    renderParams.capabilityToolNames?.includes("session_project")
  ) {
    renderParams.sessionProjectGuidance = await prepareSessionProjectGuidance?.();
  }
  return buildAgentSystemPrompt({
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
      ? voiceScope?.channelId || voiceScope?.accountId
        ? await buildScopedTtsSystemPromptHintAsync(config, agentId, {
            ...voiceScope,
            preparedTtsPreferences,
            messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
          })
        : await buildTtsSystemPromptHintAsync(config, agentId, {
            preparedTtsPreferences,
            messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
          })
      : undefined,
    modelAliasLines: includeFullSections ? buildModelAliasLines(preparedModelRuntime) : [],
    memoryCitationsMode: config.memory?.citations,
    fsWorkspaceOnly: resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId }),
  });
}
