import { isSettingsTakeover, type ShellNavigationIntent } from "../app-navigation.ts";
import {
  isSessionRouteId,
  pluginSlugCandidate,
  pluginTabSlugFromPath,
  sameRouteLocation,
} from "../app-route-paths.ts";
import { isRouteId, type RouteId } from "../app-routes.ts";
import { pathForSession } from "../app-session-path-builder.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { enterCommunityInviteVisit } from "../components/community-invite-state.ts";
import type { BoardFace } from "../lib/board/settings.ts";
import { isMobileBrowserPlatform } from "../lib/browser-platform.ts";
import { prepareSessionNavigationHandoff } from "../lib/sessions/navigation-handoff.ts";
import {
  findUiSessionRow,
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFaceForKey,
  sessionNavigationTarget,
} from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
} from "../lib/sessions/session-key.ts";
import { settingsParentTarget } from "../lib/settings-navigation.ts";
import { modelProvidersFirstRun } from "../pages/model-providers/route.ts";
import { newSessionSearch, type NewSessionTarget } from "../pages/new-session/location.ts";
import { selectApplicationSession } from "./agent-selection.ts";
import type { ShellRouteState } from "./app-host-route-state.ts";
import type { ShellOwnedElements } from "./app-shell-components.ts";
import type { ApplicationContext, ApplicationNavigationOptions } from "./context.ts";
import { readDeletedSessionStartup } from "./deleted-session-startup.ts";
import { isMobileNavLayout } from "./mobile-nav-layout.ts";
import { considerRouteRestore, persistRoute } from "./native-route-memory.ts";
import {
  isNativeEmbedHost,
  isNativeMobileHost,
  isNativeWebChromeHost,
} from "./native-web-chrome.ts";
import type { NavDrawerCloseOptions } from "./navigation-surface.ts";
import { resolveOnboardingMode } from "./onboarding-mode.ts";

export interface ShellNavigationHost {
  readonly context: ApplicationContext | undefined;
  readonly elements?: ShellOwnedElements;
  activeSessionKey: string;
  routeState: ShellRouteState;
  lastWorkspaceLocation: ({ routeId: RouteId } & Required<ApplicationNavigationOptions>) | null;
  custodianMinimizeRequestId: number;
  firstUse: boolean;
  lastConcreteRouteId: RouteId | undefined;
  didConsiderNativeRouteRestore: boolean;
  settingsSearchQuery: string;
  closeNavDrawer(options?: NavDrawerCloseOptions): void;
  ensureAgentsList(
    snapshot: ApplicationContext["gateway"]["snapshot"],
    agents?: ApplicationContext["agents"],
  ): void;
}

export function isFirstUseRoute({ routeId, location }: ShellRouteState): boolean {
  if (!location) {
    return false;
  }
  return routeId === "custodian"
    ? resolveOnboardingMode(location.search)
    : routeId === "model-providers" && modelProvidersFirstRun(location.search);
}

export class ShellNavigationOwner {
  private pendingComposerFocus?: () => void;

  get composerFocusRequested(): boolean {
    return this.pendingComposerFocus !== undefined;
  }

  private communityInviteVisitAllowed: boolean | undefined;

  constructor(private readonly host: ShellNavigationHost) {}

  get communityInviteAllowed(): boolean {
    return this.communityInviteVisitAllowed === true;
  }

  selectChatSession(sessionKey: string, agentId?: string | null): void {
    const context = this.host.context;
    if (!context) {
      return;
    }
    selectApplicationSession({
      selection: context.agentSelection,
      gateway: context.gateway,
      sessionKey,
      agentId,
    });
    const face = resolveSessionPreferredFaceForKey(context, sessionKey, agentId);
    this.navigate(
      face,
      sessionNavigationTarget({
        context,
        face,
        sessionKey,
        ...(agentId ? { agentId } : {}),
        preferenceDerivedFace: true,
      }).options,
    );
  }

  chatNavigationOptions(face: BoardFace, options?: ApplicationNavigationOptions) {
    const sessionKey = this.host.activeSessionKey.trim();
    const context = this.host.context;
    return (
      options ??
      (sessionKey && context
        ? sessionNavigationTarget({ context, face, sessionKey }).options
        : undefined)
    );
  }

  readonly navigate = (
    routeId: string,
    options?: ApplicationNavigationOptions,
    intent?: ShellNavigationIntent,
    onNavigated?: () => void,
  ): void => {
    const context = this.host.context;
    if (!context || !isRouteId(routeId)) {
      return;
    }
    this.closeAssistantSheet();
    // The synchronous history write retires the previous drawer focus request.
    // Close afterward so this destination's focus return remains pending.
    const target = isSessionRouteId(routeId)
      ? this.chatNavigationOptions(routeId, options)
      : options;
    this.pendingComposerFocus = onNavigated;
    if (onNavigated) {
      const finish = (success: boolean) => {
        if (this.pendingComposerFocus === onNavigated) {
          this.pendingComposerFocus = undefined;
          if (success) {
            onNavigated();
          }
        }
      };
      void context.navigateAndWait(routeId, target).then(
        () => finish(true),
        () => finish(false),
      );
    } else {
      context.navigate(routeId, target);
    }
    if (
      intent !== "sidebar-section" ||
      !isMobileNavLayout() ||
      isNativeWebChromeHost() ||
      isNativeMobileHost() ||
      isNativeEmbedHost()
    ) {
      // The destination can retire its opener; return to the stable content surface.
      this.host.closeNavDrawer({
        restoreFocus:
          routeId === "new-session" && (onNavigated || !isMobileBrowserPlatform())
            ? false
            : "content",
        finishMotion: true,
      });
    }
  };

