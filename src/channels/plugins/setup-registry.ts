import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  getActivePluginChannelRegistry,
  requireActivePluginRegistry,
} from "../../plugins/runtime.js";
import { indexFirstByKey } from "../../shared/dedupe-by-key.js";
import { listBundledChannelSetupPlugins } from "./bundled.js";
import { compareChannelPlugins } from "./registry-loaded.js";
import type { AnyChannelPlugin as ChannelPlugin } from "./types.plugin.js";
import type { ChannelId } from "./types.public.js";

function sortChannelSetupPlugins(plugins: readonly ChannelPlugin[]): ChannelPlugin[] {
  const byId = indexFirstByKey(plugins, (plugin) => normalizeOptionalString(plugin.id) ?? "");
  byId.delete("");
  return [...byId.values()].toSorted(compareChannelPlugins);
}

export function listChannelSetupPlugins(): ChannelPlugin[] {
  const registry = requireActivePluginRegistry();

  const registryPlugins = (registry.channelSetups ?? []).map((entry) => entry.plugin);
  return sortChannelSetupPlugins(
    registryPlugins.length > 0 ? registryPlugins : listBundledChannelSetupPlugins(),
  );
}

export function listActiveChannelSetupPlugins(): ChannelPlugin[] {
  const registry = getActivePluginChannelRegistry();
  return sortChannelSetupPlugins((registry?.channelSetups ?? []).map((entry) => entry.plugin));
}

export function getChannelSetupPlugin(id: ChannelId): ChannelPlugin | undefined {
  const resolvedId = normalizeOptionalString(id) ?? "";
  if (!resolvedId) {
    return undefined;
  }
  return listChannelSetupPlugins().find((plugin) => plugin.id === resolvedId);
}
