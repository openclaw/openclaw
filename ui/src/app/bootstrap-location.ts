import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import type {
  ModelCatalogTarget,
  SessionsResolveResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { AgentsListResult } from "../api/types.ts";
import {
  isSessionRouteId,
  locationForRoute,
  pathForRoute,
  sameRouteLocation,
  type RouteId,
} from "../app-route-paths.ts";
import { routeIdFromPath, type ApplicationRouter } from "../app-routes.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { listen } from "../lib/reactive/listener.ts";
import { parseCatalogSessionKey } from "../lib/sessions/catalog-key.ts";
import {
  homeSessionRequiresConfirmation,
  resolveHomeSession,
} from "../lib/sessions/home-session.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  isUiGlobalSessionKey,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
} from "../lib/sessions/session-key.ts";
import { resolveChatSnapshotKey } from "../pages/chat/session-snapshot-key.ts";
import { isDefaultChatLanding } from "../pages/model-setup/first-run.ts";
import { newSessionLocationFromSearch, newSessionSearch } from "../pages/new-session/location.ts";
import type { PluginLanding } from "../plugins/control-ui-runtime.ts";
import { finishBootFrame } from "./boot-composer.ts";
import type {
  ApplicationContext,
  ApplicationGateway,
  ApplicationNavigationOptions,
} from "./context.ts";
import { waitForGatewayClient } from "./gateway-readiness.ts";
import { guestWelcomeApplies } from "./guest-welcome-handle.ts";
import { releasedSessionQuery, resolvePersistedAgentId } from "./released-session-query.ts";
import { loadGatewaySessionSelection } from "./settings.ts";

export function isPersistedSessionLanding(location: RouteLocation, basePath: string): boolean {
  return (
    isDefaultChatLanding(location, basePath) &&
    !/^\/chat\/main\/?$/u.test(location.pathname.slice(basePath.length))
  );
}

export function normalizeInitialApplicationLocation(
  location: RouteLocation,
  basePath: string,
  sessionKey: string,
  fallbackAgentId: string,
  mainKey?: string | null,
) {
  if (!isPersistedSessionLanding(location, basePath) || !sessionKey.trim()) {
    return location;
  }
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId.trim();
  if (!agentId) {
    return location;
  }
  const { options } = sessionNavigationTarget({
    face: "chat",
    sessionKey,
    fallbackAgentId: agentId,
    basePath,
    mainKey,
    exactKey: true,
  });
  if (options.pathname === pathForRoute("chat", basePath)) {
    return location;
  }
  const search = new URLSearchParams(location.search);
  new URLSearchParams(options.search).forEach((value, key) => search.set(key, value));
  return { ...location, pathname: options.pathname, search: search.size ? `?${search}` : "" };
}

// Home stays out of the connect-time catalog target until a hello shows this
// operator can open it; restricted operators would otherwise ask for a hidden session.
export function resolveBootstrapModelCatalogTarget(
  location: RouteLocation,
  basePath: string,
  gatewayUrl: string,
  home: { visible: boolean; mainKey: string },
): ModelCatalogTarget | undefined {
  const route = routeIdFromPath(location.pathname, basePath);
  if (route === "new-session") {
    const agentId = newSessionLocationFromSearch(location.search).agentId;
    return agentId ? { agentId } : {};
  }
  const selection = loadGatewaySessionSelection(gatewayUrl);
  if (route === "model-providers") {
    return selection.selectedAgentId ? { agentId: selection.selectedAgentId } : {};
  }
  const initial = normalizeInitialApplicationLocation(
    location,
    basePath,
    selection.sessionKey,
    selection.selectedAgentId ?? "",
    home.mainKey,
  );
  const target = sessionRefFromPath(initial.pathname, basePath);
  if (target) {
    const { agentId } = target;
    const isHome =
      target.kind === "main" ||
      (target.kind === "literal" &&
        parseAgentSessionKey(target.sessionKey)?.rest === home.mainKey.toLowerCase());
    if (isHome && !home.visible) {
      return { agentId };
    }
    return target.kind === "short"
      ? { agentId, shortId: target.shortId, slugHint: target.slugHint }
      : {
          agentId,
          sessionKey:
            target.kind === "main" ? buildAgentMainSessionKey({ agentId }) : target.sessionKey,
        };
  }
  if (isDefaultChatLanding(location, basePath)) {
    const parsed = parseAgentSessionKey(selection.sessionKey);
    const agentId = parsed?.agentId ?? selection.selectedAgentId;
    const agentScope = agentId ? { agentId } : {};
    const isHome =
      isUiGlobalSessionKey(selection.sessionKey) ||
      (parsed?.rest ?? selection.sessionKey).toLowerCase() === home.mainKey.toLowerCase();
    return isHome && !home.visible
      ? agentScope
      : { sessionKey: selection.sessionKey, ...agentScope };
  }
  return undefined;
}

