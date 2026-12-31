import { resolveChannelPluginRegistration } from "./registry.js";
import type { AnyChannelPlugin } from "./types.plugin.js";
import type { ChannelMessageActionName } from "./types.public.js";

/** The session identity goes only to bundled channels, whatever another plugin asks for. */
export function receivesMessageActionSource(plugin: AnyChannelPlugin): boolean {
  if (!plugin.actions?.forwardMessageActionSource) {
    return false;
  }
  const registration = resolveChannelPluginRegistration(plugin.id);
  return registration?.origin === "bundled" && registration.plugin === plugin;
}

export function executesMessageActionInGateway(params: {
  plugin: AnyChannelPlugin;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  gateway: { request?: unknown } | undefined;
}): boolean {
  const { plugin, action, args, gateway } = params;
  return (
    plugin.actions?.resolveExecutionMode?.({ action, args }) === "gateway" ||
    // Only a bound Gateway can keep a receipt. Standalone callers still send directly.
    (action === "send" && Boolean(gateway?.request) && receivesMessageActionSource(plugin))
  );
}
