import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { resolveActionThreadTarget } from "../../channels/plugins/thread-actions.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelPlugin,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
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

function isCrossContextTarget(
  params: {
    channel: ChannelId;
    target: string;
    toolContext?: ChannelThreadingToolContext;
  },
  threading: ChannelThreadingAdapter | undefined,
): boolean {
  if (
    params.toolContext &&
    threading?.matchesToolContextTarget?.({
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

export function resolveThreadContextTarget(
  to: string,
  rawThread: unknown,
  threading?: ChannelThreadingAdapter,
): string | undefined {
  const threadId =
    typeof rawThread === "number" && Number.isSafeInteger(rawThread)
      ? String(rawThread)
      : normalizeOptionalString(rawThread);
  return threadId ? threading?.resolveCurrentChannelId?.({ to, threadId }) : undefined;
}

type ActionTargetContext = {
  channel: ChannelId;
  plugin?: Pick<ChannelPlugin, "threading" | "actions" | "conversationBindings">;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
};

export function resolveActionContextTarget(params: ActionTargetContext, currentTarget?: string) {
  const { action, args, channel, plugin } = params;
  const threading = plugin?.threading;
  const preferChannel = resolveChannelMessageActionFacts(action)?.preferChannelId;
  const requested = readTrimmedStringAlias(
    args,
    preferChannel ? ["channelId", "to"] : ["to", "channelId"],
  );
  const aliasSpec = plugin?.actions?.messageActionTargetAliases?.[action];
  let native: string | undefined;
  if (aliasSpec) {
    const { target: _target, to: _to, ...aliases } = args;
    native = resolveActionDeliveryTargetAlias(action, aliases, { channel, aliasSpec });
  }
  const threadTarget = resolveActionThreadTarget(action, threading);
  const project = (to?: string) => {
    // Creation starts a sibling under the parent. Use the same parent for
    // binding and policy even when the caller supplied a qualified thread.
    if (to && threadTarget === "parent") {
      return (
        plugin?.conversationBindings?.resolveConversationRef?.({ conversationId: to })
          ?.parentConversationId ?? to
      );
    }
    return to && (threadTarget === "delivery" || threadTarget === "explicit")
      ? (resolveThreadContextTarget(to, args.threadId, threading) ?? to)
      : to;
  };
  const to = native ?? requested ?? currentTarget;
  const target = project(to);
  const additionalTarget = native && requested !== native ? project(requested) : undefined;
  // Some adapters expose the selected thread itself as a delivery alias.
  // Its matching parent still participates in account selection.
  const parent = additionalTarget && additionalTarget === target ? requested : to;
  return {
    target,
    parentTarget: threadTarget !== "parent" && target !== parent ? parent : undefined,
    additionalTarget,
  };
}

export function enforceCrossContextPolicy(
  params: ActionTargetContext & {
    toolContext?: ChannelThreadingToolContext;
    cfg: OpenClawConfig;
    agentId?: string | null;
  },
): void {
  const facts = resolveChannelMessageActionFacts(params.action);
  if (!facts?.crossContext) {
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

  const plugin = params.plugin ?? getChannelPlugin(params.channel);
  const threading = plugin?.threading;
  const { target, additionalTarget } = resolveActionContextTarget(
    { ...params, plugin },
    currentTarget,
  );
  const deniedTarget = [target, additionalTarget].find(
    (candidate): candidate is string =>
      candidate !== undefined &&
      isCrossContextTarget(
        { channel: params.channel, target: candidate, toolContext: params.toolContext },
        threading,
      ),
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
    !isCrossContextTarget(params, getChannelPlugin(params.channel)?.threading)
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
