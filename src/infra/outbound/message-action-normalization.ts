import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isMessageToolSendActionName } from "../../agents/embedded-agent-messaging.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import type {
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  isDeliverableMessageChannel,
  isInternalNonDeliveryChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import {
  actionHasResourceReference,
  actionHasTarget,
  actionRequiresTarget,
  resolveActionDeliveryTargetAlias,
  type ActionDeliveryTargetAliasSpec,
} from "./message-action-spec.js";
import { missingMessageActionTargetError } from "./target-errors.js";

// Shared spellings only: Telegram's `messageThreadId` stays with its adapter, which reads it ahead
// of `threadId`, so another channel never turns it into its own thread selector.
const THREAD_ID_PARAM_KEYS = ["threadId", "thread_id"];
const TARGET_PARAM_KEYS = ["target", "to", "channelId"];

/**
 * Reads an id parameter as the string the core readers take. Provider readers may accept numbers
 * (Telegram's chat and thread readers do), but only an exact integer names one conversation or
 * thread; rounding any other number would act on one the caller did not name.
 */
function readExactIdParam(
  action: ChannelMessageActionName,
  key: string,
  value: unknown,
): string | undefined {
  if (typeof value !== "number") {
    return normalizeOptionalString(value);
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Action ${action} received a numeric ${key} that is not an exact id.`);
  }
  return String(value);
}

export function resolveImplicitMessageActionTarget(
  toolContext: ChannelThreadingToolContext | undefined,
  action?: ChannelMessageActionName,
): string | undefined {
  // Content replies follow the effective delivery route; message resources still
  // belong to the native conversation that supplied the inbound message.
  const candidates =
    isMessageToolSendActionName(action) || action === "poll"
      ? [toolContext?.currentMessagingTarget, toolContext?.currentChannelId]
      : [toolContext?.currentChannelId, toolContext?.currentMessagingTarget];
  for (const value of candidates) {
    const target = normalizeOptionalString(value);
    if (!target || isInternalNonDeliveryChannel(target)) {
      continue;
    }
    // A session can arrive bare or wrapped as a channel target; neither is
    // a transport destination. Keep searching for the real conversation.
    if (parseAgentSessionKey(target.replace(/^channel:/i, ""))) {
      continue;
    }
    return target;
  }
  return undefined;
}

export function normalizeMessageActionInput(params: {
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: ChannelThreadingToolContext;
  targetAliasSpec?: ActionDeliveryTargetAliasSpec | null;
  allowResourceOnly?: boolean;
}): Record<string, unknown> {
  const normalizedArgs = { ...params.args };
  const { action, toolContext } = params;
  // Shared param readers also accept `thread_id`. Fold both spellings into one string
  // `threadId` (core reads only strings) so cross-context policy, core delivery and the
  // provider all judge one thread. Compare them before the alias fold below drops
  // `thread_id`, or a conflicting spelling would be discarded instead of rejected.
  const threadIds = new Set(
    THREAD_ID_PARAM_KEYS.map((key) => readExactIdParam(action, key, normalizedArgs[key])),
  );
  threadIds.delete(undefined);
  // An explicit null threadId opts out of threading, so any other spelling contradicts it.
  if (threadIds.size > 1 || (threadIds.size === 1 && normalizedArgs.threadId === null)) {
    throw new Error(`Action ${action} received conflicting thread id values.`);
  }
  const [threadId] = threadIds;
  if (threadId && normalizedArgs.threadId !== threadId) {
    normalizedArgs.threadId = threadId;
  }
  // Parameter readers accept these spellings too. Normalize them before target
  // precedence can discard a canonical field and expose its fallback again.
  for (const [key, alias] of [
    ["channelId", "channel_id"],
    ["threadId", "thread_id"],
  ] as const) {
    if (!Object.hasOwn(normalizedArgs, alias) || params.targetAliasSpec?.aliases.includes(alias)) {
      continue;
    }
    if (!Object.hasOwn(normalizedArgs, key)) {
      normalizedArgs[key] = normalizedArgs[alias];
    }
    delete normalizedArgs[alias];
  }
  // The target fold below reads only strings, so numeric ids join the same contract.
  for (const key of TARGET_PARAM_KEYS) {
    if (typeof normalizedArgs[key] === "number") {
      normalizedArgs[key] = readExactIdParam(action, key, normalizedArgs[key]);
    }
  }
  const explicitChannel = normalizeOptionalString(normalizedArgs.channel) ?? "";
  const inferredChannel =
    explicitChannel || normalizeMessageChannel(toolContext?.currentChannelProvider) || "";

  const explicitTarget = normalizeOptionalString(normalizedArgs.target) ?? "";
  const hasExplicitTargets = Object.hasOwn(normalizedArgs, "targets");
  const hasLegacyTargetFields =
    typeof normalizedArgs.to === "string" || typeof normalizedArgs.channelId === "string";
  const legacyTarget =
    normalizeOptionalString(normalizedArgs.to) ??
    normalizeOptionalString(normalizedArgs.channelId) ??
    "";
  const targetAliasOptions = {
    channel: inferredChannel,
    aliasSpec: params.targetAliasSpec,
  };
  const deliveryAliasTarget = resolveActionDeliveryTargetAlias(
    action,
    normalizedArgs,
    targetAliasOptions,
  );
  const hasResourceReference = actionHasResourceReference(
    action,
    normalizedArgs,
    targetAliasOptions,
  );

  if (
    deliveryAliasTarget &&
    ((explicitTarget && deliveryAliasTarget !== explicitTarget) ||
      (legacyTarget && deliveryAliasTarget !== legacyTarget))
  ) {
    throw new Error(`Action ${action} received conflicting target and delivery alias values.`);
  }

  if (explicitTarget && hasLegacyTargetFields) {
    // Canonical `target` wins over old `to`/`channelId` aliases before validation.
    delete normalizedArgs.to;
    delete normalizedArgs.channelId;
  }

  if (!explicitTarget && !legacyTarget && deliveryAliasTarget) {
    normalizedArgs.target = deliveryAliasTarget;
  }

  if (!explicitTarget && actionRequiresTarget(action)) {
    if (legacyTarget) {
      normalizedArgs.target = legacyTarget;
      delete normalizedArgs.to;
      delete normalizedArgs.channelId;
    } else if (
      !hasExplicitTargets &&
      !deliveryAliasTarget &&
      (hasResourceReference || !actionHasTarget(action, normalizedArgs, targetAliasOptions))
    ) {
      const inferredTarget = resolveImplicitMessageActionTarget(toolContext, action);
      if (inferredTarget) {
        normalizedArgs.target = inferredTarget;
      }
    }
  }

  if (!explicitChannel && inferredChannel && isDeliverableMessageChannel(inferredChannel)) {
    normalizedArgs.channel = inferredChannel;
  }

  const target = normalizeOptionalString(normalizedArgs.target) ?? "";
  const hasLegacyTo = hasNonEmptyString(normalizedArgs.to);
  const hasLegacyChannelId = hasNonEmptyString(normalizedArgs.channelId);
  const mode = resolveChannelMessageActionFacts(action)?.targetMode ?? "none";

  if (mode !== "none" && (hasLegacyTo || hasLegacyChannelId)) {
    throw new Error("Use `target` instead of `to`/`channelId`.");
  } else if (mode === "none" && hasLegacyTo) {
    throw new Error("Use `target` for actions that accept a destination.");
  }

  if (target) {
    if (mode === "none") {
      throw new Error(`Action ${action} does not accept a target.`);
    }
    normalizedArgs[mode] = target;
  }
  const hasCanonicalTarget = [
    normalizedArgs.target,
    normalizedArgs.to,
    normalizedArgs.channelId,
  ].some((value) => Boolean(normalizeOptionalString(value)));
  if (
    actionRequiresTarget(action) &&
    (!actionHasTarget(action, normalizedArgs, targetAliasOptions) ||
      (hasResourceReference && !hasCanonicalTarget && !params.allowResourceOnly))
  ) {
    throw missingMessageActionTargetError(action, {
      hasCurrentSourceConversation: Boolean(
        resolveImplicitMessageActionTarget(toolContext, "send"),
      ),
    });
  }

  return normalizedArgs;
}
