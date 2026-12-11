import type { RouteLocation } from "@openclaw/uirouter";
import {
  INTERNAL_PLUGIN_SETTINGS_PATH_PARAM,
  INTERNAL_PLUGINS_PATH_PARAM,
  pathForRoute,
  pathForPluginCatalogEntry,
  pluginCatalogIdFromPath,
  restoreBridgedRouteLocation,
} from "../../app-route-paths.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import type { PluginDiscoveryIntent } from "./plugin-discovery.ts";

export type PluginsInventoryRead = {
  readonly gateway: ApplicationContext["gateway"];
  readonly gatewaySnapshot: ApplicationGatewaySnapshot;
  readonly generation: number | undefined;
  readonly signal: AbortSignal;
  readonly result: Promise<{ value: PluginListResult } | { error: unknown }>;
};

export type PluginsRouteData = {
  location: RouteLocation;
  inventory?: PluginsInventoryRead;
};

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

export function pathForPluginCategory(category: string, basePath = ""): string {
  return `${pathForRoute("plugins", basePath)}${pluginDiscoverySearch("", { intent: "all", category })}`;
}

export function pluginsRouteLocation(location: RouteLocation): RouteLocation {
  return restoreBridgedRouteLocation(
    restoreBridgedRouteLocation(location, INTERNAL_PLUGINS_PATH_PARAM),
    INTERNAL_PLUGIN_SETTINGS_PATH_PARAM,
  );
}

export function canonicalPluginsRouteLocation(
  location: RouteLocation,
  basePath = "",
): RouteLocation | null {
  const searchParams = new URLSearchParams(location.search);
  const settingsPath = pathForRoute("plugin-settings", basePath);
  const legacyTab = searchParams.get("tab");
  const supportedAdvancedTab = location.pathname === settingsPath && legacyTab === "advanced";
  const hadLegacyTab = legacyTab !== null && !supportedAdvancedTab;
  if (hadLegacyTab) {
    searchParams.delete("tab");
  }
  const isLegacyDiscoverPath = location.pathname === `${settingsPath}/discover`;
  const legacyDiscover = isLegacyDiscoverPath || legacyTab === "discover";
  const catalogId = pluginCatalogIdFromPath(location.pathname, basePath);
  const pathname = legacyDiscover
    ? pathForRoute("plugins", basePath)
    : catalogId
      ? pathForPluginCatalogEntry(catalogId, basePath)
      : location.pathname;
  if (!hadLegacyTab && pathname === location.pathname) {
    return null;
  }
  const search = searchParams.toString();
  return {
    pathname,
    search: search ? `?${search}` : "",
    hash: location.hash,
  };
}
