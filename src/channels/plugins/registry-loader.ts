import type { PluginChannelRegistration, PluginRegistry } from "../../plugins/registry-types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { ChannelId } from "./channel-id.types.js";

// A retired borrowed view throws on any plugin read, so match on registration metadata.
export function channelRegistrationId(entry: PluginChannelRegistration): string {
  return entry.channelId ?? entry.plugin.id;
}

export function channelRegistrationAliases(
  entry: PluginChannelRegistration,
): readonly string[] | undefined {
  return entry.channelId === undefined ? entry.plugin.meta.aliases : entry.channelAliases;
}

export function findChannelRegistration(
  registry: PluginRegistry | null | undefined,
  id: ChannelId,
) {
  return registry?.channels.find((entry) => channelRegistrationId(entry) === id);
}

export function createChannelRegistryLoader<TValue>(
  resolveValue: (entry: PluginChannelRegistration) => TValue | undefined,
): (id: ChannelId) => Promise<TValue | undefined> {
  return async (id: ChannelId): Promise<TValue | undefined> => {
    const registry =
      getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
    const pluginEntry = findChannelRegistration(registry, id);
    return pluginEntry ? resolveValue(pluginEntry) : undefined;
  };
}