export function navigateApplicationLink(
  context: Pick<ApplicationContext, "basePath" | "navigate">,
  url: URL,
): boolean {
  if (
    url.origin !== location.origin ||
    (url.pathname === location.pathname && url.search === location.search) ||
    url.hash.includes("=") ||
    ["gatewayUrl", "token", "password"].some((key) => url.searchParams.has(key)) ||
    releasedSessionQuery(url, context.basePath)
  ) {
    return false;
  }
  const route = routeIdFromPath(url.pathname, context.basePath);
  if (route) {
    context.navigate(route, url);
  }
  return route !== null;
}

export function applicationRouteLocation(
  router: Pick<ApplicationRouter, "getState">,
  basePath: string,
  routeId: RouteId,
  options?: ApplicationNavigationOptions,
): RouteLocation {
  const location = locationForRoute(routeId, basePath);
  const activeMatch = router.getState().matches[0];
  const activeDynamicPath =
    activeMatch?.routeId === routeId && routeId === "workboard"
      ? activeMatch.location.pathname
      : null;
  if (
    options?.pathname !== undefined ||
    options?.search !== undefined ||
    options?.hash !== undefined
  ) {
    return {
      ...location,
      pathname: options?.pathname ?? activeDynamicPath ?? location.pathname,
      search: options?.search ?? "",
      hash: options?.hash ?? "",
    };
  }
  return location;
}

export function createPluginLanding(params: {
  startup: RouteLocation;
  basePath: string;
  history: Pick<RouterHistory, "location" | "listen">;
  initialRoutingLocation: RouteLocation;
  setupDecision: Promise<void> | null;
  resolveInitialLocation: () => Promise<RouteLocation>;
  signal: AbortSignal;
  replace: ApplicationContext["replace"];
}) {
  const { startup, basePath, history, signal, replace } = params;
  if (
    startup.search ||
    startup.hash ||
    (startup.pathname !== basePath && startup.pathname !== `${basePath}/`)
  ) {
    return undefined;
  }
  let eligible = true;
  let active = false;
  const cancel = () => {
    eligible = false;
    active = false;
  };
  const stop = history.listen(cancel);
  listen(signal, "abort", stop, { once: true });
  return {
    cancel,
    offer: async (page: PluginLanding) => {
      await params.setupDecision;
      if (!eligible) {
        return;
      }
      const fallback = await params.resolveInitialLocation();
      const current = history.location();
      if (
        !eligible ||
        signal.aborted ||
        page.signal.aborted ||
        ![startup, params.initialRoutingLocation, fallback].some((location) =>
          sameRouteLocation(current, location),
        )
      ) {
        return;
      }
      eligible = false;
      replace(page.route, { pathname: page.pathname, search: page.search });
      active = true;
      listen(
        page.signal,
        "abort",
        () => {
          const route = routeIdFromPath(fallback.pathname, basePath);
          if (active && route && !signal.aborted) {
            replace(route, fallback);
          }
        },
        { once: true, signal },
      );
    },
  };
}

export async function isResolvedDefaultLanding(
  resolved: Promise<RouteLocation>,
  history: Pick<RouterHistory, "location">,
  basePath: string,
): Promise<boolean> {
  const landing = await resolved;
  const current = history.location();
  return isDefaultChatLanding(current, basePath) || sameRouteLocation(current, landing);
}

