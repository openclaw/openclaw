import type { FailoverError } from "../../agents/failover/error.js";
import { resolveRetryAfterMs } from "../../agents/failover/retry-evidence.js";
import { keepsLearning } from "../../agents/knowledge-scribe-scope.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../../agents/model-fallback.types.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { CronRunErrorClassification } from "../types.js";

type Refusal = {
  reason?: string | null;
  code?: string;
  rawError?: string;
  rateLimitResetAt?: number;
};

function throughputDeadline(refusal: Refusal, now: number, fromFallback: boolean) {
  const { rawError, code, reason, rateLimitResetAt } = refusal;
  if (
    reason !== "rate_limit" ||
    (code &&
      !(fromFallback && code === "embedded_error_payload") &&
      !/^(?:429|rate_limit_exceeded)$/i.test(code)) ||
    !rawError ||
    /quota|subscription|billing|credits?|spend|usage.limit|daily|weekly|monthly|per day|insufficient|payment/i.test(
      rawError,
    )
  ) {
    return undefined;
  }
  const match =
    /\brate limit reached\b[^\r\n]*?\bon (?:tokens per min(?:ute)? \(TPM\)|requests per min(?:ute)? \(RPM\)):\s*Limit (\d+), Used \d+, Requested (\d+)\./i.exec(
      rawError,
    );
  if (!match || Number(match[2]) > Number(match[1]) || Number(match[2]) <= 0) {
    return undefined;
  }
  const delay = resolveRetryAfterMs(rawError, now);
  if (delay === undefined && /try again|retry/i.test(rawError)) {
    return undefined;
  }
  const deadline = Math.max(now + (delay ?? 0), rateLimitResetAt ?? 0);
  return Number.isSafeInteger(deadline) && deadline >= now ? deadline : undefined;
}

export function classifyLearningThroughput(
  job: Parameters<typeof keepsLearning>[0],
  classification: CronRunErrorClassification | undefined,
  source:
    | { payloads: ReplyPayload[] | undefined; error?: Refusal & { message?: string } }
    | { failover: FailoverError | undefined },
): CronRunErrorClassification | undefined {
  if (
    classification?.kind !== "reason" ||
    classification.reason !== "rate_limit" ||
    !keepsLearning(job)
  ) {
    return classification;
  }
  let refusals: Refusal[];
  if ("failover" in source) {
    const failure = source.failover;
    if (!failure || failure.requestSizeCeiling || failure.authProfileFailure?.allInCooldown) {
      return classification;
    }
    refusals = failure.attempts?.length
      ? failure.attempts
          .filter(
            (attempt) =>
              !(
                attempt.code === MODEL_FALLBACK_SKIPPED_CODE &&
                attempt.reason === "rate_limit" &&
                !attempt.rateLimitResetAt &&
                !attempt.errorIsProviderDiagnostic &&
                failure.attempts?.some(
                  (actual) =>
                    actual.provider === attempt.provider &&
                    actual.model === attempt.model &&
                    actual.errorIsProviderDiagnostic,
                )
              ),
          )
          .map((attempt) => ({
            code: attempt.code,
            reason: attempt.reason,
            rateLimitResetAt: attempt.rateLimitResetAt,
            rawError: attempt.errorIsProviderDiagnostic ? attempt.error : undefined,
          }))
      : [
          {
            code: failure.code,
            reason: failure.reason,
            rateLimitResetAt: failure.rateLimitResetAt,
            rawError: failure.rawError ?? failure.message,
          },
        ];
  } else {
    refusals = (source.payloads ?? []).flatMap((payload) => {
      const failure = payload.isError && getReplyPayloadMetadata(payload)?.providerFailure;
      return failure ? [failure] : [];
    });
    if (!refusals.length && source.error) {
      refusals.push({ ...source.error, rawError: source.error.message });
    }
  }
  const now = Date.now();
  const deadlines = refusals.map((refusal) =>
    throughputDeadline(refusal, now, "failover" in source),
  );
  return deadlines.length &&
    deadlines.every((deadline): deadline is number => deadline !== undefined)
    ? { ...classification, learningRetryAtMs: Math.max(...deadlines) }
    : classification;
}
