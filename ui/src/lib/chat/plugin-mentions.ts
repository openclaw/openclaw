import type { PluginsListResult } from "@openclaw/gateway-protocol";
import type { ApplicationContext } from "../../app/context-types.ts";
import { canCallGatewayMethod } from "../gateway-methods.ts";

/**
 * The plugin prompt slot reads `@<pluginId>` followed by whitespace at the very start of the
 * draft (see `ComposerPluginPromptSlot`). Pills mirror that rule exactly and are presentation
 * only: the text stays `@<pluginId> …` on the wire and the slot keeps owning it.
 */
const LEADING_PLUGIN_MENTION = /^@([A-Za-z0-9][A-Za-z0-9._/-]*)(?=\s)/u;

export type LeadingPluginMention = { pluginId: string; start: 0; end: number };

export function readLeadingPluginMention(text: string): LeadingPluginMention | undefined {
  const match = LEADING_PLUGIN_MENTION.exec(text);
  return match ? { pluginId: match[1]!, start: 0, end: match[0].length } : undefined;
}

export type InstalledPlugin = { id: string; name: string };

type CatalogEntry = {
  client: object;
  revision: unknown;
  generation: unknown;
  plugins?: ReadonlyMap<string, InstalledPlugin>;
};

let current: CatalogEntry | undefined;
const listeners = new Set<() => void>();

/** Catalog arrivals (and connection changes) re-derive every plugin pill. */
export function subscribeInstalledPlugins(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Installed plugins by id, from one shared `plugins.list` per connection and plugin generation.
 * Synchronous: returns what is known now (possibly undefined) and notifies subscribers when the
 * list arrives. Same source and `installed` filter as the plugin prompt overlay.
 */
export function readInstalledPlugins(
  application: ApplicationContext | undefined,
): ReadonlyMap<string, InstalledPlugin> | undefined {
  const gateway = application?.gateway;
  const snapshot = gateway?.snapshot;
  const client = snapshot?.client;
  if (!gateway || !snapshot || !client) {
    return undefined;
  }
  if (!canCallGatewayMethod(snapshot, "plugins.list", "operator.read")) {
    return undefined;
  }
  const revision = gateway.connectionRevision;
  const generation = snapshot.pluginCapabilities?.generation;
  if (
    current?.client !== client ||
    current.revision !== revision ||
    current.generation !== generation
  ) {
    const entry: CatalogEntry = { client, revision, generation };
    current = entry;
    void client
      .request<PluginsListResult>("plugins.list", {})
      .then((result) => {
        if (current !== entry) {
          return;
        }
        entry.plugins = new Map(
          result.plugins
            .filter((plugin) => plugin.installed)
            .map((plugin) => [plugin.id, { id: plugin.id, name: plugin.name || plugin.id }]),
        );
        for (const listener of listeners) {
          listener();
        }
      })
      .catch(() => undefined);
  }
  return current.plugins;
}

/** Test seam: forget the shared catalog. */
export function resetInstalledPluginsForTest() {
  current = undefined;
  listeners.clear();
}