export function createInitialApplicationLocationResolver(params: {
  fallback: RouteLocation;
  signal: AbortSignal;
  resolve: () => Promise<RouteLocation>;
}): () => Promise<RouteLocation> {
  let ready: Promise<RouteLocation> | null = null;
  return () =>
    (ready ??= params.resolve().catch((error: unknown) => {
      if (params.signal.aborted) {
        return params.fallback;
      }
      throw error;
    }));
}

export async function resolveInitialApplicationLocation(params: {
  location: RouteLocation;
  basePath: string;
  sessionKey: string | (() => string);
  gateway: Pick<ApplicationGateway, "snapshot" | "subscribe">;
  agentsList: () => AgentsListResult | null;
  ensureAgentsList?: () => Promise<AgentsListResult | null>;
  selectedAgentId?: string | null | (() => string | null | undefined);
  signal: AbortSignal;
}): Promise<RouteLocation> {
  const readSessionKey = () =>
    (typeof params.sessionKey === "function" ? params.sessionKey() : params.sessionKey).trim();
  const readSelectedAgentId = () =>
    typeof params.selectedAgentId === "function"
      ? params.selectedAgentId()
      : params.selectedAgentId;
  const released = releasedSessionQuery(params.location, params.basePath);
  if (released) {
    const { gateway, basePath, location } = params;
    if (
      released.sessionKey &&
      !params.agentsList()?.mainKey?.trim() &&
      !(gateway.snapshot.phase === "connected" && gateway.snapshot.hello)
    ) {
      await waitForGatewayClient(gateway, params.signal);
    }
    const defaults = { agentsList: params.agentsList(), hello: gateway.snapshot.hello };
    const mainKey = resolveUiConfiguredMainKey(defaults);
    const fallbackAgent =
      resolvePersistedAgentId(readSelectedAgentId(), defaults.agentsList) ??
      resolveUiDefaultAgentId(defaults);
    return {
      ...location,
      pathname: released.path(fallbackAgent, mainKey) ?? pathForRoute(released.face, basePath),
      search: released.search,
    };
  }
  if (!isPersistedSessionLanding(params.location, params.basePath)) {
    return params.location;
  }
  const client = await waitForGatewayClient(params.gateway, params.signal);
  const hello = params.gateway.snapshot.hello;
  const agentsList = (await params.ensureAgentsList?.()) ?? params.agentsList();
  params.signal.throwIfAborted();
  if (params.gateway.snapshot.client !== client || params.gateway.snapshot.hello !== hello) {
    return resolveInitialApplicationLocation(params);
  }
  const defaults = { agentsList, hello };
  const mainKey = resolveUiConfiguredMainKey(defaults);
  const defaultAgentId = resolveUiDefaultAgentId(defaults);
  let sessionKey = readSessionKey() || params.gateway.snapshot.sessionKey;
  const selectedAgentId = readSelectedAgentId();
  let agentId =
    parseAgentSessionKey(sessionKey)?.agentId ??
    resolvePersistedAgentId(selectedAgentId, agentsList) ??
    defaultAgentId;
  if (agentsList && !resolvePersistedAgentId(agentId, agentsList)) {
    agentId = resolvePersistedAgentId(selectedAgentId, agentsList) ?? defaultAgentId;
    sessionKey = buildAgentMainSessionKey({ agentId, mainKey });
  }

  const identity = resolveUiConversationIdentity(defaults, sessionKey, agentId);
  sessionKey = identity.sessionKey;
  agentId = identity.agentId ?? agentId;
  const parsed = parseAgentSessionKey(sessionKey);
  const isMain =
    isUiGlobalSessionKey(sessionKey) ||
    (parsed?.rest ?? sessionKey).toLowerCase() === mainKey.toLowerCase();
  let resolved: SessionsResolveResult | null = null;
  if (!isMain && !parseCatalogSessionKey(sessionKey)) {
    try {
      resolved = await client.request<SessionsResolveResult>(
        "sessions.resolve",
        {
          key: sessionKey,
          agentId,
          allowMissing: true,
        },
        { signal: params.signal },
      );
    } catch {
      params.signal.throwIfAborted();
    }
    params.signal.throwIfAborted();
    if (params.gateway.snapshot.client !== client || params.gateway.snapshot.hello !== hello) {
      return resolveInitialApplicationLocation(params);
    }
    if (resolved && !resolved.ok) {
      sessionKey = buildAgentMainSessionKey({ agentId, mainKey });
    }
  }

  if ((isMain || resolved?.ok === false) && homeSessionRequiresConfirmation({ hello })) {
    let available: boolean;
    try {
      available = await resolveHomeSession({ client, hello }, { sessionKey, agentId, mainKey });
    } catch (error) {
      params.signal.throwIfAborted();
      const { snapshot } = params.gateway;
      if (
        snapshot.phase === "connected" &&
        snapshot.client === client &&
        snapshot.hello === hello
      ) {
        throw error;
      }
      return resolveInitialApplicationLocation(params);
    }
    params.signal.throwIfAborted();
    if (params.gateway.snapshot.client !== client || params.gateway.snapshot.hello !== hello) {
      return resolveInitialApplicationLocation(params);
    }
    if (!available && !guestWelcomeApplies({ hello })) {
      return {
        ...locationForRoute("new-session", params.basePath),
        search: newSessionSearch(agentId),
      };
    }
  }

  const row = resolved?.ok ? resolved : undefined;
  return normalizeInitialApplicationLocation(
    params.location,
    params.basePath,
    row?.key ?? sessionKey,
    row?.agentId ?? agentId,
    mainKey,
  );
}

