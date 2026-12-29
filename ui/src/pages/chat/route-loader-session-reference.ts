import { notFound, type RouteLocation } from "@openclaw/uirouter";
import type { SessionsResolveResult } from "../../../../packages/gateway-protocol/src/index.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import { pathForSession } from "../../app-session-path-builder.ts";
import type { SessionPathTarget } from "../../app-session-route-paths.ts";
import { RetiredGatewayScopeError } from "../../app/gateway-presentation-scope.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { prepareSessionNavigationHandoff } from "../../lib/sessions/navigation-handoff.ts";
import {
  findUiSessionRow,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  isUiGlobalSessionKey,
  normalizeAgentId,
  resolveAgentIdFromSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { subscribeToSharedRequest } from "../../lib/shared-request-subscription.ts";
import { sessionRouteHints } from "./route-draft.ts";
import { ambiguousSessionRouteData } from "./route-loader-ambiguous.ts";
import {
  configuredMainKey,
  literalSessionRoute,
  locationWithoutNavigationHints,
  mainSessionKey,
  type SessionRouteContext as ApplicationContext,
} from "./route-loader-context.ts";
import {
  findCachedShortSession,
  findLocalSessionReference,
  findSnapshotSessionReference,
} from "./route-loader-short-cache.ts";
import {
  resolveShortSessionReference,
  type SessionRoutePresentation,
  sessionReferenceResolution,
  type SessionReferenceResolution,
  type ShortSessionRetry,
} from "./route-loader-short-resolve.ts";
import type { ChatRouteData } from "./session-route-data.ts";
import type { MissingSessionRouteData } from "./session-route-missing-data.ts";

type SessionReferenceSearch = { agentId: string; key: string; slug?: string };

type PendingSessionReference = {
  controller: AbortController;
  promise: Promise<SessionReferenceResolution | null>;
  subscribers: Set<AbortSignal>;
};

const resolutionCache = new WeakMap<GatewayBrowserClient, Map<string, PendingSessionReference>>();

export async function missingSessionRouteData(
  context: ApplicationContext,
  face: BoardFace,
  agentId: string,
): Promise<MissingSessionRouteData> {
  const { registerSessionNotFoundEnglish } =
    await import("../../i18n/locales/en-session-not-found.ts");
  registerSessionNotFoundEnglish();
  const mainKey = resolveUiConfiguredMainKey({
    agentsList: context.agents.state.agentsList,
    hello: context.gateway.snapshot.hello,
  });
  const sessionKey = buildAgentMainSessionKey({ agentId, mainKey });
  return {
    kind: "missing-session",
    face,
    currentSessionHref: sessionNavigationTarget({
      context,
      face,
      sessionKey,
      agentId,
    }).href,
    sessionsHref: pathForRoute("sessions", context.basePath),
  };
}

export async function verifySessionReference(
  context: ApplicationContext,
  search: SessionReferenceSearch,
  signal: AbortSignal,
  current: () => boolean,
  revalidate: () => Promise<unknown>,
): Promise<void> {
  if (!current()) {
    return;
  }
  const resolution = await querySessionReference(context, search, signal);
  if (resolution?.kind === "not-found" && current()) {
    await revalidate();
  }
}

export async function querySessionReference(
  context: ApplicationContext,
  search: SessionReferenceSearch,
  signal: AbortSignal,
): Promise<SessionReferenceResolution | null> {
  const client = await waitForGatewayClient(context.gateway, signal);
  signal.throwIfAborted();
  const cache = resolutionCache.get(client) ?? new Map<string, PendingSessionReference>();
  resolutionCache.set(client, cache);
  const cacheKey = JSON.stringify([normalizeAgentId(search.agentId), search.key, search.slug]);
  let pending = cache.get(cacheKey);
  if (!pending || pending.controller.signal.aborted) {
    const controller = new AbortController();
    const { hello } = context.gateway.snapshot;
    const isCurrent = () =>
      context.gateway.snapshot.phase === "connected" &&
      context.gateway.snapshot.client === client &&
      context.gateway.snapshot.hello === hello;
    pending = {
      controller,
      promise: Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        if (!isCurrent()) {
          return null;
        }
        try {
          const result = await client.request<SessionsResolveResult>("sessions.resolve", {
            reference: { key: search.key, ...(search.slug ? { slug: search.slug } : {}) },
            agentId: search.agentId,
            includeGlobal: true,
            includeUnknown: true,
            allowMissing: true,
          });
          return isCurrent() ? sessionReferenceResolution(result) : null;
        } catch (error) {
          if (!isCurrent()) {
            return null;
          }
          throw error;
        }
      }),
      subscribers: new Set(),
    };
    cache.set(cacheKey, pending);
  }
  const shared = pending;
  return await subscribeToSharedRequest(shared, signal, signal, () => {
    if (shared.subscribers.size === 0 && cache.get(cacheKey) === shared) {
      cache.delete(cacheKey);
    }
  });
}

