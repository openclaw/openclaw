import { parsePluginCapabilities } from "../../../../packages/plugin-package-contract/src/capabilities.js";

type PluginDiscoveryIntent = "all" | "bundled" | "trending" | "official" | "featured";

export type PluginDiscoverySelection = {
  intent: PluginDiscoveryIntent;
  category: string | null;
  capabilities?: string;
};

const LINKED_DISCOVERY_INTENTS = ["bundled", "trending", "official", "featured"] as const;
const DISCOVERY_CATEGORY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export function pluginDiscoverySelectionFromSearch(search: string): PluginDiscoverySelection {
  const params = new URLSearchParams(search);
  const capabilities = parsePluginCapabilities(params.get("capabilities")).join(",") || undefined;
  const category = params.get("category");
  const intent = params.get("intent");
  if (category && DISCOVERY_CATEGORY_PATTERN.test(category)) {
    return { intent: intent === "official" ? "official" : "all", category, capabilities };
  }
  return {
    intent: LINKED_DISCOVERY_INTENTS.find((candidate) => candidate === intent) ?? "all",
    category: null,
    capabilities,
  };
}

export function pluginDiscoverySearch(search: string, selection: PluginDiscoverySelection): string {
  const params = new URLSearchParams(search);
  params.delete("category");
  params.delete("intent");
  if (selection.category) {
    params.set("category", selection.category);
  }
  if (selection.intent !== "all" && (!selection.category || selection.intent === "official")) {
    params.set("intent", selection.intent);
  }
  if (selection.capabilities) {
    params.set("capabilities", selection.capabilities);
  } else {
    params.delete("capabilities");
  }
  const next = params.toString();
  return next ? `?${next}` : "";
}

export function pluginDiscoveryFilterCount(selection: PluginDiscoverySelection): number {
  return (
    parsePluginCapabilities(selection.capabilities).length +
    (selection.intent === "official" ? 1 : 0)
  );
}

export function togglePluginDiscoveryCapability(
  selection: PluginDiscoverySelection,
  slug: string,
): PluginDiscoverySelection {
  const selected = parsePluginCapabilities(selection.capabilities);
  const next = selected.includes(slug)
    ? selected.filter((candidate) => candidate !== slug)
    : parsePluginCapabilities([...selected, slug].join(","));
  return {
    intent: selection.intent,
    category: selection.category,
    capabilities: next.join(",") || undefined,
  };
}

export function togglePluginDiscoveryOfficial(
  selection: PluginDiscoverySelection,
): PluginDiscoverySelection {
  return {
    intent: selection.intent === "official" ? "all" : "official",
    category: selection.category,
    capabilities: selection.capabilities,
  };
}

export function clearPluginDiscoveryFilters(
  selection: PluginDiscoverySelection,
): PluginDiscoverySelection {
  return {
    intent: selection.intent === "official" ? "all" : selection.intent,
    category: selection.category,
    capabilities: undefined,
  };
}

export function selectPluginDiscoveryShelf(
  selection: PluginDiscoverySelection,
  shelf: { intent: "all" | "trending" | "featured"; category: string | null },
): PluginDiscoverySelection {
  return {
    intent: shelf.intent === "all" && selection.intent === "official" ? "official" : shelf.intent,
    category: shelf.category,
    capabilities: selection.capabilities,
  };
}
