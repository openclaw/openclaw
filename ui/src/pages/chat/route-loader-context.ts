import type { RouteLocation } from "@openclaw/uirouter";
import { pathForSession } from "../../app-session-path-builder.ts";
import type { SessionPathTarget } from "../../app-session-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import {
  SESSION_FACE_PREFERENCE_PARAM,
  SESSION_NAVIGATION_KEY_PARAM,
} from "../../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { sessionRouteHints } from "./route-draft.ts";
import type { ChatRouteData } from "./session-route-data.ts";

export type SessionRouteContext = Pick<
  ApplicationContext,
  | "offlineSessionDefaults"
  | "agents"
  | "agentSelection"
  | "basePath"
  | "gateway"
  | "sessions"
  | "router"
  | "lifecycleAbortSignal"
>;

export function locationWithoutSearchParam(
  location: RouteLocation,
  ...keys: string[]
): RouteLocation {
  const params = new URLSearchParams(location.search);
  for (const key of keys) {
    params.delete(key);
  }
  const search = params.toString();
  return { ...location, search: search ? `?${search}` : "" };
}

export function locationWithoutNavigationHints(location: RouteLocation): RouteLocation {
  return locationWithoutSearchParam(
    location,
    SESSION_FACE_PREFERENCE_PARAM,
    SESSION_NAVIGATION_KEY_PARAM,
  );
}

export function configuredMainKey(context: SessionRouteContext): string {
  if (!hasConfiguredMainKey(context) && context.sessions.cachedRoutingDefaults) {
    return context.sessions.cachedRoutingDefaults.mainKey;
  }
  return (
    context.offlineSessionDefaults?.mainKey ??
    resolveUiConfiguredMainKey({
      agentsList: context.agents.state.agentsList,
      hello: context.gateway.snapshot.hello,
    })
  );
}

export function hasConfiguredMainKey(context: SessionRouteContext): boolean {
  return Boolean(
    context.offlineSessionDefaults?.mainKey.trim() ||
    context.agents.state.agentsList?.mainKey?.trim() ||
    (context.gateway.snapshot.phase === "connected" && context.gateway.snapshot.hello),
  );
}

export function mainSessionKey(
  context: SessionRouteContext,
  target: Extract<SessionPathTarget, { kind: "main" }>,
): string {
  return buildAgentMainSessionKey({
    agentId: target.agentId,
    mainKey: configuredMainKey(context),
  });
}

export function literalSessionRoute(
  context: SessionRouteContext,
  target: Extract<SessionPathTarget, { kind: "literal" }>,
  location: RouteLocation,
  defaultsKnown: boolean,
  signal: AbortSignal,
): Extract<ChatRouteData, { kind: "session" }> {
  const { sessionKey, namespace: face } = target;
  const parsed = parseAgentSessionKey(sessionKey);
  const navigation = locationWithoutNavigationHints(location);
  const canonical = () => {
    const mainKey = configuredMainKey(context).toLowerCase();
    if (!parsed || parsed.rest.toLowerCase() !== mainKey) {
      return null;
    }
    const pathname = pathForSession(face, parsed.agentId, sessionKey, context.basePath, {
      mainKey,
    });
    return pathname && pathname !== location.pathname ? { ...navigation, pathname } : null;
  };
  const data: Extract<ChatRouteData, { kind: "session" }> = {
    kind: "session",
    sessionKey,
    ...sessionRouteHints(location),
    face,
  };
  const next =
    (defaultsKnown && canonical()) || (navigation.search !== location.search && navigation);
  if (next) {
    data.canonicalLocation = next;
  }
  if (!defaultsKnown && parsed) {
    data.canonicalLocationReady = waitForGatewayClient(context.gateway, signal)
      .then(canonical)
      .catch(() => null);
  }
  if (next || data.canonicalLocationReady) {
    data.canonicalLocationSource = location;
  }
  return data;
}