  recoverNotFoundRoute(): boolean {
    const context = this.host.context;
    const location = this.host.routeState.location ?? window.location;
    if (context && pluginSlugCandidate(location.pathname, context.basePath)) {
      if (context.gateway.snapshot.phase !== "connected") {
        return false;
      }
      if (pluginTabSlugFromPath(location.pathname, context.basePath)) {
        context.replace("plugin", {
          pathname: location.pathname,
          search: location.search,
          hash: location.hash,
        });
        return true;
      }
    }
    return isSessionRouteId(this.host.routeState.routeId)
      ? this.replaceChatWithCurrentSession()
      : true;
  }

  replaceChatWithCurrentSession(): boolean {
    const context = this.host.context;
    const sessionKey = this.host.activeSessionKey.trim();
    if (!context) {
      return true;
    }
    if (!parseAgentSessionKey(sessionKey) && context.gateway.snapshot.phase !== "connected") {
      return false;
    }
    const face = this.host.routeState.routeId === "dashboard" ? "dashboard" : "chat";
    if (face === "chat" && readDeletedSessionStartup(context, sessionKey)) {
      return true;
    }
    const sessionWasDeleted = context.sessions.deletionState(sessionKey);
    const activeSessionRow = findUiSessionRow(context, sessionKey);
    const attemptedPathname = this.host.routeState.location?.pathname;
    const activeRouteFailed =
      !attemptedPathname ||
      attemptedPathname === sessionNavigationTarget({ context, face, sessionKey }).options.pathname;
    const parsedAgentId = parseAgentSessionKey(sessionKey)?.agentId;
    const knownAgents = context.agents.state.agentsList?.agents;
    const replacementAgentId =
      parsedAgentId &&
      (!knownAgents || knownAgents.some((agent) => normalizeAgentId(agent.id) === parsedAgentId))
        ? parsedAgentId
        : resolveSessionNavigationAgentId(context);
    const replacementSessionKey =
      !sessionWasDeleted && (activeSessionRow?.key || !activeRouteFailed)
        ? sessionKey
        : buildAgentMainSessionKey({
            agentId: replacementAgentId,
            mainKey: resolveUiConfiguredMainKey({
              agentsList: context.agents.state.agentsList,
              hello: context.gateway.snapshot.hello,
            }),
          });
    if (sessionWasDeleted && replacementSessionKey === sessionKey) {
      return true;
    }
    if (replacementSessionKey !== sessionKey) {
      this.host.activeSessionKey = replacementSessionKey;
      selectApplicationSession({
        selection: context.agentSelection,
        gateway: context.gateway,
        sessionKey: replacementSessionKey,
      });
    }
    context.replace(
      face,
      sessionNavigationTarget({ context, face, sessionKey: replacementSessionKey }).options,
    );
    return true;
  }

  recoverDeletedActiveSession(): void {
    const context = this.host.context;
    const routeId = this.host.routeState.routeId;
    const sessionKey = this.host.activeSessionKey.trim();
    if (!context || !routeId || !isSessionRouteId(routeId) || !sessionKey) {
      return;
    }
    const selectedSessionDeleted = context.sessions.deletionState(sessionKey);
    if (selectedSessionDeleted) {
      this.replaceChatWithCurrentSession();
    }
  }

  synchronizeSessionUrl(): void {
    const context = this.host.context;
    const { routeId, location, committedRouteId, committedLocation, committedSessionKey } =
      this.host.routeState;
    if (
      !context ||
      context.gateway.snapshot.phase !== "connected" ||
      this.host.routeState.sessionUrlPending ||
      !isSessionRouteId(committedRouteId) ||
      routeId !== committedRouteId ||
      !committedLocation ||
      !committedSessionKey ||
      !sameRouteLocation(location, committedLocation) ||
      !sameRouteLocation(window.location, committedLocation)
    ) {
      return;
    }
    const target = sessionRefFromPath(committedLocation.pathname, context.basePath);
    const row = context.sessions.presentation.result?.sessions.find(
      (candidate) => candidate.key === committedSessionKey,
    );
    if (target?.kind !== "short" || !row?.displayName?.trim()) {
      return;
    }
    const pathname = pathForSession(committedRouteId, target.agentId, row.key, context.basePath, {
      displayName: row.displayName,
      shortIdLength: target.shortId.length,
    });
    if (!pathname || pathname === committedLocation.pathname) {
      return;
    }
    prepareSessionNavigationHandoff(context.gateway, pathname, row.key);
    context.replace(committedRouteId, { ...committedLocation, pathname });
  }

