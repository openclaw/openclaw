import type { RouteLocation } from "@openclaw/uirouter";
import type {
  ModelsSnapshotEvent,
  SessionsResolveResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionPathTarget } from "../../app-session-route-paths.ts";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { normalizeAgentId, parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { holdMovedOfflineMessages } from "./composer-queue-persistence.ts";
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

export async function resolveShortSessionReference(
  context: ApplicationContext,
  target: Extract<SessionPathTarget, { kind: "short" }>,
  location: RouteLocation,
  signal: AbortSignal,
): Promise<ResolvedShortSessionReference | PreparedShortSessionReference> {
  const client = await waitForGatewayClient(context.gateway, signal);
  signal.throwIfAborted();
  const { gateway, sessions } = context;
  const { hello } = gateway.snapshot;
  const profileId = gateway.snapshot.selfUser?.id;
  const connectionRevision = gateway.connectionRevision;
  const lifecycleSignal = context.lifecycleAbortSignal;
  let retired = false;
  const isCurrent = () =>
    !retired &&
    !signal.aborted &&
    !lifecycleSignal?.aborted &&
    context.sessions === sessions &&
    gateway.connectionRevision === connectionRevision &&
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.snapshot.hello === hello &&
    gateway.snapshot.selfUser?.id === profileId;
  let canonicalizationPending = false;
  const resolution = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const result = await client.request<SessionsResolveResult>("sessions.resolve", {
      shortId: target.shortId,
      ...(target.slugHint ? { slugHint: target.slugHint } : {}),
      agentId: target.agentId,
      allowMissing: true,
    });
    signal.throwIfAborted();
    if (result.ok && !canonicalizationPending && isCurrent()) {
      const session = parseAgentSessionKey(result.key);
      if (
        session &&
        session.agentId !== target.agentId &&
        sessionKeyUuid(result.key)?.startsWith(
          sessionKeyUuid(target.literalSessionKey) ?? target.shortId.toLowerCase(),
        ) &&
        holdMovedOfflineMessages(
          { client, connected: true, settings: gateway.connection },
          { sessionKey: `agent:${target.agentId}:${session.rest}`, agentId: target.agentId },
        )
      ) {
        showToast({
          severity: "error",
          placement: "top-right",
          message: "The conversation changed. Review this message before retrying.",
        });
      }
    }
    return { ...sessionReferenceResolution(result), isCurrent };
  });
  const currentResolution = async () => {
    const result = await resolution;
    return result.isCurrent()
      ? result
      : resolveShortSessionReference(context, target, location, signal);
  };
  if (target.namespace !== "chat" || location.search || location.hash || !hello) {
    return currentResolution();
  }
  const prepared = createDeferredCore<PreparedShortSessionReference>();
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
  stopEvents = gateway.subscribeEvents((event) => {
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
  });
  stopGateway = gateway.subscribe(() => {
    if (!isCurrent()) {
      retire();
    }
  });
  const listenerOptions = { once: true, signal: listeners.signal };
  listen(signal, "abort", abort, listenerOptions);
  if (lifecycleSignal) {
    listen(lifecycleSignal, "abort", abort, listenerOptions);
  }
  try {
    signal.throwIfAborted();
    lifecycleSignal?.throwIfAborted();
    if (!isCurrent()) {
      retire();
    }
    const result = await Promise.race([resolution, prepared.promise]);
    if (result.kind === "prepared") {
      if (!isCurrent()) {
        return await currentResolution();
      }
      canonicalizationPending = true;
      void resolution.then(stop, stop);
    } else if (!isCurrent()) {
      return await currentResolution();
    }
    return result;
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
