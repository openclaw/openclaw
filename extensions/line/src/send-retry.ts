import { HTTPFetchError } from "@line/bot-sdk";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import {
  classifyTransientNetworkErrorCode,
  createChannelApiRetryRunner,
} from "openclaw/plugin-sdk/retry-runtime";
import { readLineAccountMessageQuota } from "./probe.js";

export function findLineHttpError(error: unknown): HTTPFetchError | undefined {
  return collectErrorGraphCandidates(error, (candidate) => [candidate.cause, candidate.error]).find(
    (candidate): candidate is HTTPFetchError => candidate instanceof HTTPFetchError,
  );
}

export function canFallbackAfterLineReplyFailure(error: unknown): boolean {
  if (isChannelPartialDeliveryError(error)) {
    return false;
  }
  const httpError = findLineHttpError(error);
  if (httpError) {
    return httpError.status >= 400 && httpError.status < 500 && httpError.status !== 408;
  }

  const candidates = collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
  ]);
  if (
    candidates.some(
      (candidate) =>
        readErrorName(candidate) === "AbortError" ||
        classifyTransientNetworkErrorCode(extractErrorCode(candidate)) === "ambiguous",
    )
  ) {
    return false;
  }
  if (
    candidates.some(
      (candidate) =>
        classifyTransientNetworkErrorCode(extractErrorCode(candidate)) === "pre-connect",
    )
  ) {
    return true;
  }

  return !candidates.some(
    (candidate) => candidate instanceof TypeError && candidate.message === "fetch failed",
  );
}

function resolveAttemptNonDispatchRetryable(error: unknown): boolean | undefined {
  const status = findLineHttpError(error)?.status;
  if (status === 429) {
    return true;
  }
  if (status === 409) {
    return undefined;
  }
  return status !== undefined && status >= 400 && status < 500 && status !== 408
    ? false
    : undefined;
}

const pushErrorsWithAmbiguousAttempt = new WeakSet<object>();

export function resolveLineNonDispatchRetryable(error: unknown): boolean | undefined {
  const hasAmbiguousAttempt = collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
  ]).some(
    (candidate) =>
      typeof candidate === "object" &&
      candidate !== null &&
      pushErrorsWithAmbiguousAttempt.has(candidate),
  );
  if (hasAmbiguousAttempt) {
    return undefined;
  }
  return resolveAttemptNonDispatchRetryable(error);
}

function isRetryableLinePushError(error: unknown): boolean {
  const httpError = findLineHttpError(error);
  if (httpError) {
    return httpError.status >= 500;
  }
  return collectErrorGraphCandidates(error, (candidate) => [candidate.cause, candidate.error]).some(
    (candidate) => classifyTransientNetworkErrorCode(extractErrorCode(candidate)) !== undefined,
  );
}

const runLinePushAttempts = createChannelApiRetryRunner({
  shouldRetry: isRetryableLinePushError,
  strictShouldRetry: true,
  verbose: true,
});

export const runLinePushWithRetries: typeof runLinePushAttempts = (fn, label) => {
  let sawAmbiguousAttempt = false;
  return runLinePushAttempts(async () => {
    try {
      return await fn();
    } catch (error) {
      sawAmbiguousAttempt ||= resolveAttemptNonDispatchRetryable(error) === undefined;
      throw error;
    }
  }, label).catch((error: unknown) => {
    if (sawAmbiguousAttempt && typeof error === "object" && error !== null) {
      pushErrorsWithAmbiguousAttempt.add(error);
    }
    throw error;
  });
};

export async function explainLineRefusal(params: {
  error: unknown;
  cfg: OpenClawConfig;
  accountId?: string | null;
}): Promise<{ retryable: boolean | undefined; reason: string }> {
  const retryable = resolveLineNonDispatchRetryable(params.error);
  const quota =
    retryable === true && findLineHttpError(params.error)?.status === 429
      ? await readLineAccountMessageQuota(params)
      : undefined;
  const exhausted = quota?.kind === "limited" && quota.used >= quota.limit;
  return {
    retryable: exhausted ? false : retryable,
    reason: exhausted
      ? `LINE refused the push: ${quota.used}/${quota.limit} monthly messages used. Check the account allowance or plan before retrying.`
      : params.error instanceof Error
        ? params.error.message
        : "LINE rejected the message",
  };
}
