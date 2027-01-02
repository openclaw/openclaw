import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";

export function hasChannelMessageActionHandler(
  plugin: ChannelPlugin | undefined,
  action?: ChannelMessageActionName,
): boolean {
  const actions = plugin?.actions;
  return Boolean(action && actions?.handleAction && (actions.supportsAction?.({ action }) ?? true));
}

export function hasMessageActionPollSender(
  plugin: ChannelPlugin | undefined,
  action: ChannelMessageActionName | undefined,
): boolean {
  return action === "poll" && Boolean(plugin?.outbound?.sendPoll);
}

export function usesCanonicalMessageActionDelivery(
  plugin: ChannelPlugin,
  action: ChannelMessageActionName,
): boolean {
  const canDeliver =
    action === "send"
      ? Boolean(
          plugin.message?.send?.text || plugin.outbound?.sendText || plugin.outbound?.sendPayload,
        )
      : hasMessageActionPollSender(plugin, action);
  return canDeliver && !hasChannelMessageActionHandler(plugin, action);
}
