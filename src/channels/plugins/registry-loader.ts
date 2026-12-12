import type { PluginChannelRegistration, PluginRegistry } from "../../plugins/registry-types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { ChannelId } from "./channel-id.types.js";

// An unrelated channel's runtime view can already be retired during a reload.
export function findChannelRegistration(
  registry: PluginRegistry | null | undefined,
  id: ChannelId,
) {
  return registry?.channels.find((entry) => (entry.channelId ?? entry.plugin.id) === id);
}

/**
 * Creates a lazy loader that resolves one value from the authoritative channel registry.
 */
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
