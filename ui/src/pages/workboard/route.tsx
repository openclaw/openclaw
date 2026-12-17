import type { RouteLocation } from "@openclaw/uirouter";
import { definePage } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { pluginPageParams } from "../plugin/route.tsx";
import {
  resolveWorkboardRouteLocation,
  workboardRouteLocation,
  type WorkboardRouteData,
} from "./route-location.ts";

export const page = definePage({
  ...routePageSpec("workboard"),
  loaderDeps: (context: ApplicationContext, location: RouteLocation) => {
    const routeLocation = workboardRouteLocation(location);
    const route = resolveWorkboardRouteLocation(routeLocation, context.basePath);
    const canonicalLocation = route.canonicalLocation;
    return `${canonicalLocation?.pathname ?? routeLocation.pathname}\u0000${
      canonicalLocation?.search ?? route.search
    }`;
  },
  loader: (context: ApplicationContext, { location }) =>
    resolveWorkboardRouteLocation(location, context.basePath),
  component: () =>
    import("../plugin/plugin-page.tsx").then((module) => ({
      renderOwnerKey: ({ location }: { location: RouteLocation }) =>
        workboardRouteLocation(location).pathname,
      renderSolid: (props: SolidRouteProps<WorkboardRouteData>) => (
        <module.PluginPage
          pluginId="workboard"
          tabId="workboard"
          params={{
            ...pluginPageParams(props.data?.search ?? ""),
            boardId: props.data?.boardFilter ?? "__all__",
          }}
        />
      ),
    })),
});
