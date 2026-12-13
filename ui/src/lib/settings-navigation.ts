import {
  deviceSettingsGroupLabelKey,
  titleForRoute,
  type NavigationRouteId,
} from "../app-navigation.ts";
import { pathForRoute, pluginSettingsIdFromPath, skillPageFromPath } from "../app-route-paths.ts";
import type { NativeDeviceSettingsSnapshot } from "../app/native-device-settings.ts";
import { askBrandLabel } from "../components/theme-brand-label.ts";
import { t } from "../i18n/index.ts";

const SETTINGS_SUBPAGE_OWNER_ROUTES: Partial<
  Readonly<Record<NavigationRouteId, NavigationRouteId>>
> = {
  "ai-agents": "agents",
  "model-setup": "model-providers",
  lobsterdex: "appearance",
};

export function settingsNavigationOwnerRoute(routeId: NavigationRouteId): NavigationRouteId {
  return SETTINGS_SUBPAGE_OWNER_ROUTES[routeId] ?? routeId;
}

/** The page one level up, or null when this page is already a top-level section. */
function settingsParentRoute(
  routeId: NavigationRouteId,
  pathname = "",
  basePath = "",
): NavigationRouteId | null {
  if (routeId === "plugin-settings" && pluginSettingsIdFromPath(pathname, basePath)) {
    return "plugin-settings";
  }
  if (routeId === "skill-settings" && skillPageFromPath(pathname, basePath)) {
    return "skill-settings";
  }
  const owner = settingsNavigationOwnerRoute(routeId);
  return owner === routeId ? null : owner;
}

/** The location one level up for Back and Escape, including plugin detail subviews. */
export function settingsParentTarget(
  routeId: NavigationRouteId,
  location: { pathname: string; search: string } | undefined,
  basePath = "",
): { routeId: NavigationRouteId; pathname: string; search: string; hash: string } | null {
  const parent = settingsParentRoute(routeId, location?.pathname, basePath);
  if (!parent) {
    return null;
  }
  if (location && parent === "plugin-settings") {
    const search = new URLSearchParams(location.search);
    if (search.get("view") === "settings") {
      search.delete("view");
      return {
        routeId,
        pathname: location.pathname,
        search: search.size ? `?${search}` : "",
        hash: "",
      };
    }
    if (search.get("from") === "plugins") {
      return {
        routeId: "plugins",
        pathname: pathForRoute("plugins", basePath),
        search: "",
        hash: "",
      };
    }
  }
  return { routeId: parent, pathname: pathForRoute(parent, basePath), search: "", hash: "" };
}

export function settingsNavigationLabelForRoute(
  routeId: NavigationRouteId,
  snapshot?: NativeDeviceSettingsSnapshot | null,
): string {
  if (routeId === "device" && snapshot) {
    return t(deviceSettingsGroupLabelKey(snapshot));
  }
  if (routeId === "custodian") {
    return askBrandLabel();
  }
  return titleForRoute(routeId);
}
