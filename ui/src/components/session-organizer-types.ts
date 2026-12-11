import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import type { AppSidebarSessionNavigationElement } from "./app-sidebar-session-navigation.ts";
import type {
  SidebarRecentSession,
  SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionDataOwner } from "./session-data.ts";

export interface SessionOrganizerDependencies extends Pick<
  AppSidebarSessionNavigationElement,
  | "sidebarSnapshot"
  | "isUngroupedPromotion"
  | "selectedAgentSessionResult"
  | "selectedAgentSessionRows"
  | "getSessionNavigationState"
  | "zonedVisibleSections"
  | "sessionProjection"
  | "isSessionChildrenExpanded"
  | "isSessionChildrenFullyShown"
> {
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
  reconciledSidebarZone(): {
    sidebarEntries: readonly string[];
    sessionRows: ReadonlyMap<string, SidebarRecentSession>;
  };
  selectSession(sessionKey: string): void;
  sidebarSessionStatusFilter(): SidebarSessionStatusFilter;
}