export function subscribeForegroundChatBootstrap({
  router,
  gateway,
  agents,
  agentSelection,
  connectionBootstrap,
  initialChatRoute,
  chatSubmissions,
}: Pick<
  ApplicationContext,
  "gateway" | "agents" | "agentSelection" | "connectionBootstrap" | "chatSubmissions"
> & {
  router: ApplicationRouter;
  initialChatRoute: boolean;
}): () => void {
  connectionBootstrap.setForegroundRoute(initialChatRoute ? undefined : null);
  const bootPath = window.location.pathname;
  const synchronizeRoute = (state: ReturnType<ApplicationRouter["getState"]>) => {
    const match = state.pendingMatches[0] ?? state.matches[0];
    if (!match && state.status === "idle") {
      return;
    }
    const data = asOptionalRecord(match?.data);
    const key =
      data?.kind === "session" && typeof data.sessionKey === "string" ? data.sessionKey : null;
    const foregroundRoute =
      !isSessionRouteId(match?.routeId) ||
      chatSubmissions.creation ||
      (key !== null && chatSubmissions.creationFor(key)?.admitted === false)
        ? null
        : match.status === "pending"
          ? undefined
          : match.status === "success" && key && !parseCatalogSessionKey(key)
            ? resolveChatSnapshotKey(
                {
                  settings: gateway.connection,
                  client: gateway.snapshot.client,
                  agentsList: agents.state.agentsList,
                  hello: gateway.snapshot.hello,
                  assistantAgentId: agentSelection.state.selectedId,
                },
                {
                  sessionKey: key,
                  agentId: typeof data?.agentId === "string" ? data.agentId : undefined,
                },
              )
            : null;
    connectionBootstrap.setForegroundRoute(foregroundRoute);
    if (window.location.pathname !== bootPath || foregroundRoute === null) {
      finishBootFrame();
    }
  };
  const synchronize = () => synchronizeRoute(router.getState());
  const stopConnection = gateway.subscribe((snapshot) => {
    connectionBootstrap.synchronize({
      client: snapshot.client,
      connected: snapshot.phase === "connected",
    });
    synchronize();
  });
  const stops = [
    stopConnection,
    router.subscribe(synchronizeRoute),
    agentSelection.subscribe(synchronize),
    chatSubmissions.subscribeCreate(synchronize),
  ];
  return () => stops.forEach((stop) => stop());
}
