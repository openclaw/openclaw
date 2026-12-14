import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  getChannelPlugin,
  getLoadedChannelPlugin,
  listChannelPlugins,
} from "../../channels/plugins/index.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";

export function findChannelPluginInRegistry(
  registry: PluginRegistry | null | undefined,
  channel: string,
): ChannelPlugin | undefined {
  if (!registry) {
    return undefined;
  }
  const normalizedChannel = normalizeOptionalLowercaseString(channel);
  if (!normalizedChannel) {
    return undefined;
  }
  return registry.channels.find((entry) => {
    const plugin = entry.plugin;
    return (
      normalizeOptionalLowercaseString(plugin.id) === normalizedChannel ||
      plugin.meta.aliases?.some(
        (alias) => normalizeOptionalLowercaseString(alias) === normalizedChannel,
      )
    );
  })?.plugin;
}

export function getRuntimeVisibleChannelPlugin(channel: ChannelId): ChannelPlugin | undefined {
  return (
    findChannelPluginInRegistry(getPluginRuntimeGatewayRequestScope()?.pluginRegistry, channel) ??
    getLoadedChannelPlugin(channel) ??
    getChannelPlugin(channel)
  );
}

export function listRuntimeVisibleChannelPlugins(): ChannelPlugin[] {
  const scopedRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const plugins = listChannelPlugins();
  if (!scopedRegistry) {
    return plugins;
  }
  const scopedPlugins = new Map<string, ChannelPlugin>();
  for (const entry of scopedRegistry.channels) {
    const plugin = entry.plugin;
    if (!plugin.id || scopedPlugins.has(plugin.id)) {
      continue;
    }
    scopedPlugins.set(plugin.id, plugin);
  }
  return [...plugins.filter((plugin) => !scopedPlugins.has(plugin.id)), ...scopedPlugins.values()];
}
