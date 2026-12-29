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
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readLineAccountMessageQuota } from "./probe.js";

function findLineHttpError(error: unknown): HTTPFetchError | undefined {
  return collectErrorGraphCandidates(error, (candidate) => [candidate.cause, candidate.error]).find(
    (candidate): candidate is HTTPFetchError => candidate instanceof HTTPFetchError,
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

function resolveLineNonDispatchRetryable(error: unknown): boolean | undefined {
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

export function lineReplyFailureAction(error: unknown): "push" | "tail-only" | "stop" {
  const candidates = collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
  ]);
  if (
    candidates.some(
      (candidate) =>
        isChannelPartialDeliveryError(candidate) || readErrorName(candidate) === "AbortError",
    )
  ) {
    return "stop";
  }
  const network = new Set(
    candidates.map((candidate) => classifyTransientNetworkErrorCode(extractErrorCode(candidate))),
  );
  if (network.has("ambiguous")) {
    return "tail-only";
  }
  if (findLineHttpError(error)) {
    return resolveLineNonDispatchRetryable(error) !== undefined ? "push" : "tail-only";
  }
  return network.has("pre-connect") ? "push" : "tail-only";
}

export function isDefinitiveLineBadRequest(error: unknown): boolean {
  return (
    !isChannelPartialDeliveryError(error) &&
    findLineHttpError(error)?.status === 400 &&
    resolveLineNonDispatchRetryable(error) === false
  );
}

export function isLineQuoteOnlyRefusal(error: unknown): boolean {
  const body = findLineHttpError(error)?.body;
  if (typeof body !== "string") {
    return false;
  }
  try {
    const response: unknown = JSON.parse(body);
    return (
      isRecord(response) &&
      response.message === "Quote token is invalid" &&
      (response.details === undefined ||
        (Array.isArray(response.details) && response.details.length === 0))
    );
  } catch {
    return false;
  }
}

function isRetryableLinePushError(error: unknown): boolean {
  if (isChannelPartialDeliveryError(error)) {
    return false;
  }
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
      sawAmbiguousAttempt ||= lineReplyFailureAction(error) !== "push";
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
