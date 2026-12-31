import {
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { resolveBaseConversationId } from "../../channels/plugins/session-conversation.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { resolveActionDeliveryTargetAlias } from "./message-action-spec.js";
import { normalizeTargetForProvider } from "./target-normalization.js";
import { formatTargetDisplay, lookupDirectoryDisplay } from "./target-resolver.js";

export type CrossContextDecoration = {
  prefix: string;
  suffix: string;
  presentationBuilder?: (message: string) => MessagePresentation;
};

function normalizeTarget(channel: ChannelId, raw: string): string | undefined {
  return normalizeTargetForProvider(channel, raw) ?? raw.trim();
}

export function matchesCurrentTarget(params: {
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
  matchesToolContextTarget?: ChannelThreadingAdapter["matchesToolContextTarget"];
}): boolean {
  const { channel, target, toolContext } = params;
  if (!toolContext) {
    return false;
  }
  if (params.matchesToolContextTarget?.({ target, toolContext })) {
    return true;
  }
  const normalizedTarget = normalizeTarget(channel, target);
  return [toolContext.currentMessagingTarget, toolContext.currentChannelId].some(
    (current) => current?.trim() && normalizeTarget(channel, current) === normalizedTarget,
  );
}

function isCrossContextTarget(params: {
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
}): boolean {
  const { channel, target, toolContext } = params;
  const hasCurrentTarget =
    toolContext?.currentMessagingTarget?.trim() || toolContext?.currentChannelId?.trim();
  return Boolean(
    hasCurrentTarget &&
    normalizeTarget(channel, target) &&
    !matchesCurrentTarget({
      ...params,
      matchesToolContextTarget: getChannelPlugin(channel)?.threading?.matchesToolContextTarget,
    }),
  );
}

function mergeMessagePolicy<T extends object>(global: T | undefined, agent: T | undefined) {
  return global || agent ? { ...global, ...agent } : undefined;
}

export function resolveEffectiveMessageToolsConfig(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
}): MessageToolsConfig | undefined {
  const { cfg, agentId } = params;
  const trimmedAgentId = agentId?.trim();
  const globalConfig = cfg.tools?.message;
  if (!trimmedAgentId) {
    return globalConfig;
  }
  const agentConfig = resolveAgentConfig(cfg, trimmedAgentId)?.tools?.message;
  if (!agentConfig) {
    return globalConfig;
  }
  const crossContext = mergeMessagePolicy(globalConfig?.crossContext, agentConfig.crossContext);
  const confineChatTypes = [
    ...new Set([
      ...(globalConfig?.crossContext?.confineChatTypes ?? []),
      ...(agentConfig.crossContext?.confineChatTypes ?? []),
    ]),
  ];
  return {
    ...globalConfig,
    ...agentConfig,
    crossContext: crossContext
      ? {
          ...crossContext,
          ...(confineChatTypes.length > 0 ? { confineChatTypes } : {}),
          marker: mergeMessagePolicy(
            globalConfig?.crossContext?.marker,
            agentConfig.crossContext?.marker,
          ),
        }
      : undefined,
    broadcast: mergeMessagePolicy(globalConfig?.broadcast, agentConfig.broadcast),
    actions: mergeMessagePolicy(globalConfig?.actions, agentConfig.actions),
  };
}

export function resolveAllowedMessageActions(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
}): string[] | undefined {
  const allow = resolveEffectiveMessageToolsConfig(params)?.actions?.allow;
  if (!allow) {
    return undefined;
  }
  const normalized = normalizeUniqueStringEntries(allow);
  return normalized.length > 0 ? normalized : undefined;
}

export function enforceMessageActionAllowlist(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
  action: ChannelMessageActionName;
}): void {
  const allowed = resolveAllowedMessageActions(params);
  if (!allowed || allowed.includes(params.action)) {
    return;
  }
  throw new MessageActionDeniedError(
    `Message action "${params.action}" is disabled for this agent.`,
    "message_action_disabled",
    "message-actions:allowlist",
  );
}

