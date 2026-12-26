import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  getChannelPlugin,
  getLoadedChannelPlugin,
  listChannelPlugins,
} from "../../channels/plugins/index.js";
import {
  channelRegistrationAliases,
  channelRegistrationId,
} from "../../channels/plugins/registry-loader.js";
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
  return registry.channels.find(
    (entry) =>
      normalizeOptionalLowercaseString(channelRegistrationId(entry)) === normalizedChannel ||
      channelRegistrationAliases(entry)?.some(
        (alias) => normalizeOptionalLowercaseString(alias) === normalizedChannel,
      ),
  )?.plugin;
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
    const id = channelRegistrationId(entry);
    if (!id || scopedPlugins.has(id)) {
      continue;
    }
    scopedPlugins.set(id, entry.plugin);
  }
  return [...plugins.filter((plugin) => !scopedPlugins.has(plugin.id)), ...scopedPlugins.values()];
}
