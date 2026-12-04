import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isSummaryProviderError } from "../../../packages/agent-core/src/harness/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { extractErrorHttpStatus } from "../../shared/assistant-error-format.js";
import type { CompactionSafeguardCancellation } from "../agent-hooks/compaction-safeguard-runtime.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../embedded-agent-helpers/assistant-message-failures.js";
import { describeFailoverError, hasModelFallbackStop } from "../failover-error.js";
import { extractFailoverHttpStatus } from "../failover/retry-evidence.js";
import type { EmbeddedAgentCompactResult } from "./types.js";

const COMPACTION_PROVIDER_4XX = new Set([400, 401, 403, 429]);
const COMPACTION_PROVIDER_5XX = new Set([500, 502, 503, 504]);
const COMPACTION_TEXT_REASONS: ReadonlyArray<
  readonly [reason: string, fragments: readonly string[], match?: "all"]
> = [
  [
    "unshrinkable_request",
    ["estimated foreground request budget still exceeds", "no complete recent message fits beside"],
  ],
  ["no_compactable_entries", ["nothing to compact", "no real conversation messages"]],
  // Both backends' phrases mean the transcript is already small enough.
  ["below_threshold", ["below threshold", "already under target"]],
  ["already_compacted", ["already compacted", "already_compacted"]],
  ["deferred_background", ["deferred to background"]],
  ["live_context_still_exceeds_target", ["still exceeds target"]],
  ["transcript_persistence_failed", ["session transcript", "not persisted"], "all"],
  ["guard_blocked", ["compaction safeguard"]],
  ["summary_failed", ["summary"]],
  ["timeout", ["timed out", "timeout"]],
];

export const DEFERRED_CONTEXT_ENGINE_COMPACTION_REASON =
  "deferred to background context-engine maintenance";

export function buildCompactionFailureResult(
  reason: string,
  failure?: EmbeddedAgentCompactResult["failure"],
): EmbeddedAgentCompactResult {
  return { ok: false, compacted: false, reason, ...(failure ? { failure } : {}) };
}

function isGenericCompactionCancelledReason(reason: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(reason);
  return normalized === "compaction cancelled" || normalized === "error: compaction cancelled";
}

/** Preserve terminal failures; otherwise project display text and failure provenance together. */
export function resolveCompactionFailure(params: {
  error: unknown;
  safeguardCancellation?: CompactionSafeguardCancellation | null;
  abortSignal?: AbortSignal;
}): { reason: string; error: unknown } {
  if (hasModelFallbackStop(params.error)) {
    throw params.error;
  }
  const reason = formatErrorMessage(params.error);
  // AgentSessionCompaction wraps hook cancellation in a plain Error("Compaction cancelled").
  // Only that wrapper yields to safeguard provenance; genuine errors and caller aborts win.
  const cancellation =
    !params.abortSignal?.aborted &&
    params.error instanceof Error &&
    params.error.name === "Error" &&
    isGenericCompactionCancelledReason(reason)
      ? params.safeguardCancellation
      : undefined;
  return { reason: cancellation?.reason ?? reason, error: cancellation?.error ?? params.error };
}

function findSummaryProviderError(error: unknown) {
  let current = error;
  while (current instanceof Error) {
    if (isSummaryProviderError(current)) {
      return current;
    }
    current = current.cause;
  }
  return undefined;
}

/** Classify the retained provider response, not the compaction wrappers' display text. */
export function describeCompactionFailure(
  error: unknown,
): ReturnType<typeof describeFailoverError> {
  const providerFailure = findSummaryProviderError(error);
  const reason = classifyAssistantFailoverReason(providerFailure?.response);
  if (providerFailure && reason) {
    const signal = buildAssistantFailoverSignal(providerFailure.response);
    return {
      message: signal.message ?? providerFailure.message,
      rawError: signal.message,
      reason,
      status: signal.status,
      code: signal.code,
      provider: signal.provider,
      model: providerFailure.response.model,
    };
  }
  return describeFailoverError(error);
}

/**
 * Only an actual summary timeout qualifies: the summary watchdog fired (the caller is still
 * live, so its composed signal aborted on the deadline), or the provider answered 408/504.
 * Failover's broader "timeout" class also covers fast 5xx, 410, and DNS failures, which keep
 * their owners' outcomes.
 */
export function isSummaryTimeoutFailure(params: {
  error: unknown;
  summarySignal?: AbortSignal;
  safeguardCancellation?: CompactionSafeguardCancellation | null;
  abortSignal?: AbortSignal;
}): boolean {
  // Terminal failures (model-fallback stop) rethrow before any timeout verdict.
  const failure = resolveCompactionFailure(params).error;
  if (params.summarySignal?.aborted) {
    return true;
  }
  const providerFailure = findSummaryProviderError(failure);
  const status = providerFailure
    ? extractErrorHttpStatus(providerFailure.response.errorMessage?.trim() ?? "")?.code
    : undefined;
  return status === 408 || status === 504;
}

/** `status` is the provider HTTP status kept on the failure; the safeguard's text only wraps it. */
export function classifyCompactionReason(reason?: string, status?: number): string {
  const text = normalizeLowercaseStringOrEmpty(reason);
  if (!text) {
    return "unknown";
  }
  if (
    text.startsWith("no api key found") ||
    (text.startsWith("authentication failed for ") && text.includes("credentials may have expired"))
  ) {
    return "auth_failed";
  }
  const providerStatus =
    status ?? extractFailoverHttpStatus(reason, { includeLabeledStatus: true });
  let providerClass: string | undefined;
  if (providerStatus !== undefined && COMPACTION_PROVIDER_4XX.has(providerStatus)) {
    providerClass = "provider_error_4xx";
  } else if (providerStatus !== undefined && COMPACTION_PROVIDER_5XX.has(providerStatus)) {
    providerClass = "provider_error_5xx";
  }
  for (const [classification, fragments, match] of COMPACTION_TEXT_REASONS) {
    const includes = (fragment: string) => text.includes(fragment);
    if (match === "all" ? fragments.every(includes) : fragments.some(includes)) {
      // A summarizer provider failure reaches here wrapped in safeguard text.
      return classification === "guard_blocked"
        ? (providerClass ?? classification)
        : classification;
    }
  }
  return providerClass ?? "unknown";
}

export function isBenignCompactionSkipReason(reason?: string): boolean {
  const classification = classifyCompactionReason(reason);
  return classification === "below_threshold" || classification === "already_compacted";
}

export function isBenignCompactionSkipResult(result: {
  ok: boolean;
  compacted: boolean;
  reason?: string;
}): boolean {
  if (result.compacted) {
    return false;
  }
  return (
    isBenignCompactionSkipReason(result.reason) ||
    (result.ok && classifyCompactionReason(result.reason) === "no_compactable_entries")
  );
}
