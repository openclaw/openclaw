import type { ApplicationContext } from "../../app/context.ts";
import type { PluginCatalogItem } from "./index.ts";

export type SelectedPlugin = {
  plugin: Pick<
    PluginCatalogItem,
    "id" | "name" | "description" | "packageName" | "version" | "hasIcon" | "enabled" | "removable"
  >;
  iconUrl?: string;
  agentRevision: number;
  current: () => boolean;
};

// One selected row, consumed by the next plugin navigation. Never an inventory or mutation grant.
const selections = new WeakMap<ApplicationContext["gateway"], SelectedPlugin>();

export function handOffSelectedPlugin(
  gateway: ApplicationContext["gateway"],
  selection: SelectedPlugin,
) {
  selections.set(gateway, selection);
}

export function takeSelectedPlugin(
  gateway: ApplicationContext["gateway"],
  pluginId: string | null,
) {
  const selected = selections.get(gateway);
  selections.delete(gateway);
  return selected && selected.plugin.id === pluginId && selected.current() ? selected : undefined;
}