function canonicalSessionLocation(params: {
  context: ApplicationContext;
  location: RouteLocation;
  face: BoardFace;
  row: SessionRoutePresentation;
  shortIdLength?: number;
}): RouteLocation | null | undefined {
  const face = params.face;
  const agentId = resolveAgentIdFromSessionKey(params.row.key);
  const pathname = pathForSession(face, agentId, params.row.key, params.context.basePath, {
    displayName: params.row.displayName,
    mainKey: configuredMainKey(params.context),
    shortIdLength: params.shortIdLength,
  });
  if (!pathname) {
    return undefined;
  }
  const location = locationWithoutNavigationHints(params.location);
  const changed =
    pathname !== params.location.pathname || location.search !== params.location.search;
  return changed ? { ...location, pathname } : null;
}

function resolvedSessionRouteData(params: {
  context: ApplicationContext;
  location: RouteLocation;
  face: BoardFace;
  row: SessionRoutePresentation;
  preferenceDerived: boolean;
  isResolutionSourceCurrent: () => boolean;
  cachedRoster?: boolean;
  shortId?: string;
  mainTarget?: Extract<SessionPathTarget, { kind: "main" }>;
}): Extract<ChatRouteData, { kind: "session" }> | null {
  const face = params.preferenceDerived ? resolveSessionPreferredFace(params.row) : params.face;
  const mainTarget = isUiGlobalSessionKey(params.row.key) ? params.mainTarget : undefined;
  const canonicalLocation = canonicalSessionLocation({
    context: params.context,
    location: params.location,
    face,
    row: mainTarget ? { key: mainSessionKey(params.context, mainTarget) } : params.row,
    ...(params.shortId ? { shortIdLength: params.shortId.length } : {}),
  });
  if (canonicalLocation === undefined) {
    return null;
  }
  if (
    !params.cachedRoster &&
    !mainTarget &&
    canonicalLocation &&
    params.isResolutionSourceCurrent()
  ) {
    prepareSessionNavigationHandoff(
      params.context.gateway,
      canonicalLocation.pathname,
      params.row.key,
    );
  }
  return {
    kind: "session",
    sessionKey: params.row.key,
    ...(mainTarget
      ? { agentId: mainTarget.agentId }
      : params.row.agentId
        ? { agentId: params.row.agentId }
        : {}),
    ...sessionRouteHints(params.location),
    face,
    ...(params.shortId && params.shortId.length > 8 ? { shortId: params.shortId } : {}),
    ...(params.cachedRoster
      ? { sessionResolutionFromCache: "roster" as const }
      : canonicalLocation
        ? { canonicalLocation, canonicalLocationSource: params.location }
        : {}),
  };
}

type ReferenceSource = Pick<
  ApplicationContext["gateway"]["snapshot"],
  "phase" | "client" | "hello"
> & {
  profileId?: string;
};

