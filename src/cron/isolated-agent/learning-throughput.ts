import { RETRY_AFTER_TEXT_RE } from "@openclaw/ai/internal/retry-after";
import type { FailoverError } from "../../agents/failover/error.js";
import { resolveRetryAfterMs } from "../../agents/failover/retry-evidence.js";
import { keepsLearning, learningProgress } from "../../agents/knowledge-scribe-scope.js";
import {
  type FallbackAttempt,
  MODEL_FALLBACK_SKIPPED_CODE,
} from "../../agents/model-fallback.types.js";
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
  const header = /; Retry-After: (\d+(?:\.\d+)?) seconds$/.exec(rawError);
  const diagnostic = header ? rawError.slice(0, header.index) : rawError;
  const delay = resolveRetryAfterMs(diagnostic, now);
  if (/try again|retry/i.test(diagnostic)) {
    const wait = RETRY_AFTER_TEXT_RE.exec(diagnostic)?.[1];
    if (
      delay === undefined ||
      !wait ||
      !/^\d+(?:\.\d+)?\s*[a-z]*(?:\.(?:\s|$)|\s*$)/i.test(wait) ||
      diagnostic.match(/try again|retry/gi)?.length !== 1
    ) {
      return undefined;
    }
  }
  const headerDelay = header ? Math.ceil(Number(header[1]) * 1000) : 0;
  const deadline = Math.max(now + Math.max(delay ?? 0, headerDelay), rateLimitResetAt ?? 0);
  return Number.isSafeInteger(deadline) && deadline >= now ? deadline : undefined;
}

export function learningStepRetryLimit({
  message: rawError,
  code,
  retryAfterMs = 0,
}: {
  message?: string;
  code?: string;
  retryAfterMs?: number;
}) {
  const progress = learningProgress.getStore();
  if (!progress || progress.unverifiedEffect) {
    return 0;
  }
  const now = Date.now();
  const deadline = throughputDeadline({ reason: "rate_limit", rawError, code }, now, false);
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
  if (classification?.kind !== "reason" || !keepsLearning(job)) {
    return classification;
  }
  const attempts = "failover" in source ? source.failover?.attempts : source.attempts;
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
  const hasRefusal = (reason: string) =>
    attempts?.some(
      (attempt) => attempt.code !== MODEL_FALLBACK_SKIPPED_CODE && attempt.reason === reason,
    ) || refusals.some((refusal) => refusal.reason === reason);
  if (classification.reason === "billing") {
    return classification;
  }
  if (hasRefusal("billing")) {
    return { ...classification, learningPause: "billing" };
  }
  if (classification.reason !== "rate_limit") {
    return hasRefusal("rate_limit")
      ? { ...classification, learningPause: "rate_limit" }
      : classification;
  }
  const now = Date.now();
  const deadlines = [];
  for (const attempt of attempts ?? []) {
    if (
      attempt.code === MODEL_FALLBACK_SKIPPED_CODE &&
      attempt.reason === "rate_limit" &&
      !attempt.rateLimitResetAt &&
      !attempt.errorIsProviderDiagnostic &&
      attempts?.some(
        (actual) =>
          actual.provider === attempt.provider &&
          actual.model === attempt.model &&
          actual.errorIsProviderDiagnostic,
      )
    ) {
      continue;
    }
    deadlines.push(
      throughputDeadline(
        { ...attempt, rawError: attempt.errorIsProviderDiagnostic ? attempt.error : undefined },
        now,
        true,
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
            reason: failure.reason,
            rateLimitResetAt: failure.rateLimitResetAt,
            rawError: failure.rawError ?? failure.message,
          },
          now,
          true,
        ),
      );
    }
  } else {
    if (!refusals.length) {
      return classification;
    }
    deadlines.push(...refusals.map((refusal) => throughputDeadline(refusal, now, false)));
  }
  return deadlines.length &&
    deadlines.every((deadline): deadline is number => deadline !== undefined)
    ? { ...classification, learningRetryAtMs: Math.max(...deadlines) }
    : classification;
}
