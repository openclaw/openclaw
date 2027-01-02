import type { SessionsListResult } from "../api/types.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import type { SessionPatchResult } from "../lib/sessions/patch.ts";
import type { SidebarRouteSelection } from "./app-sidebar-route-selection.ts";
import type { SidebarSessionNavigationState } from "./app-sidebar-session-navigation-logic.ts";
import type {
  SidebarSessionProjection,
  SidebarVisibleSections,
} from "./app-sidebar-session-projection.ts";
import type {
  SidebarRecentSession,
  SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";
import type { SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";

export interface SessionOrganizerDependencies {
  readonly sidebarSnapshot: SidebarSnapshotModel | null;
  readonly sessionProjection: Pick<SidebarSessionProjection, "visibleTree">;
  isUngroupedPromotion(session: SidebarRecentSession): boolean;
  selectedAgentSessionResult(): SessionsListResult | null;
  selectedAgentSessionRows(navigation: SidebarSessionNavigationState): SidebarRecentSession[];
  getSessionNavigationState(): SidebarSessionNavigationState;
  zonedVisibleSections(rows: SidebarRecentSession[]): SidebarVisibleSections;
  isSessionChildrenExpanded(session: SidebarRecentSession): boolean;
  isSessionChildrenFullyShown(key: string): boolean;
  sidebarRouteSelection(): SidebarRouteSelection;
  readonly sessionData: Pick<
    SessionDataOwner,
    | "beginSessionMutation"
    | "isSessionMutationScopeCurrent"
    | "publishSessionMutationError"
    | "refreshSidebarSessions"
    | "resetSessionList"
    | "sessionMutationError"
    | "sessionDraftSignal"
  >;
  readonly sidebarEntries: readonly string[];
  readonly onUpdateSidebarEntries?: (entries: string[]) => void;
  sessionsGrouping: SidebarSessionsGrouping;
  releaseSidebarSnapshot(): void;
  effectiveSessionsGrouping(): SidebarSessionsGrouping;
  isOrdinaryPinRoot(pin: SidebarRecentSession): boolean;
  sessionsShowCron: boolean;
  sessionsShowPreview: boolean;
  sessionsShowSystem: boolean;
  sessionsStatusFilter: SidebarSessionStatusFilter;
  clearSessionSelection(): void;
  findSidebarMenuSessionByKey(sessionKey: string): SidebarRecentSession | undefined;
  knownSessionGroups(): string[];
  sessionGroupWorkspace(): string | undefined;
  knownSessionCatalogIds(): string[];
  knownSectionOrder(): string[];
  pruneSidebarSessionEntry(key: string): void;
  beginSidebarSessionUnpin(
    key: string,
    expectedSessionId?: string,
  ): (result?: SessionPatchResult) => void;
  rememberSidebarPinIntent(key: string): void;
  pinnedMovePreview(row: SidebarRecentSession): boolean;
  reconciledSidebarZone(): {
    sidebarEntries: readonly string[];
    sessionRows: ReadonlyMap<string, SidebarRecentSession>;
  };
  selectSession(sessionKey: string): void;
  sidebarSessionStatusFilter(): SidebarSessionStatusFilter;
}
