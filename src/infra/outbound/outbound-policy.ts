import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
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

const THREAD_DELIVERY_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "send",
  "upload-file",
  "poll",
  "sticker",
  "dice",
  "thread-reply",
]);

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

/**
 * Name the conversation a delivery lands in and the ones the run is bound to, both as the
 * channel's sender places them. An address alone cannot answer this: a thread parameter
 * overrides the topic in it, and a bare chat inherits the source thread.
 */
function resolveDeliveryConversations(params: {
  plugin: ReturnType<typeof getChannelPlugin>;
  to: string;
  args: Record<string, unknown>;
  toolContext?: ChannelThreadingToolContext;
}): { destination: string; sources: string[] } | undefined {
  const { plugin, toolContext } = params;
  const resolve = (to: string, args: Record<string, unknown>) =>
    plugin?.messaging?.prepareOutboundConversationPermissionKeys?.({
      to,
      // The hook records the thread it selects on its params.
      params: { ...args },
      toolContext,
    })[0];
  const destination = resolve(params.to, params.args);
  if (destination === undefined) {
    return undefined;
  }
  const sources = [toolContext?.currentMessagingTarget, toolContext?.currentChannelId].flatMap(
    (source) => (source?.trim() && resolve(source, {})) || [],
  );
  return { destination, sources };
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
  return {
    ...globalConfig,
    ...agentConfig,
    crossContext: crossContext
      ? {
          ...crossContext,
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

export function enforceCrossContextPolicy(params: {
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: ChannelThreadingToolContext;
  cfg: OpenClawConfig;
  agentId?: string | null;
}): void {
  if (!resolveChannelMessageActionFacts(params.action)?.crossContext) {
    return;
  }

  const messageConfig = resolveEffectiveMessageToolsConfig(params);
  const currentProvider = params.toolContext?.currentChannelProvider;
  const allowWithinProvider = messageConfig?.crossContext?.allowWithinProvider !== false;
  const allowAcrossProviders = messageConfig?.crossContext?.allowAcrossProviders !== false;

  if (currentProvider && currentProvider !== params.channel) {
    if (!allowAcrossProviders) {
      throw new MessageActionDeniedError(
        `Cross-context messaging denied: action=${params.action} target provider "${params.channel}" while bound to "${currentProvider}".`,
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
  const plugin = getChannelPlugin(params.channel);
  const deliversToThread = THREAD_DELIVERY_ACTIONS.has(params.action);
  const conversations = deliversToThread
    ? resolveDeliveryConversations({
        plugin,
        to: target ?? currentTarget,
        args: params.args,
        toolContext: params.toolContext,
      })
    : undefined;
  const threadId = normalizeOptionalString(params.args.threadId);
  const threading = plugin?.threading;
  if (
    threadId &&
    deliversToThread &&
    // Only channels with target-addressed threads rewrite sticker `to` via `threadId`;
    // side-band topic channels resolve sticker topics from provider-specific params.
    (params.action !== "sticker" || Boolean(threading?.isThreadAddressedByTarget))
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
  const aliasSpec = plugin?.actions?.messageActionTargetAliases?.[params.action];
  const aliasTarget = aliasSpec
    ? resolveActionDeliveryTargetAlias(params.action, aliasArgs, {
        channel: params.channel,
        aliasSpec,
      })
    : undefined;
  const leavesSource =
    conversations !== undefined && !conversations.sources.includes(conversations.destination);
  const deniedTarget = leavesSource
    ? conversations.destination
    : [conversations ? undefined : target, aliasTarget].find(
        (candidate): candidate is string =>
          candidate !== undefined &&
          isCrossContextTarget({
            channel: params.channel,
            target: candidate,
            toolContext: params.toolContext,
          }),
      );
  if (!deniedTarget) {
    return;
  }

  throw new MessageActionDeniedError(
    `Cross-context messaging denied: action=${params.action} target="${deniedTarget}" while bound to "${currentTarget}" (channel=${params.channel}).`,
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
