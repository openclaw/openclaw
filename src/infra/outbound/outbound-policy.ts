import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { readToolStringParam } from "../../agents/tools/common.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { resolveSessionConversation } from "../../channels/plugins/session-conversation.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { resolveAndApplyOutboundThreadId } from "./message-action-threading.js";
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

function isCrossContextTarget(params: {
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
}): boolean {
  if (
    params.toolContext &&
    getChannelPlugin(params.channel)?.threading?.matchesToolContextTarget?.({
      target: params.target,
      toolContext: params.toolContext,
    })
  ) {
    return false;
  }
  const currentTargets = [
    params.toolContext?.currentMessagingTarget?.trim(),
    params.toolContext?.currentChannelId?.trim(),
  ].filter((target): target is string => Boolean(target));
  if (currentTargets.length === 0) {
    return false;
  }
  const normalizedTarget = normalizeTarget(params.channel, params.target);
  if (!normalizedTarget) {
    return false;
  }
  return !currentTargets.some(
    (currentTarget) => normalizeTarget(params.channel, currentTarget) === normalizedTarget,
  );
}

/**
 * Names the current conversation as destinations are judged. A source may carry its thread apart
 * from its target (`/tools/invoke` binds a chat and a thread through separate headers), and the
 * channel's source-reply matcher then also accepts the bare parent chat, which a resolved
 * destination without that thread no longer is.
 */
function resolveJudgedSourceContext(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext,
): ChannelThreadingToolContext {
  const threadId = toolContext.currentThreadTs?.trim();
  const resolveCurrentChannelId = getChannelPlugin(channel)?.threading?.resolveCurrentChannelId;
  if (!threadId || !resolveCurrentChannelId) {
    return toolContext;
  }
  const withThread = (current: string | undefined) => {
    const to = current?.trim();
    return to ? (resolveCurrentChannelId({ to, threadId }) ?? to) : current;
  };
  return {
    ...toolContext,
    currentChannelId: withThread(toolContext.currentChannelId),
    currentMessagingTarget: withThread(toolContext.currentMessagingTarget),
  };
}

// Delivery sends these into the conversation their thread selects.
const THREAD_DELIVERY_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "send",
  "poll",
  "thread-reply",
]);
// These change the conversation their thread names but act through the base chat target, so
// both must be current. Other actions' thread ids are ignored by their channels (#213048).
const THREAD_TARGET_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set(["topic-edit"]);
// A new topic is a sibling conversation in the parent chat, whatever topic the request names.
const PARENT_CONVERSATION_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "topic-create",
]);

/** Lists the conversations an action's effect can reach; each must be the current one. */
function resolveJudgedTargets(
  params: Parameters<typeof enforceCrossContextPolicy>[0],
  requestedTarget: string | undefined,
  currentTarget: string,
): string[] {
  const delivers = THREAD_DELIVERY_ACTIONS.has(params.action);
  if (!requestedTarget && !delivers) {
    return [];
  }
  if (requestedTarget && PARENT_CONVERSATION_ACTIONS.has(params.action)) {
    const parent =
      resolveSessionConversation({ channel: params.channel, kind: "group", rawId: requestedTarget })
        ?.baseConversationId ?? requestedTarget;
    return [parent, requestedTarget];
  }
  if (requestedTarget && !delivers && !THREAD_TARGET_ACTIONS.has(params.action)) {
    return [requestedTarget];
  }
  // Some transports address a thread as a separate conversation. Judge the explicit or
  // inherited thread delivery will apply, on a copy so policy never writes action params.
  const threading = getChannelPlugin(params.channel)?.threading;
  const to = requestedTarget ?? currentTarget;
  const threadId = threading?.resolveCurrentChannelId
    ? resolveAndApplyOutboundThreadId(
        { ...params.args },
        {
          cfg: params.cfg,
          to,
          accountId: readToolStringParam(params.args, "accountId"),
          toolContext: params.toolContext,
          resolveAutoThreadId: threading.resolveAutoThreadId,
        },
      )
    : undefined;
  const threadedTarget = threadId
    ? (threading?.resolveCurrentChannelId?.({ to, threadId }) ?? requestedTarget)
    : requestedTarget;
  // A thread is not authority for an effect outside it: other actions must also request the
  // current conversation, and a thread they carry can only narrow that.
  const judged = delivers ? [threadedTarget] : [requestedTarget, threadedTarget];
  return judged.filter((target): target is string => target !== undefined);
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
  // Agent message-tool policy is an override layer; nested policy groups must merge independently.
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

/**
 * Rejects disabled message actions before channel-specific send handling runs.
 */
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

/**
 * Enforces source-provider policy independently of channel/thread target availability.
 */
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

  const crossContext = resolveEffectiveMessageToolsConfig(params)?.crossContext;
  // Doctor moves the shipped allowCrossContextSend flag into this canonical policy.
  // Runtime must not keep a second legacy interpretation path here.
  const currentProvider = params.toolContext?.currentChannelProvider;
  // Confinement keys on the host-reported conversation kind; turns without one are not confined.
  const chatType = params.toolContext?.currentChatType;
  const confined =
    chatType !== undefined && crossContext?.confineChatTypes?.includes(chatType) === true;
  const confinedReason = confined
    ? ` tools.message.crossContext.confineChatTypes keeps ${chatType} turns in their current conversation.`
    : "";
  const allowWithinProvider = !confined && crossContext?.allowWithinProvider !== false;
  const allowAcrossProviders = !confined && crossContext?.allowAcrossProviders !== false;

  // Provider mismatch is stronger than target mismatch; normalize targets only within one provider.
  if (currentProvider && currentProvider !== params.channel) {
    if (!allowAcrossProviders) {
      throw new MessageActionDeniedError(
        `Cross-context messaging denied: action=${params.action} target provider "${params.channel}" while bound to "${currentProvider}".${confinedReason}`,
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
  const sourceContext =
    params.toolContext && resolveJudgedSourceContext(params.channel, params.toolContext);
  const deniedTarget = resolveJudgedTargets(params, target, currentTarget).find((candidate) =>
    isCrossContextTarget({
      channel: params.channel,
      target: candidate,
      toolContext: sourceContext,
    }),
  );
  if (!deniedTarget) {
    return;
  }

  const boundTarget =
    sourceContext?.currentChannelId?.trim() ??
    sourceContext?.currentMessagingTarget?.trim() ??
    currentTarget;
  throw new MessageActionDeniedError(
    `Cross-context messaging denied: action=${params.action} target="${deniedTarget}" while bound to "${boundTarget}" (channel=${params.channel}).${confinedReason}`,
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
  // Direct tool sends are authored for their destination, not forwarded from a bound context.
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
  // Don't force group formatting here; currentChannelId can be a DM or a group.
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
