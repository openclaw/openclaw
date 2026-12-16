import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { getChannelPlugin, listChannelPlugins } from "../channels/plugins/index.js";
import {
  type ChannelMessageActionDiscoveryInput,
  type MessageActionDiscoverySteps,
  resolveCurrentMessageActionDiscoverySteps,
  type PreparedMessageToolCatalog,
} from "../channels/plugins/message-action-discovery.js";
import {
  channelPluginHasNativeApprovalPromptUi,
  NATIVE_APPROVAL_PROMPT_RUNTIME_CAPABILITY,
} from "../channels/plugins/native-approval-prompt.js";
import type {
  ChannelAgentTool,
  ChannelMessageActionName,
} from "../channels/plugins/types.public.js";
import { normalizeAnyChannelId } from "../channels/registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAccountEnabled } from "../shared/account-enabled.js";
import { setChannelAgentToolMeta } from "./channel-tool-metadata.js";

export { getChannelAgentToolMeta } from "./channel-tool-metadata.js";

type ChannelMessageActionDiscoveryParams = Omit<
  ChannelMessageActionDiscoveryInput,
  "channel" | "currentChannelProvider"
> & {
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

export function* listChannelSupportedActionsSteps(
  params: ChannelMessageActionDiscoveryParams & { channel?: string },
): MessageActionDiscoverySteps<ChannelMessageActionName[]> {
  const discovered = yield* resolveCurrentMessageActionDiscoverySteps(
    { ...params, cfg: params.cfg ?? {} },
    { includeActions: true },
  );
  return discovered?.actions ?? [];
}

export function listChannelAgentTools(params: { cfg?: OpenClawConfig }): ChannelAgentTool[] {
  const tools: ChannelAgentTool[] = [];
  for (const plugin of listChannelPlugins()) {
    if (!isAccountEnabled(params.cfg?.channels?.[plugin.id])) {
      continue;
    }
    const entry = plugin.agentTools;
    if (!entry) {
      continue;
    }
    const resolved = typeof entry === "function" ? entry(params) : entry;
    if (Array.isArray(resolved)) {
      for (const tool of resolved) {
        setChannelAgentToolMeta(tool, { channelId: plugin.id });
      }
      tools.push(...resolved);
    }
  }
  return tools;
}

type ChannelPromptParams = {
  cfg?: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
};

function resolveEnabledPromptChannelId(params: ChannelPromptParams) {
  const channelId = normalizeAnyChannelId(params.channel);
  return channelId && isAccountEnabled(params.cfg?.channels?.[channelId]) ? channelId : undefined;
}

export function resolveChannelMessageToolHints(params: ChannelPromptParams): string[] {
  const channelId = resolveEnabledPromptChannelId(params);
  if (!channelId) {
    return [];
  }
  const resolve = getChannelPlugin(channelId)?.agentPrompt?.messageToolHints;
  if (!resolve) {
    return [];
  }
  const cfg = params.cfg ?? {};
  return normalizeStringEntries(resolve({ cfg, accountId: params.accountId }));
}

export function resolveChannelPromptCapabilities(params: ChannelPromptParams): string[] {
  const channelId = resolveEnabledPromptChannelId(params);
  if (!channelId) {
    return [];
  }
  const plugin = getChannelPlugin(channelId);
  const cfg = params.cfg ?? {};
  const capabilities = normalizeStringEntries(
    plugin?.agentPrompt?.messageToolCapabilities?.({ cfg, accountId: params.accountId }) ?? [],
  );
  if (channelPluginHasNativeApprovalPromptUi(plugin)) {
    capabilities.push(NATIVE_APPROVAL_PROMPT_RUNTIME_CAPABILITY);
  }
  return capabilities;
}

export function resolveChannelReactionGuidance(
  params: ChannelPromptParams,
): { level: "minimal" | "extensive"; channel: string } | undefined {
  const channelId = resolveEnabledPromptChannelId(params);
  if (!channelId) {
    return undefined;
  }
  const resolve = getChannelPlugin(channelId)?.agentPrompt?.reactionGuidance;
  if (!resolve) {
    return undefined;
  }
  const cfg = params.cfg ?? {};
  const resolved = resolve({ cfg, accountId: params.accountId });
  if (!resolved?.level) {
    return undefined;
  }
  return {
    level: resolved.level,
    channel: resolved.channelLabel?.trim() || channelId,
  };
}
