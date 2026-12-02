// Internal source-reply policy is shared by message execution and CLI delivery capture.
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { SourceReplyDeliveryMode } from "../../auto-reply/get-reply-options.types.js";
import type { ChannelThreadingToolContext } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseSessionDeliveryRoute } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { resolveOutboundChannelPlugin } from "./channel-resolution.js";
import { isConfiguredChannel, listConfiguredMessageChannels } from "./channel-selection.js";

type InternalSourceReplySinkInput = {
  cfg: OpenClawConfig;
  action: string;
  toolContext?: ChannelThreadingToolContext;
  sessionKey?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
};

function hasNonSourceRoute(
  input: InternalSourceReplySinkInput,
  params: Record<string, unknown>,
): boolean {
  const channel = normalizeOptionalLowercaseString(params.channel);
  const targets = [
    params.target,
    params.to,
    params.channelId,
    ...(Array.isArray(params.targets) ? params.targets : []),
  ]
    .map((target) => normalizeOptionalString(target))
    .filter((target) => target !== undefined);
  if (
    normalizeMessageChannel(input.toolContext?.currentChannelProvider) !==
      INTERNAL_MESSAGE_CHANNEL ||
    (channel && channel !== INTERNAL_MESSAGE_CHANNEL)
  ) {
    return Boolean(channel || targets.length);
  }
  // Naming WebChat or this conversation still uses its existing private sink,
  // not an outbound channel. Never redirect a different destination into it.
  const sourceTargets = new Set(
    [
      input.sessionKey,
      input.toolContext?.currentChannelId,
      input.toolContext?.currentMessagingTarget,
    ].map((target) => normalizeOptionalString(target)),
  );
  return targets.some((target) => !sourceTargets.has(target));
}

function hasCurrentSourceReplyContext(input: InternalSourceReplySinkInput): boolean {
  const provider = normalizeOptionalLowercaseString(input.toolContext?.currentChannelProvider);
  if (!provider) {
    return false;
  }
  if (provider === INTERNAL_MESSAGE_CHANNEL) {
    // The message tool replaces ambient webchat context with an external route
    // encoded in the session key. Do not classify that route as a private sink.
    const route = parseSessionDeliveryRoute(input.sessionKey);
    const channel = route ? normalizeMessageChannel(route.channel) : undefined;
    return !channel || channel === INTERNAL_MESSAGE_CHANNEL;
  }
  const currentMessageId = input.toolContext?.currentMessageId;
  return Boolean(
    normalizeOptionalString(input.toolContext?.currentChannelId) ||
    normalizeOptionalString(input.toolContext?.currentMessagingTarget) ||
    normalizeOptionalString(input.toolContext?.currentThreadTs) ||
    (typeof currentMessageId === "number" && Number.isFinite(currentMessageId)) ||
    normalizeOptionalString(currentMessageId),
  );
}

/** Return whether this send resolves to the private current-run source-reply sink. */
export async function shouldUseInternalSourceReplySink(
  input: InternalSourceReplySinkInput,
  params: Record<string, unknown>,
): Promise<boolean> {
  const hasCurrentSourceRoute =
    input.action === "send" &&
    input.sourceReplyDeliveryMode === "message_tool_only" &&
    hasCurrentSourceReplyContext(input) &&
    Boolean(input.sessionKey?.trim()) &&
    !hasNonSourceRoute(input, params);
  if (!hasCurrentSourceRoute) {
    return false;
  }
  if (
    !normalizeOptionalString(input.toolContext?.currentChannelId) &&
    !normalizeOptionalString(input.toolContext?.currentMessagingTarget)
  ) {
    return true;
  }
  // Configured current-source channels can infer the target and deliver through
  // the normal plugin path; the sink is only the private fallback.
  const provider = normalizeMessageChannel(input.toolContext?.currentChannelProvider);
  if (
    !provider ||
    provider === INTERNAL_MESSAGE_CHANNEL ||
    !isConfiguredChannel(input.cfg, provider) ||
    !resolveOutboundChannelPlugin({ channel: provider, cfg: input.cfg, allowBootstrap: true })
  ) {
    return true;
  }
  const configuredChannels = await listConfiguredMessageChannels(input.cfg);
  return !configuredChannels.some((channel) => channel === provider);
}
