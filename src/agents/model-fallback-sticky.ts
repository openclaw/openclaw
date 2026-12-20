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
function routeKey(route: StickyRoute): string {
  return JSON.stringify([route.provider, route.model, route.configuredFallbackProfileId ?? null]);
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

function resolveStickyCandidate(
  entry: StickyEntry | undefined,
  candidates: ModelFallbackCandidate[],
  stickyRefusalFallback?: boolean,
) {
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
    (entry.cause === "refusal" ? stickyRefusalFallback === true : now <= stickyDeadline(entry))
      ? candidates.findIndex((candidate) => routeKey(candidate) === routeKey(entry.fallback))
      : -1;
  const stickyCandidate = stickyIndex > 0 ? candidates[stickyIndex] : undefined;
  return { requested, requestedKey, stickyCandidate, stickyIndex };
}

function stickyDeadline(entry: StickyEntry) {
  return Math.min(entry.lastUsedAtMs + IDLE_WINDOW_MS, entry.stuckAtMs + HARD_CAP_MS);
}

export function hasStickySessionFallback(sessionId: string) {
  return stickyFallbacks.has(sessionId);
}

export function peekStickySessionFallback(
  sessionId: string,
  stickyRefusalFallback: boolean,
  candidates: () => ModelFallbackCandidate[],
) {
  const entry = stickyFallbacks.get(sessionId);
  if (!entry) {
    return undefined;
  }
  return resolveStickyCandidate(entry, candidates(), stickyRefusalFallback).stickyCandidate;
}

export function takeStickySessionFallback(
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
  clearTimeout(entry?.expiry);
  stickyFallbacks.delete(sessionId);
  const { requested, requestedKey, stickyCandidate, stickyIndex } = resolveStickyCandidate(
    entry,
    candidates,
    params.stickyRefusalFallback,
  );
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
    log.info(
      `Session ${sessionId}: trying sticky ${entry.cause} fallback ${buildModelCatalogRef(stickyCandidate.provider, stickyCandidate.model)} before ${requestedKey}`,
    );
  }
  return {
    candidates: orderedCandidates,
    attempts: skippedAttempt ? [skippedAttempt] : [],
    record(winner: ModelFallbackCandidate, attempts: readonly FallbackAttempt[]) {
      if (!requested || routeKey(winner) === routeKey(requested)) {
        return;
      }
      const reuseSticky = stickyCandidate && routeKey(winner) === routeKey(stickyCandidate);
      const requestedFailures = attempts.filter(
        (attempt) =>
          attempt !== skippedAttempt &&
          buildModelCatalogRef(attempt.provider, attempt.model) === requestedKey,
      );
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
      clearTimeout(stickyFallbacks.get(sessionId)?.expiry);
      const next: StickyEntry = {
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
      const sessionKey = params.sessionKey;
      if (cause === "rate_limit" && sessionKey) {
        next.expiry = runOutsideAsyncWorkScope(() =>
          setTimeout(
            () => {
              if (stickyFallbacks.get(sessionId) === next) {
                emitSessionLifecycleEvent({
                  sessionKey,
                  scope: "runtime",
                  reason: "model-retry",
                  catalogChanged: true,
                });
              }
            },
            stickyDeadline(next) - usedAtMs + 1,
          ).unref(),
        );
      }
      stickyFallbacks.delete(sessionId);
      stickyFallbacks.set(sessionId, next);
      pruneMapToMaxSize(stickyFallbacks, MAX_STICKY_SESSIONS);
      if (sessionKey && !reuseSticky) {
        emitSessionLifecycleEvent({
          sessionKey,
          scope: "runtime",
          reason: "model-retry",
          catalogChanged: true,
        });
      }
    },
  };
}
