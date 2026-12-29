import type { RouteLoaderOptions, RouteLocation, RouteMatch } from "@openclaw/uirouter";
import { notFound } from "@openclaw/uirouter";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import { INTERNAL_SESSION_PATH_PARAM } from "../../app-route-paths.ts";
import { sessionRefFromPath } from "../../app-session-route-paths.ts";
import type { ApplicationContext as FullApplicationContext } from "../../app/context.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import { catalogSessionKeyFromSearch } from "../../lib/sessions/catalog-key.ts";
import {
  homeSessionRequiresConfirmation,
  resolveHomeSession,
} from "../../lib/sessions/home-session.ts";
import { SESSION_FACE_PREFERENCE_PARAM } from "../../lib/sessions/route-navigation.ts";
import { PendingSessionCreate } from "./pending-session-create-lazy.ts";
import { sessionRouteHints } from "./route-draft.ts";
import { loadCatalogShareRouteFromLocation } from "./route-loader-catalog-share.ts";
import {
  configuredMainKey,
  hasConfiguredMainKey,
  literalSessionRoute,
  locationWithoutNavigationHints,
  locationWithoutSearchParam,
  mainSessionKey,
  type SessionRouteContext as ApplicationContext,
} from "./route-loader-context.ts";
import type { ChatRouteData } from "./session-route-data.ts";

export type { ChatRouteData, SessionChatRouteData } from "./session-route-data.ts";

export function sessionRouteTargetFromLocation(
  context: ApplicationContext,
  location: RouteLocation,
) {
  const mainKey = configuredMainKey(context);
  const direct = sessionRefFromPath(location.pathname, context.basePath, mainKey);
  if (direct) {
    return { target: direct, location };
  }
  const internalPath = new URLSearchParams(location.search).get(INTERNAL_SESSION_PATH_PARAM);
  if (!internalPath) {
    return null;
  }
  const target = sessionRefFromPath(internalPath, context.basePath, mainKey);
  return target
    ? {
        target,
        location: {
          ...locationWithoutSearchParam(location, INTERNAL_SESSION_PATH_PARAM),
          pathname: internalPath,
        },
      }
    : null;
}

export async function loadChatRoute(
  context: ApplicationContext,
  location: RouteLocation,
  face: BoardFace,
  signal: AbortSignal,
  revalidation?: {
    sessionKey?: string;
    catalogProfileRelation?: Extract<ChatRouteData, { kind: "session" }>["catalogProfileRelation"];
  },
): Promise<ChatRouteData | ReturnType<typeof notFound>> {
  const { client: initialClient, hello: initialHello } = context.gateway.snapshot;
  const isResolutionSourceCurrent = () =>
    context.gateway.snapshot.phase === "connected" &&
    context.gateway.snapshot.client === initialClient &&
    context.gateway.snapshot.hello === initialHello;
  const catalogShareRoute =
    face === "chat" && (await loadCatalogShareRouteFromLocation(context, location, signal));
  if (catalogShareRoute) {
    return catalogShareRoute;
  }
  const resolvedTarget = sessionRouteTargetFromLocation(context, location);
  if (!resolvedTarget || resolvedTarget.target.namespace !== face) {
    return notFound({ routeId: face });
  }
  const { target } = resolvedTarget;
  if (
    target.kind === "literal" &&
    context.sessions.cachedRoutingDefaults &&
    target.slugCandidate &&
    context.sessions.cachedRoutingDefaults.scope === "per-sender"
  ) {
    await context.sessions.whenCachedRosterSettled();
    signal.throwIfAborted();
  }
  const routeLocation = resolvedTarget.location;
  const preferenceDerived =
    new URLSearchParams(routeLocation.search).get(SESSION_FACE_PREFERENCE_PARAM) === "1";
  const presentation = {
    context,
    isResolutionSourceCurrent,
    location: routeLocation,
    face,
    preferenceDerived,
  };
  const defaultsUsable =
    hasConfiguredMainKey(context) &&
    (context.offlineSessionDefaults?.scope ?? context.agents.state.agentsList?.scope) !== "global";
  const catalogKey = catalogSessionKeyFromSearch(routeLocation.search);
  if (target.kind === "main" && catalogKey) {
    const { loadCatalogSessionRoute } = await import("./route-loader-catalog-share.runtime.ts");
    return loadCatalogSessionRoute(
      {
        ...presentation,
        key: catalogKey,
        agentId: target.agentId,
        signal,
        revalidation,
      },
      configuredMainKey,
      locationWithoutNavigationHints,
    );
  }

  if (
    target.kind === "main" &&
    (preferenceDerived ||
      !defaultsUsable ||
      context.offlineSessionDefaults?.homeRequiresConfirmation)
  ) {
    await waitForGatewayClient(context.gateway, signal);
  }
  const reference =
    target.kind === "main" ? { ...target, sessionKey: mainSessionKey(context, target) } : target;
  if (reference.kind === "main") {
    const { sessionKey } = reference;
    const homeSnapshot = context.gateway.snapshot;
    if (homeSessionRequiresConfirmation(homeSnapshot)) {
      const available = await resolveHomeSession(homeSnapshot, {
        sessionKey,
        agentId: reference.agentId,
        mainKey: configuredMainKey(context),
      });
      signal.throwIfAborted();
      if (
        context.gateway.snapshot.client !== homeSnapshot.client ||
        context.gateway.snapshot.hello !== homeSnapshot.hello
      ) {
        throw new Error("The Gateway connection changed while resolving Home.");
      }
      if (!available) {
        return { kind: "unavailable-home", agentId: reference.agentId, face };
      }
    }
    if (!preferenceDerived) {
      return { kind: "session", sessionKey, ...sessionRouteHints(routeLocation), face };
    }
  }
  const defaultsKnown =
    defaultsUsable ||
    (target.kind === "literal" &&
      (context.sessions.cachedRoutingDefaults?.scope === "per-sender" ||
        (context.gateway.snapshot.phase === "connected" && hasConfiguredMainKey(context))));
  if (target.kind === "literal") {
    if (!preferenceDerived && !target.slugCandidate) {
      return literalSessionRoute(context, target, routeLocation, defaultsKnown, signal);
    }
    if (!defaultsKnown) {
      await waitForGatewayClient(context.gateway, signal);
      if (hasConfiguredMainKey(context)) {
        return await loadChatRoute(context, routeLocation, face, signal, revalidation);
      }
    }
  }
  const { gateway, sessions } = context;
  if (target.kind === "short" && gateway.snapshot.client?.offlineRecoveryPending) {
    await waitForGatewayClient(gateway, signal);
  }
  const readSource = () => {
    const { phase, client, hello, selfUser } = gateway.snapshot;
    return { phase, client, hello, profileId: selfUser?.id };
  };
  const short = target.kind === "short" && !revalidation;
  const owner = {
    ...readSource(),
    sessions,
    revision: gateway.connectionRevision,
    firstSignIn: false,
  };
  const stopOwner =
    !revalidation &&
    !owner.profileId &&
    (owner.client || (!sessions.cachedRoutingDefaults && !context.offlineSessionDefaults))
      ? gateway.subscribe((next) => {
          if (
            !owner.firstSignIn &&
            !owner.hello &&
            owner.phase !== "connected" &&
            next.initialSignIn
          ) {
            owner.firstSignIn = true;
            owner.revision = gateway.connectionRevision;
          }
          if (
            next.phase !== "connected" ||
            !next.client ||
            !next.hello ||
            owner.revision !== gateway.connectionRevision
          ) {
            return;
          }
          if (!owner.hello && owner.phase !== "connected") {
            owner.phase = next.phase;
            owner.client = next.client;
            owner.hello = next.hello;
          }
          if (owner.client === next.client && owner.hello === next.hello && !next.accessLost) {
            owner.profileId ??= next.selfUser?.id;
          }
        })
      : undefined;
  let prepared: (ReturnType<typeof readSource> & { event: GatewayEventFrame }) | undefined;
  const stop = short
    ? gateway.subscribeEvents((event) => {
        if (event.event === "models.snapshot" && gateway.snapshot.phase === "connected") {
          prepared = { ...readSource(), event };
        }
      })
    : undefined;
  const { loadSessionReferenceRoute } = await import("./route-loader-session-reference.ts").finally(
    () => {
      stopOwner?.();
      stop?.();
    },
  );
  return loadSessionReferenceRoute(
    presentation,
    reference,
    signal,
    defaultsKnown,
    owner,
    revalidation,
    prepared,
  );
}

