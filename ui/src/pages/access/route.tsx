import { definePage, notFound } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { accessParamsFromSearch, type AccessParams } from "./access-location.ts";

// The page exists only while OpenClaw ID is on; its people and status come from the Gateway.
export const page = definePage({
  ...routePageSpec("access"),
  loaderDeps: (context: ApplicationContext, location) =>
    `${context.config.current.openclawIdEnabled === true}:${location.search}`,
  loader: async (context: ApplicationContext, { location, signal }) => {
    // The bootstrap config can arrive after the router starts.
    await context.config.refresh({ ifNeeded: true, signal });
    return context.config.current.openclawIdEnabled === true
      ? accessParamsFromSearch(location.search)
      : notFound();
  },
  component: () =>
    import("./access-page.tsx").then((module) => ({
      // A member, browser, or request selection updates the mounted page instead of remounting it.
      renderOwnerKey: () => "access",
      renderSolid: (props: SolidRouteProps<AccessParams>) => (
        <module.AccessPage params={props.data ?? {}} />
      ),
    })),
});
