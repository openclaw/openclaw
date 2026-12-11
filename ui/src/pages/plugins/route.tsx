import { definePage, type RouteLoaderOptions, type RouteLocation } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import {
  pluginDiscoverySearch,
  pluginsRouteLocation,
  type PluginsRouteData,
} from "./route-data.ts";

type PluginsSurface = "discovery" | "settings";

function definePluginsPage(routeId: "plugins" | "plugin-settings", surface: PluginsSurface) {
  return definePage({
    ...routePageSpec(routeId),
    // Discovery consumes its inventory receipt once. Replaying the spent route before
    // the new loader publishes would start a second inventory and overview read.
    gcTime: surface === "discovery" ? 0 : undefined,
    loaderDeps: (_context: ApplicationContext, location: RouteLocation) => {
      const routeLocation = pluginsRouteLocation(location);
      const search =
        surface === "discovery"
          ? pluginDiscoverySearch(routeLocation.search, { intent: "all", category: null })
          : routeLocation.search;
      return `${routeLocation.pathname}\u0000${search}\u0000${routeLocation.hash}`;
    },
    loader: (context: ApplicationContext, options: RouteLoaderOptions) => {
      const data: PluginsRouteData = { location: pluginsRouteLocation(options.location) };
      const gateway = context.gateway;
      const snapshot = gateway.snapshot;
      if (
        options.shouldRun() &&
        !options.signal.aborted &&
        snapshot.phase === "connected" &&
        snapshot.client &&
        hasOperatorReadAccess(snapshot.hello?.auth ?? null)
      ) {
        const signal = options.signal;
        data.inventory = {
          gateway,
          gatewaySnapshot: { ...snapshot },
          generation: snapshot.pluginCapabilities?.generation,
          signal,
          // Observe rejection now, even if navigation never adopts this page.
          result: snapshot.client.request<PluginListResult>("plugins.list", {}, { signal }).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ),
        };
      }
      return data;
    },
    component: async () => {
      const { PluginsPage } = await import("./plugins-page.tsx");
      if (surface === "settings") {
        // Let module evaluation finish its task before replacing the previous page.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }
      return {
        renderSolid: (props: SolidRouteProps<PluginsRouteData>) => (
          <PluginsPage routeData={props.data} surface={surface} />
        ),
      };
    },
  });
}

export const pages = [
  definePluginsPage("plugins", "discovery"),
  definePluginsPage("plugin-settings", "settings"),
] as const;