export async function loadSessionPage(
  context: FullApplicationContext,
  face: BoardFace,
  { location, signal, cause, deps }: RouteLoaderOptions,
) {
  const current =
    cause === "revalidate"
      ? context.router
          .getState()
          .matches.find((match) => match.routeId === face && match.deps === deps)
      : undefined;
  // SAFETY: Matching this face selects only this page's loadChatRoute result.
  const data = current?.data as ChatRouteData | undefined;
  const result = await loadChatRoute(
    context,
    location,
    face,
    signal,
    cause === "revalidate" && data?.kind === "session" ? data : undefined,
  );
  if ("kind" in result && result.kind === "session") {
    const creation = context.chatSubmissions.creationFor(result.sessionKey);
    if (creation) {
      result.creation = creation;
    }
    if (result.creation || context.placementStartup.get(result.sessionKey)?.initialTurn) {
      await PendingSessionCreate.preload();
      signal.throwIfAborted();
    }
  }
  return result;
}

export async function verifyChatSessionRoute(
  context: ApplicationContext,
  target: Pick<RouteMatch, "data" | "location" | "abortController">,
  verifySession: boolean,
  current: () => boolean,
  revalidate: () => Promise<unknown>,
): Promise<void> {
  // SAFETY: Only chat/dashboard matches loaded here reach this owner.
  const data = target.data as ChatRouteData | undefined;
  if (!current()) {
    return;
  }
  if (verifySession && data?.kind === "unavailable-home") {
    await revalidate();
    return;
  }
  if (data?.kind !== "session") {
    return;
  }
  const reference = sessionRouteTargetFromLocation(context, target.location)?.target;
  if (reference?.kind === "main" && homeSessionRequiresConfirmation(context.gateway.snapshot)) {
    await revalidate();
    return;
  }
  if (
    (!verifySession && !data.sessionResolutionFromCache) ||
    !reference ||
    !(reference.kind === "short" || (reference.kind === "literal" && reference.slugCandidate))
  ) {
    return;
  }
  if (data.sessionResolutionFromCache) {
    await revalidate();
    return;
  }
  const { verifySessionReference } = await import("./route-loader-session-reference.ts");
  return verifySessionReference(
    context,
    { key: data.sessionKey, agentId: reference.agentId },
    target.abortController.signal,
    current,
    revalidate,
  );
}
