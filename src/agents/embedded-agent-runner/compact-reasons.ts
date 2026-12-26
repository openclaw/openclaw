import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isSummaryProviderError } from "../../../packages/agent-core/src/harness/types.js";
import { isSqliteTranscriptMutationConflict } from "../../config/sessions/session-mutation-conflict-error.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../embedded-agent-helpers/assistant-message-failures.js";
import { describeFailoverError, hasModelFallbackStop } from "../failover-error.js";
import { FailoverError } from "../failover/error.js";
import { extractFailoverHttpStatus } from "../failover/retry-evidence.js";
import type { EmbeddedAgentCompactResult } from "./types.js";

const COMPACTION_PROVIDER_4XX = new Set([400, 401, 403, 429]);
const COMPACTION_PROVIDER_5XX = new Set([500, 502, 503, 504]);
const COMPACTION_TEXT_REASONS: ReadonlyArray<
  readonly [reason: CompactionReasonCode, fragments: readonly string[], match?: "all"]
> = [
  [
    "unshrinkable_request",
    ["estimated foreground request budget still exceeds", "no complete recent message fits beside"],
  ],
  ["no_compactable_entries", ["nothing to compact", "no real conversation messages"]],
  // Surfaced when DEFAULT_PROVIDER/DEFAULT_MODEL fallback hits an unsupported
  // model, e.g. volitional compaction without provider/model passed.
  ["unknown_model", ["unknown model"]],
  ["below_threshold", ["below threshold", "already under target"]],
  ["already_compacted", ["already compacted", "already_compacted"]],
  ["deferred_background", ["deferred to background"]],
  ["live_context_still_exceeds_target", ["still exceeds target"]],
  ["transcript_persistence_failed", ["session transcript", "not persisted"], "all"],
  ["summary_failed", ["summary"]],
  ["timeout", ["timed out", "timeout"]],
];

/**
 * Closed union of compaction-attempt outcomes returned by
 * {@link classifyCompactionReason}. Replaces the prior bare `string` return,
 * which forced consumers to substring-match on free-form messages.
 *
 * Add new variants here when the classifier learns a new shape.
 */
export type CompactionReasonCode =
  | "unknown"
  | "unshrinkable_request"
  | "no_compactable_entries"
  | "unknown_model"
  | "below_threshold"
  | "already_compacted"
  | "deferred_background"
  | "live_context_still_exceeds_target"
  | "transcript_persistence_failed"
  | "transcript_mutation_conflict"
  | "guard_blocked"
  | "summary_failed"
  | "timeout"
  | "auth_failed"
  | "provider_error_4xx"
  | "provider_error_5xx";

/**
 * Reason codes that mean "compaction did not run, but for a legitimate
 * non-error cause" — caller should treat the request as gracefully skipped
 * rather than as a failure.
 *
 * The request-compaction tool reports these as a graceful skip.
 */
const SKIP_CODES: ReadonlySet<CompactionReasonCode> = new Set([
  "no_compactable_entries",
  "below_threshold",
  "already_compacted",
  "deferred_background",
]);

export function isCompactionSkipCode(code: CompactionReasonCode): boolean {
  return SKIP_CODES.has(code);
}

export function buildCompactionFailureResult(
  reason: string,
  failure?: EmbeddedAgentCompactResult["failure"],
): EmbeddedAgentCompactResult {
  return { ok: false, compacted: false, reason, ...(failure ? { failure } : {}) };
}

export function resolveCompactionFailure(params: { error: unknown; abortSignal?: AbortSignal }): {
  reason: string;
  error: unknown;
} {
  if (hasModelFallbackStop(params.error)) {
    throw params.error;
  }
  return {
    reason: isSqliteTranscriptMutationConflict(params.error)
      ? "New messages arrived while compacting, or earlier messages changed. Please try /compact again."
      : formatErrorMessage(params.error),
    error: params.error,
  };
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

export function resolveCompactionFailoverError(
  error: unknown,
  model: { provider: string; id: string },
): FailoverError | undefined {
  if (hasModelFallbackStop(error)) {
    return undefined;
  }
  const { reason, message, rawError, status, code } = describeCompactionFailure(error);
  return reason
    ? new FailoverError(message, {
        reason,
        provider: model.provider,
        model: model.id,
        rawError,
        status,
        code,
        cause: error,
      })
    : undefined;
}

export function classifyCompactionReason(
  reason?: string,
  status?: number,
  error?: unknown,
): CompactionReasonCode {
  if (isSqliteTranscriptMutationConflict(error)) {
    return "transcript_mutation_conflict";
  }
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
  let providerClass: CompactionReasonCode | undefined;
  if (providerStatus !== undefined && COMPACTION_PROVIDER_4XX.has(providerStatus)) {
    providerClass = "provider_error_4xx";
  } else if (providerStatus !== undefined && COMPACTION_PROVIDER_5XX.has(providerStatus)) {
    providerClass = "provider_error_5xx";
  }
  for (const [classification, fragments, match] of COMPACTION_TEXT_REASONS) {
    const includes = (fragment: string) => text.includes(fragment);
    if (match === "all" ? fragments.every(includes) : fragments.some(includes)) {
      return classification;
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