function resolveConfinementReason(
  crossContext: MessageToolsConfig["crossContext"],
  toolContext: InternalChannelThreadingToolContext | undefined,
): string | undefined {
  const confinedTypes = crossContext?.confineChatTypes;
  if (!confinedTypes?.length) {
    return undefined;
  }
  const sourceType = toolContext?.currentChatType;
  const routing = sourceType === undefined ? toolContext?.inferredRoutingChatType : undefined;
  const chatType = sourceType ?? routing?.chatType;
  if (chatType !== undefined && confinedTypes.includes(chatType)) {
    return ` tools.message.crossContext.confineChatTypes keeps ${chatType} turns in their current conversation.`;
  }
  return routing && !routing.confirmed
    ? ` tools.message.crossContext.confineChatTypes confines this call because the kind of the conversation its headers bind could not be confirmed (its target reads as ${chatType ?? "unknown"}).`
    : undefined;
}

function sharesCurrentConversation(
  channel: ChannelId,
  target: string,
  toolContext: ChannelThreadingToolContext | undefined,
): boolean {
  const toBase = (value: string) =>
    resolveBaseConversationId(channel, normalizeTarget(channel, value) ?? value);
  return [toolContext?.currentChannelId, toolContext?.currentMessagingTarget].some(
    (current) =>
      current?.trim() &&
      matchesCurrentTarget({
        channel,
        target: toBase(target),
        toolContext: {
          ...toolContext,
          currentChannelId: toBase(current),
          currentMessagingTarget: undefined,
        },
        matchesToolContextTarget: getChannelPlugin(channel)?.threading?.matchesToolContextTarget,
      }),
  );
}

function readNativeChatIds(
  channel: ChannelId,
  action: ChannelMessageActionName,
  args: Record<string, unknown>,
): string[] {
  const keys = ["channelId", "chatId", "chat_id", "roomId", "room_id"];
  if (action === "react" && !getChannelPlugin(channel)?.threading?.buildToolContext) {
    keys.push("threadId");
  }
  return keys.flatMap((key) => normalizeOptionalStringifiedId(args[key]) ?? []);
}

export function enforceCrossContextPolicy(params: {
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: InternalChannelThreadingToolContext;
  cfg: OpenClawConfig;
  agentId?: string | null;
}): void {
  const messageConfig = resolveEffectiveMessageToolsConfig(params);
  const confinement = resolveConfinementReason(messageConfig?.crossContext, params.toolContext);
  const confinesReaction =
    confinement !== undefined && (params.action === "react" || params.action === "unsend");
  if (!resolveChannelMessageActionFacts(params.action)?.crossContext && !confinesReaction) {
    return;
  }

  const currentProvider = params.toolContext?.currentChannelProvider;
  const allowWithinProvider =
    !confinement && messageConfig?.crossContext?.allowWithinProvider !== false;
  const allowAcrossProviders =
    !confinement && messageConfig?.crossContext?.allowAcrossProviders !== false;

  if (currentProvider && currentProvider !== params.channel) {
    if (!allowAcrossProviders) {
      throw new MessageActionDeniedError(
        `Cross-context messaging denied: action=${params.action} target provider "${params.channel}" while bound to "${currentProvider}".${confinement ?? ""}`,
        "message_cross_context_denied",
        "message-cross-context:provider",
      );
    }
    return;
  }

  if (allowWithinProvider) {
    return;
  }

  const currentTarget =
    params.toolContext?.currentChannelId?.trim() ??
    params.toolContext?.currentMessagingTarget?.trim();
  if (!currentTarget) {
    return;
  }

  const targetKeys =
    params.action === "thread-reply" || params.action === "thread-create"
      ? ["channelId", "to"]
      : ["to", "channelId"];
  let target: string | undefined;
  for (const key of targetKeys) {
    target = normalizeOptionalString(params.args[key]);
    if (target) {
      break;
    }
  }
  const threadId = normalizeOptionalString(params.args.threadId);
  const threading = getChannelPlugin(params.channel)?.threading;
  if (
    threadId &&
    (params.action === "send" ||
      params.action === "upload-file" ||
      params.action === "poll" ||
      params.action === "thread-reply" ||
      // Only channels with target-addressed threads rewrite sticker `to` via `threadId`;
      // side-band topic channels resolve sticker topics from provider-specific params.
      (params.action === "sticker" && Boolean(threading?.isThreadAddressedByTarget)))
  ) {
    target =
      threading?.resolveCurrentChannelId?.({
        to: target ?? currentTarget,
        threadId,
      }) ?? target;
  }
  // A plugin's native destination alias names the chat its handler acts on even next to
  // a target (Telegram topic chatId), so it must pass the same check on its own.
  const { target: _target, to: _to, ...aliasArgs } = params.args;
  const aliasSpec = getChannelPlugin(params.channel)?.actions?.messageActionTargetAliases?.[
    params.action
  ];
  const aliasTarget = aliasSpec
    ? resolveActionDeliveryTargetAlias(params.action, aliasArgs, {
        channel: params.channel,
        aliasSpec,
      })
    : undefined;
  const nativeTargets =
    confinement && !aliasTarget
      ? readNativeChatIds(params.channel, params.action, params.args)
      : [];
  const switchDenies =
    messageConfig?.crossContext?.allowWithinProvider === false && !confinesReaction;
  const leavesConversation = (candidate: string) =>
    confinement !== undefined &&
    !sharesCurrentConversation(params.channel, candidate, params.toolContext);
  const isCrossContext = (candidate: string) =>
    isCrossContextTarget({
      channel: params.channel,
      target: candidate,
      toolContext: params.toolContext,
    });
  const deniedTarget =
    [target, aliasTarget].find(
      (candidate): candidate is string =>
        candidate !== undefined &&
        isCrossContext(candidate) &&
        (switchDenies || leavesConversation(candidate)),
    ) ??
    nativeTargets.find((candidate) => isCrossContext(candidate) && leavesConversation(candidate));
  if (!deniedTarget) {
    return;
  }

  throw new MessageActionDeniedError(
    `Cross-context messaging denied: action=${params.action} target="${deniedTarget}" while bound to "${currentTarget}" (channel=${params.channel}).${leavesConversation(deniedTarget) ? confinement : ""}`,
    "message_cross_context_denied",
    "message-cross-context:target",
  );
}