export async function loadSessionReferenceRoute(
  presentation: {
    context: ApplicationContext;
    location: RouteLocation;
    face: BoardFace;
    preferenceDerived: boolean;
    isResolutionSourceCurrent: () => boolean;
  },
  target:
    | Exclude<SessionPathTarget, { kind: "main" }>
    | (Extract<SessionPathTarget, { kind: "main" }> & { sessionKey: string }),
  signal: AbortSignal,
  defaultsKnown: boolean,
  owner: ReferenceSource & {
    sessions: ApplicationContext["sessions"];
    revision: number;
    firstSignIn: boolean;
  },
  revalidation?: { sessionKey?: string },
  publication?: ReferenceSource & { event: GatewayEventFrame },
): Promise<ChatRouteData | ReturnType<typeof notFound>> {
  const {
    context,
    location: routeLocation,
    face,
    preferenceDerived,
    isResolutionSourceCurrent,
  } = presentation;
  signal.throwIfAborted();
  context.lifecycleAbortSignal?.throwIfAborted();
  const { gateway } = context;
  const { firstSignIn, revision } = owner;
  let confirmedProfile = owner.profileId;
  const sameConnection = () =>
    context.sessions === owner.sessions &&
    gateway.connectionRevision === revision &&
    (!firstSignIn || confirmedProfile !== undefined || gateway.snapshot.initialSignIn === true);
  const replaced = () =>
    firstSignIn ||
    (owner.phase === "connected" &&
      (gateway.snapshot.client !== owner.client || gateway.snapshot.hello !== owner.hello));
  const changed = () =>
    new RetiredGatewayScopeError("The Gateway connection changed while resolving the session.");
  const waitForProgress = async (waiting: AbortSignal) => {
    const { phase, client, hello } = gateway.snapshot;
    const ready = Promise.withResolvers<void>();
    const stop = gateway.subscribe((next) => {
      if (
        !sameConnection() ||
        next.phase !== phase ||
        next.client !== client ||
        next.hello !== hello ||
        (phase === "connected" &&
          (next.selfUser !== undefined || next.selfProfileFailed || next.accessLost))
      ) {
        ready.resolve();
      }
    });
    const cancel = listen(waiting, "abort", () => ready.reject(waiting.reason), { once: true });
    try {
      waiting.throwIfAborted();
      if (phase === "connected") {
        void gateway.loadSelfProfile().then(
          () => ready.resolve(),
          (error: unknown) => {
            if (
              error instanceof GatewayRequestError &&
              error.code === "UNAVAILABLE" &&
              error.retryable
            ) {
              return;
            }
            ready.reject(error);
          },
        );
      }
      await ready.promise;
    } finally {
      cancel();
      stop();
    }
  };
  const confirmOwner = async (retry?: ShortSessionRetry) => {
    const profileId = confirmedProfile ?? retry?.profileId;
    const connected = firstSignIn || owner.phase === "connected" || Boolean(retry);
    if (retry && (retry.revision !== revision || retry.profileId !== profileId)) {
      throw changed();
    }
    if (connected) {
      while (sameConnection()) {
        const { phase, client, hello, selfUser, selfProfileFailed, accessLost } = gateway.snapshot;
        const connecting =
          phase === "reconnecting" || phase === "connecting" || phase === "starting";
        const pendingProfile =
          phase === "connected" &&
          (profileId || firstSignIn) &&
          selfUser === undefined &&
          !selfProfileFailed &&
          !accessLost;
        if (!connecting && !pendingProfile) {
          break;
        }
        await waitForProgress(
          context.lifecycleAbortSignal
            ? AbortSignal.any([signal, context.lifecycleAbortSignal])
            : signal,
        );
        if (
          pendingProfile &&
          gateway.snapshot.phase === phase &&
          gateway.snapshot.client === client &&
          gateway.snapshot.hello === hello
        ) {
          break;
        }
      }
    }
    signal.throwIfAborted();
    context.lifecycleAbortSignal?.throwIfAborted();
    const snapshot = gateway.snapshot;
    const firstAdmission =
      firstSignIn &&
      !retry &&
      snapshot.initialSignIn &&
      snapshot.hello &&
      (!owner.hello || (snapshot.client === owner.client && snapshot.hello === owner.hello));
    if (
      !sameConnection() ||
      (connected && snapshot.phase !== "connected") ||
      (profileId && profileId !== snapshot.selfUser?.id) ||
      ((retry || replaced()) &&
        ((!profileId && !firstAdmission) ||
          snapshot.accessLost ||
          !canCallGatewayMethod(snapshot, "sessions.resolve", "operator.sessions.read", {
            requireAdvertisement: false,
          })))
    ) {
      throw changed();
    }
    if (firstSignIn) {
      confirmedProfile ??= snapshot.selfUser?.id;
    }
  };
  await confirmOwner();
  const prepared = () => {
    const { client, hello, phase, selfUser } = gateway.snapshot;
    return publication &&
      sameConnection() &&
      phase === "connected" &&
      publication.client === client &&
      publication.hello === hello &&
      publication.profileId === selfUser?.id
      ? publication.event
      : undefined;
  };
  const missing = () => missingSessionRouteData(context, face, target.agentId);
  const resolveReference = (key: string, slug?: string) =>
    querySessionReference(
      context,
      { key, agentId: target.agentId, ...(slug ? { slug } : {}) },
      signal,
    );
  const revalidatedResolution =
    revalidation?.sessionKey &&
    (target.kind === "short" || (target.kind === "literal" && target.slugCandidate))
      ? await resolveReference(revalidation.sessionKey)
      : undefined;
  if (revalidatedResolution === null) {
    throw new Error("The Gateway connection changed while resolving the session.");
  }
  if (target.kind === "main") {
    const { sessionKey } = target;
    const resolution = await resolveReference(sessionKey);
    if (resolution?.kind === "unique") {
      const resolved = resolvedSessionRouteData({
        ...presentation,
        row: resolution.session,
        mainTarget: target,
      });
      return resolved ?? notFound({ routeId: face });
    }
    const canonicalLocation = locationWithoutNavigationHints(routeLocation);
    return {
      kind: "session",
      sessionKey,
      ...sessionRouteHints(routeLocation),
      face,
      ...(canonicalLocation.search !== routeLocation.search
        ? { canonicalLocation, canonicalLocationSource: routeLocation }
        : {}),
    };
  }
  if (target.kind === "literal") {
    const cachedRow =
      defaultsKnown && !revalidation && !replaced()
        ? (findUiSessionRow(context, target.sessionKey, target.agentId) ??
          (context.sessions.state.resultCached && !preferenceDerived
            ? findLocalSessionReference(
                context.sessions.state.result?.sessions ?? [],
                target,
                configuredMainKey(context),
              )
            : undefined))
        : undefined;
    const resolution =
      revalidatedResolution ??
      (cachedRow
        ? ({ kind: "unique", session: cachedRow } as const)
        : await resolveReference(target.sessionKey, target.slugCandidate));
    if (resolution?.kind === "unique") {
      const resolved = resolvedSessionRouteData({
        ...presentation,
        row: resolution.session,
        cachedRoster: Boolean(cachedRow && context.sessions.state.resultCached),
      });
      return resolved ?? notFound({ routeId: face });
    }
    if (target.slugCandidate) {
      if (resolution?.kind === "not-found") {
        return missing();
      }
      if (resolution?.kind === "ambiguous") {
        return ambiguousSessionRouteData(
          context.basePath,
          configuredMainKey(context),
          face,
          resolution,
          routeLocation,
          preferenceDerived,
          target.slugCandidate,
        );
      }
    }
    return literalSessionRoute(context, target, routeLocation, defaultsKnown, signal);
  }
  const cached =
    revalidation || replaced() ? undefined : findCachedShortSession(context, routeLocation, target);
  if (cached && !cached.row) {
    const canonicalLocation = locationWithoutNavigationHints(routeLocation);
    const canonicalLocationChanged = canonicalLocation.search !== routeLocation.search;
    return {
      kind: "session",
      sessionKey: cached.sessionKey,
      agentId: target.agentId,
      ...sessionRouteHints(routeLocation),
      face,
      ...(target.shortId.length > 8 ? { shortId: target.shortId } : {}),
      ...(canonicalLocationChanged
        ? { canonicalLocation, canonicalLocationSource: routeLocation }
        : {}),
    };
  }
  let localRow = cached?.row;
  if (!cached && !preferenceDerived && !revalidation && !replaced()) {
    await context.sessions.whenCachedRosterSettled();
    signal.throwIfAborted();
    if (
      !replaced() &&
      context.gateway.snapshot.phase !== "connected" &&
      (defaultsKnown || context.sessions.cachedRoutingDefaults?.scope === "per-sender") &&
      context.sessions.state.resultCached
    ) {
      localRow = findLocalSessionReference(
        context.sessions.state.result?.sessions ?? [],
        target,
        configuredMainKey(context),
      );
    }
  }
  if (!localRow && !preferenceDerived && !revalidation && !replaced()) {
    if (context.gateway.snapshot.client?.offlineRecoveryPending) {
      await waitForGatewayClient(context.gateway, signal);
    }
    const snapshot = await findSnapshotSessionReference(context, target);
    signal.throwIfAborted();
    if (snapshot && !replaced()) {
      return {
        kind: "session",
        sessionKey: snapshot.key,
        agentId: snapshot.agentId,
        ...sessionRouteHints(routeLocation),
        face,
        sessionResolutionFromCache: "snapshot",
      };
    }
  }
  const resolveShort = async () => {
    let retry: ShortSessionRetry | undefined;
    for (;;) {
      if (retry || replaced()) {
        await confirmOwner(retry);
      }
      const { client, hello } = gateway.snapshot;
      const requireLiveResult = Boolean(retry) || replaced();
      const result = await resolveShortSessionReference(
        context,
        target,
        routeLocation,
        signal,
        prepared,
        requireLiveResult,
      );
      if (result.kind === "reconnect") {
        retry ??= result;
        continue;
      }
      if (
        requireLiveResult &&
        (!result.isCurrent() ||
          gateway.snapshot.client !== client ||
          gateway.snapshot.hello !== hello ||
          gateway.snapshot.accessLost)
      ) {
        throw changed();
      }
      return result;
    }
  };
  const resolution = revalidatedResolution
    ? { ...revalidatedResolution, isCurrent: isResolutionSourceCurrent }
    : localRow
      ? { kind: "unique" as const, session: localRow, isCurrent: isResolutionSourceCurrent }
      : await resolveShort();
  if (resolution.kind === "prepared") {
    const data: Extract<ChatRouteData, { kind: "session" }> = {
      kind: "session",
      sessionKey: resolution.session.key,
      agentId: resolution.session.agentId,
      face,
      routeLoadingSkeleton: true,
      ...(target.shortId.length > 8 ? { shortId: target.shortId } : {}),
      canonicalLocationSource: routeLocation,
    };
    data.canonicalLocationReady = resolution.resolution
      .then((resolved) => {
        if (
          !resolution.isCurrent() ||
          resolved.kind !== "unique" ||
          resolved.session.key !== resolution.session.key ||
          (resolved.session.agentId ?? resolveAgentIdFromSessionKey(resolved.session.key)) !==
            resolution.session.agentId
        ) {
          return null;
        }
        const canonical = resolvedSessionRouteData({
          ...presentation,
          isResolutionSourceCurrent: resolution.isCurrent,
          row: resolved.session,
          preferenceDerived: false,
          shortId: target.shortId,
        });
        const confirmedLocation = canonical ? (canonical.canonicalLocation ?? routeLocation) : null;
        if (confirmedLocation) {
          data.canonicalLocation = confirmedLocation;
          delete data.canonicalLocationReady;
        }
        return confirmedLocation;
      })
      .catch(() => null);
    return data;
  }
  if (resolution.kind === "not-found") {
    if (revalidatedResolution) {
      return missing();
    }
    const literalResolution = await resolveReference(target.literalSessionKey);
    if (literalResolution?.kind === "unique") {
      const literal = resolvedSessionRouteData({
        ...presentation,
        row: literalResolution.session,
      });
      return literal ?? notFound({ routeId: face });
    }
    return literalResolution?.kind === "not-found" ? missing() : notFound({ routeId: face });
  }
  if (resolution.kind === "ambiguous") {
    return ambiguousSessionRouteData(
      context.basePath,
      configuredMainKey(context),
      face,
      resolution,
      routeLocation,
      preferenceDerived,
      target.shortId,
    );
  }
  const resolved = resolvedSessionRouteData({
    ...presentation,
    isResolutionSourceCurrent: resolution.isCurrent,
    row: resolution.session,
    cachedRoster: Boolean(
      localRow && !cached?.fromCurrentNavigation && context.sessions.state.resultCached,
    ),
    shortId: target.shortId,
  });
  return resolved
    ? {
        ...resolved,
        ...(!localRow ? { routeLoadingSkeleton: true as const } : {}),
      }
    : notFound({ routeId: face });
}
