// Internal source-reply policy is shared by message execution and CLI delivery capture.
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { readToolStringParam } from "../../agents/tools/common.js";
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
  /** The session the producing run writes to. */
  sessionKey?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
};

export function hasExternalRouteParam(
  input: Pick<InternalSourceReplySinkInput, "toolContext" | "sessionKey">,
  params: Record<string, unknown>,
): boolean {
  if (
    Array.isArray(params.targets) &&
    params.targets.some((value) => normalizeOptionalString(value))
  ) {
    return true;
  }
  const channel = readToolStringParam(params, "channel");
  const targets = ["target", "to", "channelId"].map((key) => readToolStringParam(params, key));
  if (!channel && !targets.some(Boolean)) {
    return false;
  }
  // Route hints may restate the admitted WebChat source, never select a new one.
  return (
    normalizeMessageChannel(input.toolContext?.currentChannelProvider) !==
      INTERNAL_MESSAGE_CHANNEL ||
    (channel !== undefined && normalizeMessageChannel(channel) !== INTERNAL_MESSAGE_CHANNEL) ||
    targets.some((target) => target !== undefined && target !== input.sessionKey) ||
    ["accountId", "threadId", "replyTo"].some(
      (key) => readToolStringParam(params, key) !== undefined,
    )
  );
}

function hasCurrentSourceReplyContext(input: InternalSourceReplySinkInput): boolean {
  const provider = normalizeOptionalLowercaseString(input.toolContext?.currentChannelProvider);
  if (!provider) {
    return false;
  }
  if (provider === INTERNAL_MESSAGE_CHANNEL) {
    // A WebChat ingress binding takes precedence over a route encoded in the session key.
    if (input.sessionKey && input.toolContext?.currentChannelId === input.sessionKey) {
      return true;
    }
    // Only ambient WebChat context infers an external route from the key.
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
    !hasExternalRouteParam(input, params);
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
    !resolveOutboundChannelPlugin({
      channel: provider,
      cfg: input.cfg,
      allowBootstrap: true,
      action: "send",
    })
  ) {
    return true;
  }
  const configuredChannels = await listConfiguredMessageChannels(input.cfg, "send");
  return !configuredChannels.some((channel) => channel === provider);
}
