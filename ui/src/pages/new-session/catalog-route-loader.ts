import type { SessionsCatalogListResult } from "../../../../packages/gateway-protocol/src/index.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { resolveAgentId } from "./catalog-target.ts";
import type { NewSessionRouteData } from "./location.ts";

export async function resolveCreateTarget(
  snapshot: ApplicationGatewaySnapshot,
  catalogId: string,
  agentId?: string,
): Promise<
  Pick<NewSessionRouteData, "catalogLabel" | "startTerminal" | "terminalHosts"> | undefined
> {
  if (
    !snapshot.client ||
    !canCallGatewayMethod(snapshot, "sessions.catalog.list", "operator.read")
  ) {
    return undefined;
  }
  try {
    const result = await snapshot.client.request<SessionsCatalogListResult>(
      "sessions.catalog.list",
      {
        ...(agentId ? { agentId } : {}),
        catalogId,
        limitPerHost: 1,
      },
    );
    const catalog = result.catalogs.find((candidate) => candidate.id === catalogId);
    const terminal = catalog?.capabilities.startTerminal;
    return catalog && terminal === true
      ? {
          catalogLabel: catalog.label,
          startTerminal: true,
          terminalHosts: catalog.hosts
            .filter((host) => host.canStartTerminal === true)
            .map(({ hostId, label }) => ({ hostId, label })),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function loadCatalogRoute(
  context: ApplicationContext,
  route: NewSessionRouteData,
): Promise<NewSessionRouteData> {
  const unresolved = (agentId = ""): NewSessionRouteData => ({ ...route, agentId });
  const initialGateway = context.gateway.snapshot;
  const initialAgentsState = context.agents.state;
  if (
    initialGateway.phase !== "connected" ||
    !initialGateway.client ||
    !initialAgentsState.connected ||
    initialAgentsState.client !== initialGateway.client
  ) {
    return unresolved();
  }
  // Current discovery must confirm catalog targets; unavailable rosters can retry.
  const loadedAgentsList = initialAgentsState.agentsList ?? (await context.agents.ensureList());
  const gateway = context.gateway.snapshot;
  const agentsState = context.agents.state;
  if (
    gateway.phase !== "connected" ||
    !gateway.client ||
    gateway.client !== initialGateway.client ||
    !agentsState.connected ||
    agentsState.client !== gateway.client ||
    !loadedAgentsList ||
    agentsState.agentsList !== loadedAgentsList
  ) {
    return unresolved();
  }
  const availableAgents = listSelectableAgents(loadedAgentsList.agents);
  const agentId = resolveAgentId(route, availableAgents, loadedAgentsList.defaultId);
  const plain = unresolved(agentId);
  if (!agentId) {
    return route.requestedAgentId ? { ...plain, catalogAgentMissing: true } : plain;
  }
  const target = await resolveCreateTarget(gateway, route.catalogId, agentId);
  return target ? { ...plain, ...target } : plain;
}
