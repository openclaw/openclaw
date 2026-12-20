import { definePage, redirect } from "@openclaw/uirouter";
import { pathForRoute, routePageSpec } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { selectedHomeTarget } from "../../lib/sessions/home-session.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";

/** Shipped bookmarks/native URLs only. Visiting a URL never creates an agent. */
export const page = definePage({
  ...routePageSpec("custodian"),
  loaderDeps: (_context: ApplicationContext, location) => location.search,
  loader: async (context: ApplicationContext, { signal, location }) => {
    if (new URLSearchParams(location.search).get("intent") === "new-agent") {
      return redirect({ pathname: pathForRoute("agents", context.basePath), search: "", hash: "" });
    }
    await waitForGatewayClient(context.gateway, signal);
    await context.agents.ensureList();
    signal.throwIfAborted();
    const target = selectedHomeTarget(context);
    const roster = context.agents.state.agentsList;
    const agent = roster?.agents.find((candidate) => candidate.id === target.agentId);
    if (
      context.gateway.snapshot.phase === "connected" &&
      roster &&
      !agent?.model?.primary?.trim() &&
      hasOperatorAdminAccess(context.gateway.snapshot.hello?.auth ?? null)
    ) {
      return redirect({
        pathname: pathForRoute("model-providers", context.basePath),
        search: "?firstRun=1",
        hash: "",
      });
    }
    const { pathname, search = "" } = sessionNavigationTarget({
      context,
      face: "chat",
      ...target,
      focusComposer: true,
    }).options;
    return redirect({ pathname, search, hash: "" });
  },
  component: async () => ({ renderSolid: () => null }),
});
