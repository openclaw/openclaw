import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isChannelAccountExplicitlyDisabled } from "../../channels/account-config-enabled.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { resolveChannelAccountKey } from "../../routing/account-lookup.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";

export function outboundRouteBinding(
  cfg: OpenClawConfig,
  route: DeliveryContext | undefined,
  requireSender = false,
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
  if (requireSender && !adapter?.resolveOutboundSenderId) {
    return "";
  }
  if (adapter?.resolveOutboundSenderId) {
    try {
      const id = adapter.resolveOutboundSenderId(cfg, route.accountId);
      if (!id) {
        return "";
      }
      binding.push(id);
    } catch {
      return "";
    }
  }
  return JSON.stringify(binding);
}
