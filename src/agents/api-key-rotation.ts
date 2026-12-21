import { toErrorObject as toLintErrorObject } from "@openclaw/normalization-core/error-coercion";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { sleepWithAbort } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  resolveTransientProviderAttempts,
  resolveTransientProviderDelayMs,
  resolveTransientProviderRetryOptions,
  shouldRetrySameKeyProviderOperation,
  type TransientProviderRetryConfig,
} from "../provider-runtime/operation-retry.js";
import { collectProviderApiKeys, isApiKeyRateLimitError } from "./live-auth-keys.js";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";

type ApiKeyRetryParams = {
  apiKey: string;
  error: unknown;
  attempt: number;
  apiKeyIndex: number;
};

type ExecuteWithApiKeyRotationOptions<T> = {
  provider: string;
  apiKeys: string[];
  execute: (apiKey: string) => Promise<T>;
  shouldRetry?: (params: ApiKeyRetryParams & { message: string }) => boolean;
  onRetry?: (params: ApiKeyRetryParams & { message: string }) => void;
  transientRetry?: TransientProviderRetryConfig;
};

export function collectProviderApiKeysForExecution(params: {
  provider: string;
  primaryApiKey?: string;
}): string[] {
  const { primaryApiKey, provider } = params;
  return normalizeUniqueStringEntries([
    primaryApiKey?.trim() ?? "",
    ...collectProviderApiKeys(provider),
  ]);
}

export async function executeWithApiKeyRotation<T>(
  params: ExecuteWithApiKeyRotationOptions<T>,
): Promise<T> {
  const keys = normalizeUniqueStringEntries(params.apiKeys);
  if (keys.length === 0) {
    throw new Error(`No API keys configured for provider "${params.provider}".`);
  }

  let lastError: unknown;
  const transientRetry = resolveTransientProviderRetryOptions(params.transientRetry);
  keyLoop: for (const [apiKeyIndex, apiKey] of keys.entries()) {
    const maxOperationAttempts = resolveTransientProviderAttempts(transientRetry);
    for (let attempt = 1; attempt <= maxOperationAttempts; attempt += 1) {
      transientRetry?.signal?.throwIfAborted();
      try {
        return await params.execute(apiKey);
      } catch (error) {
        transientRetry?.signal?.throwIfAborted();
        if (isRecordedModelFallbackStop(error)) {
          throw error;
        }
        lastError = error;
        const message = formatErrorMessage(error);
        const retry = { apiKey, error, attempt, apiKeyIndex, message };
        const rotateKey = params.shouldRetry?.(retry) ?? isApiKeyRateLimitError(message);

        if (rotateKey) {
          if (apiKeyIndex + 1 >= keys.length) {
            break;
          }
          params.onRetry?.(retry);
          break;
        }

        if (
          !transientRetry ||
          !shouldRetrySameKeyProviderOperation({
            options: transientRetry,
            error,
            message,
            provider: params.provider,
            apiKeyIndex,
            attemptNumber: attempt,
            maxAttempts: maxOperationAttempts,
          })
        ) {
          break keyLoop;
        }

        const delayMs = resolveTransientProviderDelayMs(transientRetry, attempt);
        const sleep = transientRetry.sleep ?? sleepWithAbort;
        await sleep(delayMs, transientRetry.signal);
      }
    }
  }

  if (lastError === undefined) {
    throw new Error(`Failed to run API request for ${params.provider}.`);
  }
  throw toLintErrorObject(lastError, "Non-Error thrown");
}