  private closeAssistantSheet(): void {
    if (this.host.elements?.assistantPanel?.hasAttribute("data-assistant-sheet")) {
      this.host.context?.assistantDock.close();
    }
  }

  updateRouteState(routeState: ShellRouteState): void {
    const previous = this.host.routeState;
    const { committedRouteId, committedSessionKey, committedLocation } = routeState;
    this.host.routeState = routeState;
    if (
      previous.committedRouteId !== committedRouteId ||
      (isSessionRouteId(committedRouteId)
        ? previous.committedSessionKey !== committedSessionKey
        : !sameRouteLocation(previous.committedLocation, committedLocation))
    ) {
      this.closeAssistantSheet();
    }
    if (routeState.routeId !== undefined) {
      if (this.host.lastConcreteRouteId === "custodian" && routeState.routeId !== "custodian") {
        this.host.custodianMinimizeRequestId += 1;
      }
      this.host.lastConcreteRouteId = routeState.routeId;
    }
    if (!this.host.firstUse && isFirstUseRoute(routeState)) {
      this.host.firstUse = true;
      this.communityInviteVisitAllowed = enterCommunityInviteVisit(true);
    } else if (routeState.routeId && this.communityInviteVisitAllowed === undefined) {
      this.communityInviteVisitAllowed = enterCommunityInviteVisit(this.host.firstUse);
    }
    const committedPathname = committedLocation?.pathname ?? "";
    const committedSearch = committedLocation?.search ?? "";
    const routeContext = this.host.context;
    if (committedRouteId && routeContext) {
      const pendingDiffers =
        routeContext.chatSubmissions.creation ||
        routeState.routeId !== committedRouteId ||
        (routeState.location?.pathname ?? "") !== committedPathname ||
        (routeState.location?.search ?? "") !== committedSearch;
      if (!this.host.didConsiderNativeRouteRestore) {
        this.host.didConsiderNativeRouteRestore = true;
        const storedRoute = pendingDiffers
          ? null
          : considerRouteRestore(committedRouteId, committedPathname, committedSearch);
        if (storedRoute) {
          routeContext.replace(storedRoute.routeId, {
            pathname: storedRoute.pathname,
            search: storedRoute.search,
          });
          return;
        }
      }
      if (!pendingDiffers) {
        const committedSessionDeleted =
          committedSessionKey !== undefined &&
          routeContext.sessions.deletionState(committedSessionKey);
        if (committedSessionDeleted) {
          if (
            committedRouteId === "chat" &&
            readDeletedSessionStartup(routeContext, committedSessionKey)
          ) {
            return;
          }
          this.replaceChatWithCurrentSession();
          return;
        }
        persistRoute(committedRouteId, committedPathname, committedSearch);
        if (committedSessionKey) {
          this.host.activeSessionKey = committedSessionKey;
          selectApplicationSession({
            selection: routeContext.agentSelection,
            gateway: routeContext.gateway,
            sessionKey: committedSessionKey,
            background: true,
          });
        }
      }
    }
    const context = this.host.context;
    if (context) {
      this.host.ensureAgentsList(context.gateway.snapshot);
    }
    this.synchronizeSessionUrl();
    if (
      routeState.routeId &&
      !isSettingsTakeover(
        routeState.routeId,
        context?.gateway.snapshot.hello?.controlUiTabs,
        routeState.location,
        context?.basePath,
      )
    ) {
      if (routeState.routeId !== "settings") {
        this.host.settingsSearchQuery = "";
      }
      this.host.lastWorkspaceLocation = {
        routeId: routeState.routeId,
        pathname: routeState.location?.pathname ?? "",
        search: routeState.location?.search ?? "",
        hash: routeState.location?.hash ?? "",
      };
    }
  }

  newSessionRouteAgentId(): string {
    if (this.host.routeState.routeId !== "new-session") {
      return "";
    }
    return (
      new URLSearchParams(this.host.routeState.location?.search ?? "").get("agent")?.trim() ?? ""
    );
  }

  openNewSession(agentId: string, target?: NewSessionTarget, onNavigated?: () => void): void {
    this.navigate(
      "new-session",
      { search: newSessionSearch(agentId, target) },
      undefined,
      onNavigated,
    );
  }

  leaveSettingsLevel(): void {
    const { routeId, location } = this.host.routeState;
    const basePath = this.host.context?.basePath ?? "";
    const parent =
      routeId && isRouteId(routeId) ? settingsParentTarget(routeId, location, basePath) : null;
    if (parent) {
      const { routeId: parentRoute, ...parentLocation } = parent;
      this.navigate(parentRoute, parentLocation);
      return;
    }
    this.exitSettings();
  }

  exitSettings(): void {
    const previous = this.host.lastWorkspaceLocation;
    if (previous) {
      const { routeId, ...location } = previous;
      this.navigate(routeId, location);
      return;
    }
    this.navigate("chat");
  }
}

export type ShellNavigationCapability = Pick<ShellNavigationOwner, keyof ShellNavigationOwner>;
