export type PluginDiscoveryIntent = "all" | "bundled" | "trending" | "official" | "featured";

export type PluginDiscoverySelection = {
  intent: PluginDiscoveryIntent;
  category: string | null;
};

const LINKED_DISCOVERY_INTENTS = ["bundled", "trending", "official", "featured"] as const;
const DISCOVERY_CATEGORY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export function pluginDiscoverySelectionFromSearch(search: string): PluginDiscoverySelection {
  const params = new URLSearchParams(search);
  const category = params.get("category");
  if (category && DISCOVERY_CATEGORY_PATTERN.test(category)) {
    return { intent: "all", category };
  }
  const intent = params.get("intent");
  return {
    intent: LINKED_DISCOVERY_INTENTS.find((candidate) => candidate === intent) ?? "all",
    category: null,
  };
}

export function pluginDiscoverySearch(search: string, selection: PluginDiscoverySelection): string {
  const params = new URLSearchParams(search);
  params.delete("category");
  params.delete("intent");
  if (selection.category) {
    params.set("category", selection.category);
  } else if (selection.intent !== "all") {
    params.set("intent", selection.intent);
  }
  const next = params.toString();
  return next ? `?${next}` : "";
}
