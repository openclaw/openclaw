import type { RouteLocation } from "@openclaw/uirouter";
import type {
  ModelsSnapshotEvent,
  SessionsResolveResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionPathTarget } from "../../app-session-route-paths.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { normalizeAgentId, parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import type { SessionRouteContext as ApplicationContext } from "./route-loader-context.ts";
import { sessionKeyUuid } from "./route-loader-short-cache.ts";
export type SessionRoutePresentation = Pick<
  GatewaySessionRow,
  "key" | "agentId" | "displayName" | "boardFace"
>;

export type SessionReferenceResolution =
  | { kind: "not-found" }
  | { kind: "unique"; session: SessionRoutePresentation }
  | { kind: "ambiguous"; sessions: SessionRoutePresentation[]; truncated: boolean };

type PreparedShortSessionReference = {
  kind: "prepared";
  session: { key: string; agentId: string };
  resolution: Promise<SessionReferenceResolution>;
  isCurrent: () => boolean;
};

type ResolvedShortSessionReference = SessionReferenceResolution & {
  isCurrent: () => boolean;
};

export type ShortSessionRetry = {
  kind: "reconnect";
  profileId: string | undefined;
  revision: number;
};

export async function resolveShortSessionReference(
  context: ApplicationContext,
  target: Extract<SessionPathTarget, { kind: "short" }>,
  location: RouteLocation,
  signal: AbortSignal,
  initialPublication?: () => GatewayEventFrame | undefined,
  requireLiveResult = false,
): Promise<ResolvedShortSessionReference | PreparedShortSessionReference | ShortSessionRetry> {
  const client = await waitForGatewayClient(context.gateway, signal);
  signal.throwIfAborted();
  const { gateway, sessions } = context;
  const { hello } = gateway.snapshot;
  let profileId = gateway.snapshot.selfUser?.id;
  const connectionRevision = gateway.connectionRevision;
  const lifecycleSignal = context.lifecycleAbortSignal;
  let retired = false;
  const sameHello = () =>
    !retired &&
    !signal.aborted &&
    !lifecycleSignal?.aborted &&
    context.sessions === sessions &&
    gateway.connectionRevision === connectionRevision &&
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.snapshot.hello === hello;
  const isCurrent = () => sameHello() && gateway.snapshot.selfUser?.id === profileId;
  const resolution = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const result = await client.request<SessionsResolveResult>("sessions.resolve", {
      shortId: target.shortId,
      ...(target.slugHint ? { slugHint: target.slugHint } : {}),
      agentId: target.agentId,
      allowMissing: true,
    });
    signal.throwIfAborted();
    return { ...sessionReferenceResolution(result), isCurrent };
  });
  const acceptPrepared =
    !requireLiveResult &&
    target.namespace === "chat" &&
    !location.search &&
    !location.hash &&
    hello;
  if (!hello && !profileId) {
    return resolution;
  }
  const prepared = createDeferredCore<PreparedShortSessionReference | ShortSessionRetry>();
  let canonicalizationPending = false;
  let stopEvents = () => {};
  let stopGateway = () => {};
  const listeners = new AbortController();
  const stop = () => {
    stopEvents();
    stopGateway();
    listeners.abort();
  };
  const retire = () => {
    retired = true;
    stop();
  };
  const abort = () => {
    retire();
    prepared.reject(signal.aborted ? signal.reason : lifecycleSignal?.reason);
  };
  const onEvent = (event: GatewayEventFrame) => {
    if (event.event !== "models.snapshot" || !isCurrent()) {
      return;
    }
    // SAFETY: The Gateway observer already accepted this authenticated connect publication.
    const publication = event.payload as ModelsSnapshotEvent;
    const supplied = publication.target;
    const scope = publication.scope;
    if (
      !("shortId" in supplied) ||
      supplied.agentId !== target.agentId ||
      supplied.shortId !== target.shortId ||
      supplied.slugHint !== target.slugHint ||
      !scope.sessionKey ||
      !scope.agentId ||
      normalizeAgentId(scope.agentId) !== normalizeAgentId(target.agentId) ||
      parseAgentSessionKey(scope.sessionKey)?.agentId !== normalizeAgentId(target.agentId) ||
      !sessionKeyUuid(scope.sessionKey)?.startsWith(target.shortId.toLowerCase())
    ) {
      return;
    }
    prepared.resolve({
      kind: "prepared",
      session: { key: scope.sessionKey, agentId: scope.agentId },
      resolution,
      isCurrent,
    });
  };
  if (acceptPrepared) {
    stopEvents = gateway.subscribeEvents(onEvent);
    const publication = initialPublication?.();
    if (publication) {
      onEvent(publication);
    }
  }
  const reconnect = (): ShortSessionRetry | undefined =>
    gateway.snapshot.phase !== "connected" ||
    gateway.connectionRevision !== connectionRevision ||
    context.sessions !== sessions ||
    (gateway.snapshot.client && gateway.snapshot.client !== client)
      ? { kind: "reconnect", profileId, revision: connectionRevision }
      : undefined;
  const checkOwner = () => {
    if (sameHello()) {
      profileId ??= gateway.snapshot.selfUser?.id;
    }
    if (!isCurrent()) {
      const retry = reconnect();
      if (retry) {
        prepared.resolve(retry);
      }
      retire();
    }
  };
  stopGateway = gateway.subscribe(checkOwner);
  const listenerOptions = { once: true, signal: listeners.signal };
  listen(signal, "abort", abort, listenerOptions);
  if (lifecycleSignal) {
    listen(lifecycleSignal, "abort", abort, listenerOptions);
  }
  try {
    signal.throwIfAborted();
    lifecycleSignal?.throwIfAborted();
    checkOwner();
    const result = await Promise.race([resolution, prepared.promise]);
    const retry = reconnect();
    if (retry) {
      return retry;
    }
    if (result.kind === "prepared") {
      if (!isCurrent()) {
        const resolved = await resolution;
        return reconnect() ?? resolved;
      }
      canonicalizationPending = true;
      void resolution.then(stop, stop);
    }
    return result;
  } catch (error) {
    const retry = reconnect();
    if (retry) {
      return retry;
    }
    throw error;
  } finally {
    stopEvents();
    if (!canonicalizationPending) {
      stop();
    }
  }
}

export function sessionReferenceResolution(
  result: SessionsResolveResult,
): SessionReferenceResolution {
  if (result.ok) {
    return { kind: "unique", session: result };
  }
  return result.candidates?.length
    ? { kind: "ambiguous", sessions: result.candidates, truncated: result.candidates.length === 10 }
    : { kind: "not-found" };
}
