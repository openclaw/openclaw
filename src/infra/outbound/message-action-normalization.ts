import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isMessageToolSendActionName } from "../../agents/embedded-agent-messaging.js";
import { readToolStringParam } from "../../agents/tools/common.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import type {
  ChannelMessageActionName,
  ChannelThreadingAdapter,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import { readSnakeCaseParamRaw } from "../../param-key.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { findCodeRegions, isInsideCode } from "../../shared/text/code-regions.js";
import { stripFormattedReasoningMessage } from "../../shared/text/formatted-reasoning-message.js";
import { parseInlineDirectives } from "../../utils/directive-tags.js";
import {
  isDeliverableMessageChannel,
  isInternalNonDeliveryChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import {
  actionHasResourceReference,
  actionHasTarget,
  actionRequiresTarget,
  readActionDestinationFields,
  resolveActionDeliveryTargetAlias,
  resolveActionThreadTarget,
  resolveNativeActionTarget,
  type ActionDeliveryTargetAliasSpec,
} from "./message-action-spec.js";
import { missingMessageActionTargetError } from "./target-errors.js";

const SEND_TEXT_ALIASES = ["SendMessage", "content", "text"] as const;

export function appendDistinctReplyText(message: string, addition: string): string {
  const text = addition.trim();
  if (!text || message.includes(text)) {
    return message;
  }
  return message.trim() ? `${message}\n\n${addition}` : addition;
}

export function parseMessageSendText(
  actionParams: Record<string, unknown>,
  options: { required?: boolean; includeCaption?: boolean } = {},
) {
  if (typeof actionParams.message !== "string" || !actionParams.message.trim()) {
    for (const alias of SEND_TEXT_ALIASES) {
      const value = actionParams[alias];
      if (typeof value === "string" && value.trim()) {
        actionParams.message = stripFormattedReasoningMessage(value);
        console.warn(`[message-tool] normalized alias "${alias}" to "message" for send action`);
        break;
      }
    }
  }
  const caption = readToolStringParam(actionParams, "caption", { trim: false }) ?? "";
  let message =
    readToolStringParam(actionParams, "message", {
      required: options.required,
      allowEmpty: true,
      trim: false,
    }) ?? "";
  if (options.includeCaption) {
    message = appendDistinctReplyText(message, caption);
  }
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  message = message.replace(/\\n/g, (match, offset: number) =>
    isInsideCode(offset, (codeRegions ??= findCodeRegions(message))) ? match : "\n",
  );
  if (!message.trim()) {
    message = caption.trim() ? caption : "";
  }

  return parseInlineDirectives(message, {
    stripAudioTag: true,
    stripReplyTags: true,
  });
}

export function resolveImplicitMessageActionTarget(
  toolContext: ChannelThreadingToolContext | undefined,
  action?: ChannelMessageActionName,
): string | undefined {
  const candidates =
    isMessageToolSendActionName(action) || action === "poll"
      ? [toolContext?.currentMessagingTarget, toolContext?.currentChannelId]
      : [toolContext?.currentChannelId, toolContext?.currentMessagingTarget];
  for (const value of candidates) {
    const target = normalizeOptionalString(value);
    if (!target || isInternalNonDeliveryChannel(target)) {
      continue;
    }
    if (parseAgentSessionKey(target.replace(/^channel:/i, ""))) {
      continue;
    }
    return target;
  }
  return undefined;
}

export function applyMessageThreadId(
  args: Record<string, unknown>,
  selected: string | number | undefined,
  delivery = true,
) {
  const id = selected ?? args.threadId;
  if (typeof id === "number") {
    if (!Number.isSafeInteger(id)) {
      throw new Error("Pass threadId as a string or safe integer.");
    }
    args.threadId = String(id);
  } else if (typeof id === "string") {
    const value = delivery ? id.trim() : id;
    if (value || !delivery) {
      args.threadId = value;
    } else {
      delete args.threadId;
    }
  }
}

export function normalizeMessageActionInput(params: {
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: ChannelThreadingToolContext;
  targetAliasSpec?: ActionDeliveryTargetAliasSpec | null;
  threading?: ChannelThreadingAdapter;
  allowResourceOnly?: boolean;
  directAdapter?: boolean;
}) {
  const normalizedArgs = { ...params.args };
  const facts = resolveChannelMessageActionFacts(params.action);
  const threadTarget = resolveActionThreadTarget(params.action, params.threading);
  const explicitThread = threadTarget === "explicit";
  if (explicitThread || facts?.preferChannelId) {
    // Keep numeric destinations in the same precedence and conflict checks as
    // strings. A lossy conversion here could select another chat or binding.
    for (const key of ["target", "to", "channelId", "channel_id"]) {
      const value = normalizedArgs[key];
      if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) {
          throw new Error(`Pass ${key} as a string or safe integer.`);
        }
        normalizedArgs[key] = String(value);
      }
    }
  }
  if (explicitThread) {
    for (const keys of [
      ["target", "to", "channelId", "channel_id"],
      ["threadId", "thread_id"],
    ]) {
      const fields = keys.filter((key) => normalizedArgs[key] != null);
      const values = fields.map((key) => {
        const value = normalizedArgs[key];
        if (typeof value !== "string" && typeof value !== "number") {
          throw new Error(`Action ${params.action} requires a string or number for ${key}.`);
        }
        return String(value).trim();
      });
      if (new Set(values).size > 1) {
        throw new Error(
          `Action ${params.action} received conflicting values for ${fields.join(", ")}. Pass one field or use matching IDs.`,
        );
      }
    }
  }
  for (const [key, alias] of [
    ["channelId", "channel_id"],
    ["threadId", "thread_id"],
  ] as const) {
    if (!Object.hasOwn(normalizedArgs, alias) || params.targetAliasSpec?.aliases.includes(alias)) {
      continue;
    }
    if (!Object.hasOwn(normalizedArgs, key) || (explicitThread && normalizedArgs[key] == null)) {
      normalizedArgs[key] = normalizedArgs[alias];
    }
    delete normalizedArgs[alias];
  }
  const { action, toolContext } = params;
  const explicitChannel = normalizeOptionalString(normalizedArgs.channel) ?? "";
  const inferredChannel =
    explicitChannel || normalizeMessageChannel(toolContext?.currentChannelProvider) || "";

  // Direct adapters read channelId, then to, before a generic target.
  // The message tool instead consumes string aliases when target is present.
  // Numeric channel IDs still reach the native reader unless to is a string.
  const rawChannelId = Object.hasOwn(params.args, "channelId")
    ? params.args.channelId
    : params.args.channel_id;
  const preferNative =
    facts?.preferChannelId &&
    (params.directAdapter ||
      (typeof rawChannelId === "number" && typeof params.args.to !== "string"));
  const legacyTarget = readActionDestinationFields(normalizedArgs, preferNative);
  if (preferNative && legacyTarget) {
    normalizedArgs.target = legacyTarget;
  }
  const explicitTarget = normalizeOptionalString(normalizedArgs.target) ?? "";
  const hasExplicitTargets = Object.hasOwn(normalizedArgs, "targets");
  const hasLegacyTargetFields =
    typeof normalizedArgs.to === "string" || typeof normalizedArgs.channelId === "string";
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

  if (
    action === "thread-list" &&
    (explicitTarget ||
      deliveryAliasTarget ||
      readSnakeCaseParamRaw(normalizedArgs, "pageToken") != null) &&
    (normalizedArgs.guildId != null ||
      normalizedArgs.guild_id != null ||
      normalizedArgs.channelId != null ||
      readBooleanParam(normalizedArgs, "includeArchived") ||
      normalizedArgs.before != null)
  ) {
    throw new Error("Choose a conversation target and pageToken or guild filters for thread-list.");
  }

  if (explicitTarget && hasLegacyTargetFields) {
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
      !explicitThread &&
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
  const mode = facts?.targetMode ?? "none";

  if (mode !== "none" && (hasLegacyTo || hasLegacyChannelId)) {
    throw new Error("Use `target` instead of `to`/`channelId`.");
  } else if (mode === "none" && hasLegacyTo) {
    throw new Error("Use `target` for actions that accept a destination.");
  }

  if (target) {
    if (mode === "none" && !facts?.optionalTarget) {
      throw new Error(`Action ${action} does not accept a target.`);
    }
    normalizedArgs[mode === "none" ? "to" : mode] = target;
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

  // A quoted post can supersede an inherited root. Select it before the
  // first validation and account lookup, with structured replyTo taking priority.
  if (
    action === "send" &&
    params.threading?.deliveryThreadIds?.send &&
    !normalizedArgs.replyTo &&
    ["message", "caption", ...SEND_TEXT_ALIASES].some((key) => {
      const text = normalizedArgs[key];
      return typeof text === "string" && text.includes("[[");
    })
  ) {
    const { replyToId } = parseMessageSendText(normalizedArgs);
    if (replyToId) {
      normalizedArgs.replyTo = replyToId;
    }
  }

  // A native ID can override an alias. Binding must see the same choice as delivery.
  const selected =
    explicitThread || threadTarget === "delivery"
      ? params.threading?.deliveryThreadIds?.[action]?.(normalizedArgs)
      : undefined;
  if (typeof selected === "function") {
    if (!target || mode !== "to" || !params.threading?.resolveCurrentChannelId) {
      throw new Error("A scoped thread ID requires a resolvable recipient.");
    }
  } else if (explicitThread || threadTarget === "delivery") {
    applyMessageThreadId(normalizedArgs, selected, !explicitThread);
  }
  // For adapters that project threads into conversation IDs, a directory name
  // must become the actual recipient before binding, even on a context-free CLI call.
  const threadRecipient =
    target &&
    params.threading?.resolveCurrentChannelId &&
    (threadTarget === "delivery" || threadTarget === "explicit" || threadTarget === "parent")
      ? {
          target,
          toolContext,
          selectAfterLookup: typeof selected === "function" ? selected : undefined,
          resolveAutoThreadId:
            threadTarget === "delivery" ? params.threading.resolveAutoThreadId : undefined,
          nativeTarget: resolveNativeActionTarget(action, normalizedArgs, targetAliasOptions),
        }
      : undefined;
  return { args: normalizedArgs, threadRecipient };
}
