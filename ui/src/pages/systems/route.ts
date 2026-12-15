import { definePage } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";

const loadModule = () => import("./systems-route-view.tsx");

export const page = definePage({
  ...routePageSpec("systems"),
  loaderDeps: (context: ApplicationContext) =>
    String(gatewayPresentationScope(context.gateway).key),
  staleTime: Infinity,
  loader: async (context: ApplicationContext) => (await loadModule()).load(context),
  component: () =>
    loadModule().then(({ renderSolid, renderSidebar }) => ({ renderSolid, renderSidebar })),
});
