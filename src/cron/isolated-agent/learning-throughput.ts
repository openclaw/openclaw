import type { FailoverError } from "../../agents/failover/error.js";
import { isBillingErrorMessage } from "../../agents/failover/message-patterns.js";
import {
  classifyRateLimitWindow,
  resolveRetryAfterMs,
} from "../../agents/failover/retry-evidence.js";
import { keepsLearning, learningProgress } from "../../agents/knowledge-scribe-scope.js";
import type { FallbackAttempt } from "../../agents/model-fallback.types.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { CronRunErrorClassification } from "../types.js";

type Refusal = {
  reason?: string | null;
  code?: string;
  errorType?: string;
  rawError?: string;
  rateLimitResetAt?: number;
};

function throughputDeadline(refusal: Refusal, now: number) {
  const { rawError, code, errorType, reason, rateLimitResetAt } = refusal;
  if (
    reason !== "rate_limit" ||
    !rawError ||
    isBillingErrorMessage(rawError) ||
    classifyRateLimitWindow({ message: rawError, errorType: errorType ?? code }, now, {
      preferLongWindow: true,
    }).kind !== "short"
  ) {
    return undefined;
  }
  for (const match of rawError.matchAll(
    /\bLimit\s+(\d+),\s*(?:Used\s+\d+,\s*)?Requested\s+(\d+)/gi,
  )) {
    if (Number(match[2]) > Number(match[1])) {
      return undefined;
    }
  }
  const deadline = Math.max(now + (resolveRetryAfterMs(rawError, now) ?? 0), rateLimitResetAt ?? 0);
  return Number.isSafeInteger(deadline) && deadline >= now ? deadline : undefined;
}

export function learningStepRetryLimit({
  message: rawError,
  code,
  errorType,
  retryAfterMs = 0,
}: {
  message?: string;
  code?: string;
  errorType?: string;
  retryAfterMs?: number;
}) {
  const progress = learningProgress.getStore();
  if (!progress || progress.unverifiedEffect) {
    return 0;
  }
  const now = Date.now();
  const deadline = throughputDeadline({ reason: "rate_limit", rawError, code, errorType }, now);
  return deadline !== undefined && Math.max(deadline - now, retryAfterMs) <= 2_000 ? 2 : 0;
}

export function classifyLearningThroughput(
  job: Parameters<typeof keepsLearning>[0],
  classification: CronRunErrorClassification | undefined,
  source:
    | {
        payloads: ReplyPayload[] | undefined;
        error?: Refusal & { message?: string };
        attempts?: readonly FallbackAttempt[];
      }
    | { failover: FailoverError | undefined },
): CronRunErrorClassification | undefined {
  if (
    classification?.kind !== "reason" ||
    classification.reason !== "rate_limit" ||
    !keepsLearning(job)
  ) {
    return classification;
  }
  const attempts = ("failover" in source ? source.failover?.attempts : source.attempts)?.filter(
    (attempt) => !attempt.orderingOnly,
  );
  const refusals: Refusal[] =
    "failover" in source
      ? []
      : (source.payloads ?? []).flatMap((payload) => {
          const failure = payload.isError && getReplyPayloadMetadata(payload)?.providerFailure;
          return failure ? [failure] : [];
        });
  if ("error" in source && !refusals.length && source.error) {
    refusals.push({ ...source.error, rawError: source.error.message });
  }
  const now = Date.now();
  const deadlines = [];
  for (const attempt of attempts ?? []) {
    deadlines.push(
      throughputDeadline(
        { ...attempt, rawError: attempt.errorIsProviderDiagnostic ? attempt.error : undefined },
        now,
      ),
    );
  }
  if ("failover" in source) {
    const failure = source.failover;
    if (!failure || failure.requestSizeCeiling || failure.authProfileFailure?.allInCooldown) {
      return classification;
    }
    if (!attempts?.length) {
      deadlines.push(
        throughputDeadline(
          {
            code: failure.code,
            errorType: failure.errorType,
            reason: failure.reason,
            rateLimitResetAt: failure.rateLimitResetAt,
            rawError: failure.rawError ?? failure.message,
          },
          now,
        ),
      );
    }
  } else {
    if (!refusals.length) {
      return classification;
    }
    deadlines.push(...refusals.map((refusal) => throughputDeadline(refusal, now)));
  }
  return deadlines.length &&
    deadlines.every((deadline): deadline is number => deadline !== undefined)
    ? { ...classification, learningRetryAtMs: Math.max(...deadlines) }
    : classification;
}
