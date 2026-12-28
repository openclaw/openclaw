import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isChannelAccountExplicitlyDisabled } from "../../channels/account-config-enabled.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { QueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { resolveChannelAccountKey } from "../../routing/account-lookup.js";
import { isTrustedSecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";

export type ExecReplyOrigin = Readonly<{
  sessionId: string;
  lifecycleRevision?: string;
  operatorSource?: QueuedOperatorRecoverySource;
}>;

export function outboundRouteBinding(
  cfg: OpenClawConfig,
  route: DeliveryContext | undefined,
  purpose?: "private-parent" | "recovery",
): string {
  if (
    !route?.channel ||
    !route.accountId ||
    isChannelAccountExplicitlyDisabled({ cfg, channel: route.channel, accountId: route.accountId })
  ) {
    return "";
  }
  const channel = asOptionalRecord(cfg.channels?.[route.channel]);
  const sender = resolveChannelAccountKey(
    asOptionalRecord(channel?.accounts),
    route.accountId,
    route.channel,
  );
  const adapter = getLoadedChannelPluginForRead(route.channel)?.config;
  const binding = [channelRouteDedupeKey(route), sender];
  if (purpose === "private-parent" && !adapter?.resolveOutboundSenderId) {
    return "";
  }
  if (adapter?.resolveOutboundSenderId) {
    try {
      const id = adapter.resolveOutboundSenderId(cfg, route.accountId);
      if (!id) {
        return "";
      }
      binding.push(id);
    } catch (error) {
      if (purpose === "recovery" && isTrustedSecretSurfaceUnavailableError(error)) {
        throw error;
      }
      return "";
    }
  }
  return JSON.stringify(binding);
}

export function matchesBoundReplyRoute(params: {
  cfg: OpenClawConfig;
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number | null;
  replyToId?: string | null;
  expectedRouteKey: string;
}): boolean {
  const { cfg, channel, to, accountId, replyToId, expectedRouteKey } = params;
  let threadId = params.threadId ?? undefined;
  if (replyToId) {
    const thread = getLoadedChannelPluginForRead(channel)?.threading?.resolveReplyTransport?.({
      cfg,
      accountId,
      to,
      threadId: replyToId,
    });
    if (thread?.threadId === null && thread.replyToId === replyToId) {
      threadId = replyToId;
    }
  }
  return (
    Boolean(expectedRouteKey) &&
    outboundRouteBinding(cfg, { channel, to, accountId, threadId }) === expectedRouteKey
  );
}
