import type { SessionCatalog } from "../../../packages/gateway-protocol/src/index.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { createUiConversationMatcher } from "../lib/sessions/session-key.ts";
import { findCatalogSessionHovercardRow } from "./app-sidebar-session-catalogs.ts";
import {
  findProjectedSidebarSession,
  findSidebarSessionInTree,
  type SidebarSessionNavigationState,
} from "./app-sidebar-session-navigation-logic.ts";
import type {
  SidebarRecentSession,
  SidebarSessionHovercardRow,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import { sessionLineageIdentityHost } from "./session-lineage.ts";

type SidebarSessionLookupData = Pick<
  SessionDataOwner,
  | "context"
  | "activeSessionLineageRoot"
  | "activeSessionLineageSelectedRow"
  | "childSessionRowsByParent"
  | "sessionResultsByAgent"
>;

export function findActiveSidebarLineageRow(
  sessionData: SidebarSessionLookupData,
  sessionKey: string,
): GatewaySessionRow | undefined {
  let matches: ReturnType<typeof createUiConversationMatcher> | undefined;
  const matchesRow = (row: GatewaySessionRow | null): row is GatewaySessionRow => {
    if (!row) {
      return false;
    }
    // Resolve the selected identity once per lookup, and only when there are rows.
    matches ??= createUiConversationMatcher(
      sessionLineageIdentityHost(sessionData.context),
      sessionKey,
    );
    return matches(row.key, row.agentId);
  };
  const direct = [
    sessionData.activeSessionLineageSelectedRow,
    sessionData.activeSessionLineageRoot,
  ].find(matchesRow);
  if (direct) {
    return direct;
  }
  for (const rows of Object.values(sessionData.childSessionRowsByParent)) {
    const child = rows.find(matchesRow);
    if (child) {
      return child;
    }
  }
  return undefined;
}

export function findSidebarHovercardRow(
  source: {
    readonly sessionData: SidebarSessionLookupData;
    getSessionNavigationState(): SidebarSessionNavigationState;
    visibleSessionCatalogs(): readonly SessionCatalog[];
  },
  sessionKey: string,
  projectedRows: readonly SidebarRecentSession[],
): SidebarSessionHovercardRow | undefined {
  let liveRow = findSidebarSessionInTree(projectedRows, (row) => row.key === sessionKey);
  if (!liveRow) {
    const navigationState = source.getSessionNavigationState();
    liveRow = findProjectedSidebarSession({
      sessionKey,
      navigationState,
      sessionResultsByAgent: source.sessionData.sessionResultsByAgent,
    });
    if (!liveRow) {
      const child = findActiveSidebarLineageRow(source.sessionData, sessionKey);
      liveRow = child ? navigationState.toSidebarSession(child, true) : undefined;
    }
  }
  return findCatalogSessionHovercardRow({
    catalogs: source.visibleSessionCatalogs(),
    sessionKey,
    liveRow,
  });
}
