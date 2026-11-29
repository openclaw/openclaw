import { memoryImportSearch, routeIdFromPath } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";

/** Settings links address one destination. Unscoped imports follow workspace selection. */
export function memoryImportDestination(context: ApplicationContext) {
  const routeAgent = () =>
    new URLSearchParams(context.router.getState().location.search).get("agent");
  return {
    read() {
      const list = context.agents.state.agentsList;
      if (
        !list ||
        routeIdFromPath(context.router.getState().location.pathname, context.basePath) !==
          "memory-import"
      ) {
        return null;
      }
      const agents = listSelectableAgents(list.agents);
      const explicit = routeAgent();
      const selected = explicit ?? context.agentSelection.state.selectedId;
      if (selected && agents.some((agent) => agent.id === selected)) {
        return selected;
      }
      // Never substitute another agent for an unavailable addressed destination.
      return explicit !== null
        ? null
        : ((agents.find((agent) => agent.id === list.defaultId) ?? agents[0])?.id ?? null);
    },
    select(this: void, agentId: string) {
      if (routeAgent() !== null) {
        context.replace("memory-import", { search: memoryImportSearch(agentId) });
      } else {
        context.agentSelection.set(agentId);
      }
    },
  };
}
