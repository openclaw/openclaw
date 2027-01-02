import type { RouteLocation, RouterState } from "@openclaw/uirouter";
import { isSettingsNavigationRoute } from "../app-navigation.ts";
import { isSessionRouteId, sameRouteLocation, type RouteId } from "../app-route-paths.ts";
import type { ChatRouteData } from "../pages/chat/session-route-data.ts";
import { selectRenderedRouteMatch } from "./router-outlet-presentation.ts";

export type ShellRouteState = {
  routeId?: RouteId;
  pendingSettingsRouteId?: RouteId;
  routeFailed?: boolean;
  renderedSessionKey?: string | null;
  location?: RouteLocation;
  committedRouteId?: RouteId;
  committedLocation?: RouteLocation;
  committedSessionKey?: string;
  sessionUrlPending?: boolean;
};

function sessionFromRouteData(
  routeId: RouteId,
  data: unknown,
): Extract<ChatRouteData, { kind: "session" }> | undefined {
  if (!isSessionRouteId(routeId)) {
    return undefined;
  }
  // SAFETY: Chat and Dashboard share the canonical session route loader.
  const record = data as ChatRouteData | undefined;
  return record?.kind === "session" ? record : undefined;
}

export function selectShellRouteState(routerState: RouterState<RouteId>): ShellRouteState {
  const pending = routerState.pendingMatches[0];
  const match = selectRenderedRouteMatch(routerState.matches[0], pending);
  const committedMatch = routerState.matches[0];
  const committedSession = committedMatch
    ? sessionFromRouteData(committedMatch.routeId, committedMatch.data)
    : undefined;
  const committedSessionKey = committedSession?.sessionKey.trim() || undefined;
  const renderedSessionKey =
    match === committedMatch
      ? committedSessionKey
      : match && sessionFromRouteData(match.routeId, match.data)?.sessionKey.trim();
  return {
    routeId: match?.routeId,
    pendingSettingsRouteId:
      pending && pending !== match && isSettingsNavigationRoute(pending.routeId)
        ? pending.routeId
        : undefined,
    location: match?.location ?? routerState.location ?? undefined,
    routeFailed: match
      ? match.status === "error" || match.status === "notFound"
      : routerState.status === "notFound" || undefined,
    renderedSessionKey: renderedSessionKey || (match?.data === undefined ? undefined : null),
    committedRouteId: committedMatch?.routeId,
    committedLocation: committedMatch?.location,
    committedSessionKey,
    sessionUrlPending:
      routerState.pendingMatches.length > 0 ||
      Boolean(committedSession?.canonicalLocationReady) ||
      Boolean(committedSession?.sessionResolutionFromCache),
  };
}

export function equalShellRouteState(previous: ShellRouteState, next: ShellRouteState): boolean {
  return (
    previous.routeId === next.routeId &&
    previous.routeFailed === next.routeFailed &&
    previous.renderedSessionKey === next.renderedSessionKey &&
    sameRouteLocation(previous.location, next.location) &&
    previous.committedRouteId === next.committedRouteId &&
    sameRouteLocation(previous.committedLocation, next.committedLocation) &&
    previous.committedSessionKey === next.committedSessionKey
  );
}
