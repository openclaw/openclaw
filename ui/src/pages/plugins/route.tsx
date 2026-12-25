import { definePage, type RouteLoaderOptions, type RouteLocation } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import type { PluginListResult } from "../../lib/plugins/index.ts";
import { pluginsRouteLocation, type PluginsRouteData } from "./route-data.ts";

type PluginsSurface = "discovery" | "settings";

function definePluginsPage(routeId: "plugins" | "plugin-settings", surface: PluginsSurface) {
  return definePage({
    ...routePageSpec(routeId),
    gcTime: surface === "discovery" ? 0 : undefined,
    loaderDeps: (_context: ApplicationContext, location: RouteLocation) => {
      const routeLocation = pluginsRouteLocation(location);
      const search = new URLSearchParams(routeLocation.search);
      search.delete("category");
      search.delete("intent");
      search.delete("capabilities");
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