export async function buildCrossContextDecoration(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
  accountId?: string | null;
  agentId?: string | null;
}): Promise<CrossContextDecoration | null> {
  const currentTarget =
    params.toolContext?.currentChannelId ?? params.toolContext?.currentMessagingTarget;
  if (
    !currentTarget ||
    params.toolContext?.skipCrossContextDecoration ||
    !isCrossContextTarget(params)
  ) {
    return null;
  }

  const markerConfig = resolveEffectiveMessageToolsConfig(params)?.crossContext?.marker;
  if (markerConfig?.enabled === false) {
    return null;
  }

  const currentName =
    (await lookupDirectoryDisplay({
      cfg: params.cfg,
      channel: params.channel,
      targetId: currentTarget,
      accountId: params.accountId ?? undefined,
    })) ?? currentTarget;
  const originLabel = formatTargetDisplay({
    channel: params.channel,
    target: currentTarget,
    display: currentName,
  });
  const prefixTemplate = markerConfig?.prefix ?? "[from {channel}] ";
  const suffixTemplate = markerConfig?.suffix ?? "";
  const prefix = prefixTemplate.replaceAll("{channel}", originLabel);
  const suffix = suffixTemplate.replaceAll("{channel}", originLabel);

  const buildPresentation = getChannelPlugin(params.channel)?.messaging
    ?.buildCrossContextPresentation;
  const presentationBuilder = buildPresentation
    ? (message: string) =>
        buildPresentation({
          originLabel,
          message,
          cfg: params.cfg,
          accountId: params.accountId ?? undefined,
        })
    : undefined;

  return { prefix, suffix, presentationBuilder };
}

export function shouldApplyCrossContextMarker(action: ChannelMessageActionName): boolean {
  return resolveChannelMessageActionFacts(action)?.crossContext === "marker";
}

export function applyCrossContextDecoration(params: {
  message: string;
  decoration: CrossContextDecoration;
  preferPresentation: boolean;
}): {
  message: string;
  presentation?: MessagePresentation;
} {
  const buildPresentation = params.decoration.presentationBuilder;
  if (params.preferPresentation && buildPresentation) {
    return {
      message: params.message,
      presentation: buildPresentation(params.message),
    };
  }
  return { message: `${params.decoration.prefix}${params.message}${params.decoration.suffix}` };
}
