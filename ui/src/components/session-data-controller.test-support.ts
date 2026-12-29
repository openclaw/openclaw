import type { ApplicationContext } from "../app/context.ts";
import type { SessionDataInputs } from "./session-data-catalog.ts";

export function createSessionDataHost(
  context?: ApplicationContext,
  overrides: Partial<SessionDataInputs> = {},
) {
  return {
    isConnected: context !== undefined,
    get connected() {
      return context?.gateway.snapshot.phase === "connected";
    },
    activeRouteId: "sessions",
    sessionCatalogRowsVisible: true,
    navigationVisible: true,
    navigationCollapsed: false,
    navigationView: "sessions",
    sidebarAgentsMode: "chip",
    sessionsShowCron: false,
    sessionsShowSystem: false,
    gatewayTimeForSavedPin: () => undefined,
    effectiveSessionsGrouping: () => "category",
    shouldPublishSessionData: () => true,
    getRouteSessionKey: () => context?.gateway.snapshot.sessionKey.trim() ?? "",
    childSessionParents: () => new Set<string>(),
    get sessionDataContext() {
      if (!context) {
        throw new Error("Disconnected session data fixture has no application context");
      }
      return context;
    },
    dismissTransientMenus: () => false,
    expandedAgentId: () => "main",
    promoteCreatedSession: () => undefined,
    selectedAgentIdForSessions: () => "main",
    sidebarSessionStatusFilter: () => "active",
    sidebarSessionOwnerFilter: () => ({ ownerId: null, involvingMe: false }),
    sessionCatalogIdsWithoutVisibleRows: () => [],
    samePresence: () => false,
    ...overrides,
  } satisfies SessionDataInputs;
}
