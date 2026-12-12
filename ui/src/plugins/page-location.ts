import type { ControlUiPageTarget } from "../../../src/plugin-sdk/control-ui.js";
import { isRouteId, pathForRoute, pluginTabLocation, type PluginTab } from "../app-route-paths.ts";

export function pluginPageLocation(
  tabs: readonly PluginTab[] | undefined,
  pluginId: string,
  target: ControlUiPageTarget,
  basePath: string,
  initialSearch = "",
) {
  const tab = tabs?.find((item) => item.pluginId === pluginId && item.id === target.id);
  const route = tab?.placement?.startsWith("route:") ? tab.placement.slice("route:".length) : null;
  const nativeRoute = route && isRouteId(route) ? route : null;
  const tabLocation = pluginTabLocation(tab ?? { pluginId, id: target.id }, basePath);
  const path = nativeRoute ? pathForRoute(nativeRoute, basePath) : tabLocation.pathname;
  const suffix = nativeRoute ? target.path?.map(encodeURIComponent).join("/") : undefined;
  const search = new URLSearchParams(initialSearch);
  if (!nativeRoute) {
    search.delete("plugin");
    search.delete("id");
    for (const [key, value] of new URLSearchParams(tabLocation.search)) {
      search.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(target.params ?? {})) {
    search.set(`p.${key}`, value);
  }
  return {
    route: nativeRoute ?? ("plugin" as const),
    pathname: suffix ? `${path}/${suffix}` : path,
    search: search.size ? `?${search}` : "",
  };
}
