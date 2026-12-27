import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isSummaryProviderError } from "../../../packages/agent-core/src/harness/types.js";
import { isSqliteTranscriptMutationConflict } from "../../config/sessions/session-mutation-conflict-error.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { extractErrorHttpStatus } from "../../shared/assistant-error-format.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../embedded-agent-helpers/assistant-message-failures.js";
import {
  describeFailoverError,
  hasModelFallbackStop,
  isFailoverError,
  resolveFailoverReasonFromError,
  resolveFailoverStatus,
} from "../failover-error.js";
import { failoverReasonFromClassification } from "../failover/classification-rules.js";
import { classifyFailoverSignal, extractFailoverSignalDetails } from "../failover/classify.js";
import { FailoverError } from "../failover/error.js";
import { extractFailoverHttpStatus, resolveRetryAfterMs } from "../failover/retry-evidence.js";
import { FAILOVER_REASONS, type FailoverReason, type FailoverSignal } from "../failover/signal.js";
import { CheckpointSummaryError } from "../sessions/compaction/checkpoint.js";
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
  ["below_threshold", ["below threshold", "already under target"]],
  ["already_compacted", ["already compacted", "already_compacted"]],
  ["deferred_background", ["deferred to background"]],
  ["live_context_still_exceeds_target", ["still exceeds target"]],
  ["transcript_persistence_failed", ["session transcript", "not persisted"], "all"],
  ["summary_failed", ["summary"]],
  ["timeout", ["timed out", "timeout"]],
];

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

function findCause<T extends Error>(
  error: unknown,
  match: (candidate: Error) => candidate is T,
): T | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (match(current)) {
      return current;
    }
    current = current.cause;
  }
  return undefined;
}

function describeCheckpointFailure(
  checkpoint: CheckpointSummaryError,
  provider?: string,
): ReturnType<typeof describeFailoverError> | undefined {
  let matched: { signal: FailoverSignal; reason?: FailoverReason } | undefined;
  for (let i = checkpoint.requestFailures.length - 1; i >= 0; i -= 1) {
    const req = checkpoint.requestFailures[i];
    if (!req || req.aborted) {
      continue;
    }
    const message = req.message.trim() || undefined;
    const signal: FailoverSignal = {
      status:
        (req.status !== undefined && req.status >= 400 ? req.status : undefined) ??
        (message ? extractErrorHttpStatus(message)?.code : undefined),
      code: req.errorCode ?? req.rejection?.code,
      errorType: req.errorType ?? req.rejection?.type,
      message,
      provider,
      details: extractFailoverSignalDetails(req.errorBody, req.rejection),
    };
    const reason = failoverReasonFromClassification(classifyFailoverSignal(signal));
    if (reason) {
      matched = { signal, reason };
      break;
    }
    matched ??= { signal };
  }
  return (
    matched && {
      message: matched.signal.message ?? checkpoint.message,
      rawError: matched.signal.message ?? (matched.reason ? undefined : ""),
      reason: matched.reason,
      status: matched.signal.status,
      code: matched.signal.code,
      provider,
    }
  );
}

function normalizeCompactionStatus(
  status: number | undefined,
  code: string | undefined,
): number | undefined {
  return code === "selected_auth_profile_unavailable" ? undefined : status;
}

export function describeCompactionFailure(
  error: unknown,
  provider?: string,
): ReturnType<typeof describeFailoverError> {
  if (isFailoverError(error)) {
    return describeFailoverError(error);
  }
  const providerFailure = findCause(error, isSummaryProviderError);
  const reason = classifyAssistantFailoverReason(providerFailure?.response, { provider });
  if (providerFailure && reason) {
    const signal = buildAssistantFailoverSignal(providerFailure.response, { provider });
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
  const checkpoint = findCause(
    error,
    (err): err is CheckpointSummaryError => err instanceof CheckpointSummaryError,
  );
  if (checkpoint) {
    const described = describeCheckpointFailure(checkpoint, provider);
    if (described) {
      return described;
    }
  }
  const described = describeFailoverError(error);
  if (!provider || described.provider) {
    return described;
  }
  return {
    ...described,
    reason: resolveFailoverReasonFromError(error, provider) ?? described.reason,
    provider,
  };
}

export function resolveCompactionFailoverError(
  error: unknown,
  model: { provider: string; id: string },
): FailoverError | undefined {
  if (hasModelFallbackStop(error)) {
    return undefined;
  }
  const { reason, message, rawError, status, code } = describeCompactionFailure(
    error,
    model.provider,
  );
  return reason
    ? new FailoverError(message, {
        reason,
        provider: model.provider,
        model: model.id,
        rawError,
        status: normalizeCompactionStatus(status, code),
        code,
        cause: error,
      })
    : undefined;
}

export function resolveCompactionResultFailoverError(
  failure: EmbeddedAgentCompactResult["failure"],
  message: string,
  model: { provider: string; id: string },
): FailoverError | undefined {
  const reason = FAILOVER_REASONS.find(
    (candidate) =>
      candidate === failure?.reason && candidate !== "unknown" && candidate !== "unclassified",
  );
  if (!reason) {
    return undefined;
  }
  const rawError = failure?.rawError ?? message;
  const retryAfterMs = reason === "rate_limit" ? resolveRetryAfterMs(rawError) : undefined;
  return new FailoverError(message, {
    reason,
    provider: model.provider,
    model: model.id,
    rawError,
    status:
      normalizeCompactionStatus(failure?.status, failure?.code) ??
      resolveFailoverStatus(reason, failure?.code),
    code: failure?.code,
    ...(retryAfterMs === undefined ? {} : { rateLimitResetAt: Date.now() + retryAfterMs }),
  });
}

export function classifyCompactionReason(
  reason?: string,
  status?: number,
  error?: unknown,
): string {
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
  let providerClass: string | undefined;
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
