import { createConfiguredMessageToolDiscoveryAdapter } from "../channels/plugins/outbound-message-tool-discovery.js";
import { listLoadedChannelPluginsForRegistry } from "../channels/plugins/registry-loaded.js";
import { acceptsDeliveryThreadId } from "../channels/plugins/thread-actions.js";
import type {
  ChannelMessageActionAdapter,
  ChannelThreadingAdapter,
} from "../channels/plugins/types.core.js";
import type { PluginRegistry } from "./registry-types.js";
import {
  getActivePluginChannelRegistrySnapshotFromState,
  type ActivePluginChannelRegistrySnapshot,
} from "./runtime-channel-state.js";

type PreparedMessageToolCatalogEntry = Readonly<{
  id: string;
  actions?: ChannelMessageActionAdapter;
  outboundDiscovery?: ChannelMessageActionAdapter;
  reconcilesUnknownSend: boolean;
  acceptsThreadId?: boolean;
  threading?: ChannelThreadingAdapter;
}>;

export type PreparedMessageToolCatalog = Readonly<{
  version: number;
  channels: readonly PreparedMessageToolCatalogEntry[];
  getChannel: (id: string) => PreparedMessageToolCatalogEntry | undefined;
}>;

const catalogsByRegistry = new WeakMap<PluginRegistry, PreparedMessageToolCatalog>();

function selectedRegistry(
  snapshot: ActivePluginChannelRegistrySnapshot,
): PluginRegistry | undefined {
  return (snapshot.registry as PluginRegistry | null | undefined) ?? undefined;
}

export function settlePreparedMessageToolCatalog(
  preparedRegistry?: PluginRegistry,
  preparedVersion?: number,
): PreparedMessageToolCatalog | undefined {
  const snapshot =
    preparedRegistry && preparedVersion !== undefined
      ? undefined
      : getActivePluginChannelRegistrySnapshotFromState();
  const registry = preparedRegistry ?? (snapshot ? selectedRegistry(snapshot) : undefined);
  if (!registry) {
    return undefined;
  }
  const version = preparedVersion ?? snapshot?.version ?? 0;
  const existing = catalogsByRegistry.get(registry);
  if (existing?.version === version) {
    return existing;
  }
  const channels = listLoadedChannelPluginsForRegistry(registry).map((plugin) => ({
    id: plugin.id,
    acceptsThreadId: acceptsDeliveryThreadId(plugin),
    actions: plugin.actions,
    threading: plugin.threading,
    outboundDiscovery: createConfiguredMessageToolDiscoveryAdapter(plugin),
    reconcilesUnknownSend:
      plugin.message?.durableFinal?.capabilities?.reconcileUnknownSend === true &&
      typeof plugin.message.durableFinal.reconcileUnknownSend === "function",
  }));
  const byId = new Map(channels.map((entry) => [entry.id, entry] as const));
  const catalog: PreparedMessageToolCatalog = {
    version,
    channels,
    getChannel: (id: string) => byId.get(id),
  };
  catalogsByRegistry.set(registry, catalog);
  return catalog;
}

export function getPreparedMessageToolCatalog(): PreparedMessageToolCatalog | undefined {
  const snapshot = getActivePluginChannelRegistrySnapshotFromState();
  const registry = selectedRegistry(snapshot);
  if (!registry) {
    return undefined;
  }
  const catalog = catalogsByRegistry.get(registry);
  return catalog?.version === snapshot.version ? catalog : undefined;
}

export function getPreparedMessageToolCatalogForRegistry(
  registry: PluginRegistry,
): PreparedMessageToolCatalog | undefined {
  return catalogsByRegistry.get(registry);
}
