import type { SessionCatalogProfileRelation } from "../../../packages/gateway-protocol/src/index.ts";
import type { AgentIdentityResult, GatewayAgentRow, GatewaySessionRow } from "../api/types.ts";
import type {
  NavigationRouteId,
  ShellNavigationIntent,
  SidebarNavigationView,
} from "../app-navigation.ts";
import type { ApplicationContext, ApplicationNavigationOptions } from "../app/context.ts";
import type { NativeGatewaysSnapshot } from "../app/native-gateways.runtime.ts";
import type { ThemeMode } from "../app/theme.ts";
import type { GatewayStatus } from "../lib/gateway-status.ts";
import type { SessionOwnerOption } from "../lib/session-owner.ts";
import type { CatalogProjectGrouping } from "../lib/sessions/catalog-project-grouping.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import type {
  SidebarSavedPinTime,
  SidebarEmptyGroupsMode,
  SidebarRecentSession,
  SidebarSessionSortMode,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import type { SessionOrganizer } from "./session-organizer.ts";

export interface SidebarRouteView {
  readonly activeRouteId?: NavigationRouteId;
  readonly basePath: string;
  readonly enabledRouteIds?: readonly NavigationRouteId[];
  readonly onNavigate?: (
    routeId: NavigationRouteId,
    options?: ApplicationNavigationOptions,
    intent?: ShellNavigationIntent,
  ) => void;
  readonly sessionDataContext: ApplicationContext | undefined;
  getRouteSessionKey(): string;
}

export interface SidebarMenusOwner extends SidebarRouteView {
  prepareSessionNavigation(
    sessionKey: string,
    pathname: string,
    profileRelation?: SessionCatalogProfileRelation,
  ): void;
  readonly gatewayTimeForSavedPin: SidebarSavedPinTime;
  sessionsGrouping: SidebarSessionsGrouping;
  sessionsShowCron: boolean;
  sessionsShowPreview: boolean;
  sessionsShowSourceIcons: boolean;
  sessionsShowSystem: boolean;
  sessionsStatusFilter: import("./app-sidebar-session-types.ts").SidebarSessionStatusFilter;
  clearSessionSelection(): void;
  knownSessionGroups(): string[];
  readonly nativeGatewaySnapshot: NativeGatewaysSnapshot | null;
  readonly connected: boolean;
  readonly connectionStatus: GatewayStatus | null;
  readonly gatewayVersion: string | null;
  readonly onRetryConnect?: () => void;
  sidebarAgentsMode: "chip" | "roster";
  navigationView: SidebarNavigationView;
  readonly pinnedAgentIds: readonly string[];
  readonly selectedSessionKeys: ReadonlySet<string>;
  readonly sessionData: SessionDataOwner;
  readonly pinnedSessions: { observedRow(key: string): GatewaySessionRow | undefined };
  readonly sessionOrganizer: SessionOrganizer;
  readonly people: import("./sidebar-people.ts").SidebarPeoplePreferences;
  readonly peopleView?: ReturnType<typeof import("./sidebar-people.ts").createSidebarPeople>;
  readonly sessionOwnerFilterActive: boolean;
  readonly sessionOwnerFilterId: string | null;
  readonly sessionInvolvingMeFilterActive: boolean;
  readonly sessionOwnerOptions: readonly SessionOwnerOption[];
  readonly sessionOwnershipVisibility: { filters: boolean; avatars: boolean };
  readSessionMutationAccess(
    request: import("../lib/session-method-access.ts").SessionMethodAccessRequest,
  ): import("../lib/session-method-access.ts").SessionMethodAccess;
  readonly sidebarEntries: readonly string[];
  readonly catalogProjectGrouping: CatalogProjectGrouping;
  setCatalogProjectGrouping(grouping: CatalogProjectGrouping): void;
  readonly ownerDocument: Document;
  readonly sessionsEmptyGroupsMode: SidebarEmptyGroupsMode;
  readonly sessionsNestProjectGroups: boolean;
  setSessionsNestProjectGroups(enabled: boolean): void;
  setSessionsEmptyGroupsMode(mode: SidebarEmptyGroupsMode): void;
  effectiveSessionSortMode(): SidebarSessionSortMode;
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  sessionPeopleSortAvailable(): boolean;
  setSessionSortMode(mode: SidebarSessionSortMode): void;
  setSessionOwnerFilter(ownerId: string | null, involvingMe?: boolean): void;
  readonly terminalAvailable: boolean;
  readonly themeMode: ThemeMode;
  activeChipAgent(): {
    activeId: string;
    pending?: boolean;
    agent: GatewayAgentRow | undefined;
    agents: readonly GatewayAgentRow[];
    identity: AgentIdentityResult | null;
    identities: ReadonlyMap<string, AgentIdentityResult>;
  };
  agentUnreadCount(agentId: string): number;
  selectableAgents(): readonly GatewayAgentRow[];
  ensureAgentMenuIdentities(): void;
  findSidebarMenuSessionByKey(sessionKey: string): SidebarRecentSession | undefined;
  getSessionNavigationState(): { selectedAgentId: string };
  visibleSessionRowsInOrder(): SidebarRecentSession[];
  catalogSessionRows(): ReadonlyMap<string, SidebarRecentSession>;
  readonly sessionProjection: Pick<
    import("./app-sidebar-session-projection.ts").SidebarSessionProjection,
    "mountedCatalogRows"
  >;
  switchChipAgent(
    agentId: string,
    resolveKey: typeof import("./sidebar-agent-menu-session-key.ts").resolveAgentMenuSessionKey,
  ): void;
}
