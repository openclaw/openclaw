import { definePage } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { SystemsRouteData } from "./systems-state.ts";

export const page = definePage({
  ...routePageSpec("systems"),
  loaderDeps: (context: ApplicationContext) =>
    String(gatewayPresentationScope(context.gateway).key),
  staleTime: Infinity,
  loader: async (context: ApplicationContext): Promise<SystemsRouteData> => {
    const { createSystems } = await import("./systems-state.ts");
    return { controller: createSystems(context) };
  },
  component: () => import("./systems-route-view.tsx"),
});
