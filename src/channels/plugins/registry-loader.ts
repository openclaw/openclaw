import { readChannelRegistrationLookup } from "../../plugins/channel-registration-lookup.js";
import type { PluginChannelRegistration, PluginRegistry } from "../../plugins/registry-types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { ChannelId } from "./channel-id.types.js";

export function channelRegistrationId(entry: PluginChannelRegistration): string {
  return readChannelRegistrationLookup(entry).channelId ?? entry.plugin.id;
}

export function channelRegistrationAliases(
  entry: PluginChannelRegistration,
): readonly string[] | undefined {
  return readChannelRegistrationLookup(entry).channelId === undefined
    ? entry.plugin.meta.aliases
    : readChannelRegistrationLookup(entry).channelAliases;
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
