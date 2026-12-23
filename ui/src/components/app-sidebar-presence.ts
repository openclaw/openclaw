import type { SidebarNavigationView, SidebarZoneEntry } from "../app-navigation.ts";
import {
  resolveCurrentSelfUser,
  type AuthenticatedUser,
  type PresencePayload,
} from "../app/user-profile.ts";
import {
  presenceViewerActivity,
  projectPresencePayload,
  type PresenceViewer,
} from "../lib/presence-users.ts";
import type { ContextualSidebar } from "./sidebar-context-state.ts";

export type SidebarPresenceScope = {
  online: boolean;
  sessionKeys: ReadonlySet<string>;
  profileIds: ReadonlySet<string>;
  activityProfileIds: ReadonlySet<string>;
  selfUser?: AuthenticatedUser | null;
  selfInstanceId?: string;
};

type SidebarPresenceHost = {
  navigationView: SidebarNavigationView;
  contextualSidebar?: ContextualSidebar;
  sessionDataContext?: { gateway: { snapshot: { selfUser?: AuthenticatedUser | null } } };
  sessionData: { presenceInstanceId?: string; presencePayload: PresencePayload | undefined };
  reconciledSidebarZone(): { entries: readonly SidebarZoneEntry[] };
  mountedPresence(): {
    sessionKeys: ReadonlySet<string>;
    activityProfileIds: ReadonlySet<string>;
  };
};

/** Whose activity the sidebar shows: everyone online, or the mounted profile rows. */
export function sidebarPresenceActivityScope(
  host: Pick<SidebarPresenceHost, "navigationView" | "contextualSidebar" | "mountedPresence">,
) {
  const sessionsVisible = host.navigationView === "sessions" && !host.contextualSidebar;
  const { sessionKeys, activityProfileIds } = sessionsVisible
    ? host.mountedPresence()
    : { sessionKeys: new Set<string>(), activityProfileIds: new Set<string>() };
  return { online: host.navigationView === "online", sessionKeys, activityProfileIds };
}

/** The activity scope plus the saved person entries, whose presence the sidebar also shows. */
export function sidebarPresenceScope(host: SidebarPresenceHost): SidebarPresenceScope {
  const { online, sessionKeys, activityProfileIds } = sidebarPresenceActivityScope(host);
  const profileIds = new Set(activityProfileIds);
  for (const entry of host.reconciledSidebarZone().entries) {
    if (entry.type === "person") {
      profileIds.add(entry.profileId);
    }
  }
  return {
    online,
    sessionKeys,
    profileIds,
    activityProfileIds,
    selfUser: host.sessionDataContext?.gateway.snapshot.selfUser,
    selfInstanceId: host.sessionData.presenceInstanceId,
  };
}

function person(user: AuthenticatedUser) {
  return [user.id, user.identity?.type, user.identity?.id, user.name, user.email, user.avatarUrl];
}

export function sidebarPresencePresentation(
  payload: PresencePayload | undefined,
  scope: SidebarPresenceScope,
) {
  const self = resolveCurrentSelfUser({
    snapshotUser: scope.selfUser,
    presenceEntries: payload?.presence,
    presenceInstanceId: scope.selfInstanceId,
  });
  return JSON.stringify([
    scope.online && payload !== undefined,
    self ? [self.id, self.identity?.id] : null,
    projectPresencePayload(payload).users.flatMap((user) => {
      const watched = user.watchedSessions.filter((key) => scope.sessionKeys.has(key));
      const profile = user.identity?.type === "profile" && scope.profileIds.has(user.identity.id);
      const activity =
        user.identity?.type === "profile" && scope.activityProfileIds.has(user.identity.id);
      return scope.online || profile || watched.length
        ? [[person(user), scope.online || activity ? presenceViewerActivity(user) : null, watched]]
        : [];
    }),
  ]);
}

export function sidebarPresenceActivityViewers(
  host: SidebarPresenceHost,
): readonly PresenceViewer[] {
  const scope = sidebarPresenceActivityScope(host);
  return projectPresencePayload(host.sessionData.presencePayload).users.filter(
    (user) =>
      scope.online ||
      (user.identity?.type === "profile" && scope.activityProfileIds.has(user.identity.id)),
  );
}
