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
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "./tool-fs-policy.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "./tool-search-protocol.js";

type ConfiguredAgentSystemPromptParams = Parameters<typeof buildAgentSystemPrompt>[0] & {
  config?: OpenClawConfig;
  agentId?: string;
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

export async function buildConfiguredAgentSystemPrompt(params: ConfiguredAgentSystemPromptParams) {
  const {
    config,
    tools,
    agentId: explicitAgentId,
    preparedModelRuntime,
    preparedTtsPreferences,
    prepareSessionProjectGuidance,
    ...renderParams
  } = params;
  const agentId = explicitAgentId ?? (tools ? params.runtimeInfo?.agentId : undefined);
  if (tools) {
    renderParams.toolNames = [];
    renderParams.additionalDirectToolNames = [];
    renderParams.messageTool = tools.find((tool) => tool.name.trim().toLowerCase() === "message");
    const byServer = new Map<string, string>();
    for (const tool of tools) {
      const { source, mcp } = classifyAgentToolSource(tool);
      if (
        (renderParams.capabilityToolNames || source === "mcp") &&
        !isAgentToolExecutionAvailable(tool)
      ) {
        continue;
      }
      if (source !== "mcp") {
        renderParams.toolNames.push(tool.name);
        if (
          (renderParams.deferredToolsDirectlyCallable || renderParams.workerPlacement) &&
          renderParams.capabilityToolNames &&
          TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name) &&
          !renderParams.capabilityToolNames.includes(tool.name)
        ) {
          renderParams.additionalDirectToolNames.push(tool.name);
        }
        continue;
      }
      if (renderParams.capabilityToolNames) {
        renderParams.additionalDirectToolNames.push(tool.name);
      } else {
        renderParams.toolNames.push(tool.name);
      }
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
  const includeFullSections =
    renderParams.promptMode !== "minimal" && renderParams.promptMode !== "none";
  if ((renderParams.capabilityToolNames ?? renderParams.toolNames)?.includes("session_project")) {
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
      ? await buildTtsSystemPromptHintAsync(config, agentId, {
          preparedTtsPreferences,
          messageToolOnly: renderParams.sourceReplyDeliveryMode === "message_tool_only",
        })
      : undefined,
    modelAliasLines: includeFullSections ? buildModelAliasLines(preparedModelRuntime) : [],
    memoryCitationsMode: config.memory?.citations,
    fsWorkspaceOnly: resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId }),
  });
}
