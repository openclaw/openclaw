import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import {
  isProviderRefusalFailoverCode,
  MODEL_FALLBACK_SKIPPED_CODE,
  PROVIDER_REFUSAL_FAILOVER_LABEL,
  type FallbackAttempt,
  type ModelCandidate,
  type ModelFallbackCandidate,
} from "./model-fallback.types.js";

const IDLE_WINDOW_MS = 10 * 60_000;
const HARD_CAP_MS = 30 * 60_000;
const MAX_STICKY_SESSIONS = 1024;
const log = createSubsystemLogger("model-fallback");

type StickyRoute = ModelCandidate & { configuredFallbackProfileId?: string };

type StickyEntry = {
  cause: "rate_limit" | "refusal";
  requested: ModelCandidate;
  fallback: StickyRoute;
  stuckAtMs: number;
  lastUsedAtMs: number;
  expiry?: ReturnType<typeof setTimeout>;
};

/** A configured route: the same model under another named profile is a different route. */
function routeKey(route: StickyRoute | undefined): string | undefined {
  return (
    route &&
    JSON.stringify([route.provider, route.model, route.configuredFallbackProfileId ?? null])
  );
}

function publishRouteChange(sessionKey: string | undefined) {
  if (sessionKey) {
    emitSessionLifecycleEvent({
      sessionKey,
      scope: "runtime",
      reason: "model-retry",
      catalogChanged: true,
    });
  }
}

const stickyFallbacks = resolveGlobalMap<string, StickyEntry>(
  Symbol.for("openclaw.stickySessionFallbacks"),
  "close-and-restart",
);

export function forgetStickyRefusalFallback(sessionId: string | undefined): void {
  if (sessionId && stickyFallbacks.get(sessionId)?.cause === "refusal") {
    stickyFallbacks.delete(sessionId);
  }
}

function stickyDeadline(entry: StickyEntry) {
  return Math.min(entry.lastUsedAtMs + IDLE_WINDOW_MS, entry.stuckAtMs + HARD_CAP_MS);
}

function rememberFallback(sessionId: string, sessionKey: string | undefined, entry: StickyEntry) {
  stickyFallbacks.set(sessionId, entry);
  pruneMapToMaxSize(stickyFallbacks, MAX_STICKY_SESSIONS);
  if (entry.cause === "rate_limit" && sessionKey) {
    entry.expiry = runOutsideAsyncWorkScope(() =>
      setTimeout(
        () => {
          if (stickyFallbacks.get(sessionId) === entry) {
            stickyFallbacks.delete(sessionId);
            publishRouteChange(sessionKey);
          }
        },
        stickyDeadline(entry) - Date.now() + 1,
      ).unref(),
    );
  }
}

export function planStickySessionFallback(
  params: {
    sessionId?: string;
    sessionKey?: string;
    stickySessionFallback?: boolean;
    stickyRefusalFallback?: boolean;
  },
  candidates: ModelFallbackCandidate[],
) {
  const sessionId = params.sessionId;
  if (params.stickySessionFallback !== true || !sessionId) {
    return undefined;
  }
  const entry = stickyFallbacks.get(sessionId);
  const requested = candidates.find((candidate) => candidate.routeOrigin === "requested");
  // Candidate IDs are already resolved. Collapsing a leading provider here
  // can move a failure or a previous winner to a different model.
  const requestedKey = requested
    ? buildModelCatalogRef(requested.provider, requested.model)
    : undefined;
  const now = Date.now();
  const stickyIndex =
    entry &&
    requestedKey === buildModelCatalogRef(entry.requested.provider, entry.requested.model) &&
    (entry.cause === "refusal"
      ? params.stickyRefusalFallback === true
      : now <= stickyDeadline(entry))
      ? candidates.findIndex((candidate) => routeKey(candidate) === routeKey(entry.fallback))
      : -1;
  const stickyCandidate = stickyIndex > 0 ? candidates[stickyIndex] : undefined;
  let orderedCandidates = candidates;
  let skippedAttempt: FallbackAttempt | undefined;
  if (stickyCandidate && requested && entry) {
    const refusal = entry.cause === "refusal";
    skippedAttempt = {
      provider: requested.provider,
      model: requested.model,
      error: `Trying ${buildModelCatalogRef(stickyCandidate.provider, stickyCandidate.model)} first after ${refusal ? `the ${PROVIDER_REFUSAL_FAILOVER_LABEL} this session` : "a recent rate limit in this session"}`,
      reason: refusal ? "unknown" : "rate_limit",
      code: MODEL_FALLBACK_SKIPPED_CODE,
    };
    orderedCandidates = [
      stickyCandidate,
      ...candidates.slice(0, stickyIndex),
      ...candidates.slice(stickyIndex + 1),
    ];
  }
  let replacement: StickyEntry | undefined;
  return {
    candidates: orderedCandidates,
    attempts: skippedAttempt ? [skippedAttempt] : [],
    logAttempt() {
      if (stickyCandidate && entry) {
        log.info(
          `Session ${sessionId}: trying sticky ${entry.cause} fallback ${buildModelCatalogRef(stickyCandidate.provider, stickyCandidate.model)} before ${requestedKey}`,
        );
      }
    },
    [Symbol.dispose]() {
      const current = stickyFallbacks.get(sessionId);
      if (current && current !== entry) {
        return;
      }
      if (current) {
        clearTimeout(current.expiry);
        stickyFallbacks.delete(sessionId);
      }
      if (replacement?.cause === "rate_limit" && Date.now() > stickyDeadline(replacement)) {
        replacement = undefined;
      }
      if (replacement) {
        rememberFallback(sessionId, params.sessionKey, replacement);
      }
      if (routeKey(current && stickyCandidate) !== routeKey(replacement?.fallback)) {
        publishRouteChange(params.sessionKey);
      }
    },
    record(winner: ModelFallbackCandidate, attempts: readonly FallbackAttempt[]) {
      if (!requested || routeKey(winner) === routeKey(requested)) {
        return;
      }
      const reuseSticky = stickyCandidate && routeKey(winner) === routeKey(stickyCandidate);
      const requestedFailures = attempts.filter((attempt) => {
        const planned = attempt.plannedModel ?? attempt;
        return (
          attempt !== skippedAttempt &&
          buildModelCatalogRef(planned.provider, planned.model) === requestedKey
        );
      });
      const cause = requestedFailures.some((attempt) => isProviderRefusalFailoverCode(attempt.code))
        ? "refusal"
        : requestedFailures.some((attempt) => attempt.reason === "rate_limit")
          ? "rate_limit"
          : reuseSticky
            ? entry?.cause
            : undefined;
      if (!cause) {
        return;
      }
      const usedAtMs = Date.now();
      replacement = {
        cause,
        requested: { provider: requested.provider, model: requested.model },
        fallback: {
          provider: winner.provider,
          model: winner.model,
          ...(winner.configuredFallbackProfileId
            ? { configuredFallbackProfileId: winner.configuredFallbackProfileId }
            : {}),
        },
        stuckAtMs: reuseSticky && entry ? entry.stuckAtMs : usedAtMs,
        lastUsedAtMs: usedAtMs,
      };
    },
  };
}
