import { definePage, notFound } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { accessParamsFromSearch, type AccessParams } from "./access-location.ts";

export const page = definePage({
  ...routePageSpec("access"),
  loaderDeps: (context: ApplicationContext, location) =>
    `${context.config.current.openclawIdEnabled === true}:${location.search}`,
  loader: async (context: ApplicationContext, { location, signal }) => {
    await context.config.refresh({ ifNeeded: true, signal });
    return context.config.current.openclawIdEnabled === true
      ? accessParamsFromSearch(location.search)
      : notFound();
  },
  component: () =>
    import("./access-page.tsx").then((module) => ({
      renderOwnerKey: () => "access",
      renderSolid: (props: SolidRouteProps<AccessParams>) => (
        <module.AccessPage params={props.data ?? {}} />
      ),
    })),
});
