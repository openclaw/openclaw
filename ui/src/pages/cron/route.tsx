import { definePage } from "@openclaw/uirouter";
import { routePageSpec } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { readFullCronInventory } from "../../lib/cron/inventory-source.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";

type CronRouteContext = Pick<ApplicationContext, "gateway"> & {
  agentSelection: Pick<ApplicationContext["agentSelection"], "state">;
};

export const page = definePage({
  ...routePageSpec("cron"),
  loaderDeps: (_context: CronRouteContext, { search }) => search,
  loader: (context: CronRouteContext, { deps, cause, signal, shouldRun }) => {
    const client = context.gateway.snapshot.client;
    const scopeId = context.agentSelection.state.scopeId;
    const canRead = () => {
      const snapshot = context.gateway.snapshot;
      return (
        shouldRun() &&
        !signal.aborted &&
        snapshot.client === client &&
        isGatewayAvailable(snapshot) &&
        hasOperatorReadAccess(snapshot.hello?.auth ?? null) &&
        context.agentSelection.state.scopeId === scopeId &&
        globalThis.document?.visibilityState !== "hidden"
      );
    };
    if (cause === "navigation" && !deps && client && canRead()) {
      void readFullCronInventory(
        client,
        { agentId: scopeId || undefined, includeDeliveryPreviews: false },
        { signal, canRead },
      ).catch(() => {});
    }
    return deps;
  },
  component: () => import("./cron-page.tsx"),
});
