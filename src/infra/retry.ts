import {
  createRetryRunner,
  resolveRetryConfig,
  toRetryError,
  type RetryConfig,
  type RetryInfo,
  type RetryOptions,
} from "../../packages/retry/src/index.js";
import { getRetryAttemptErrors, recordRetryAttemptErrors } from "./retry-attempt-errors.js";
import { generateSecureFraction } from "./secure-random.js";
import { isStateDatabaseAdmissionClosedError } from "./sqlite-error-diagnostics.js";

export { resolveRetryConfig, type RetryConfig, type RetryInfo, type RetryOptions };

function createRetryFailure(rawAttemptErrors: readonly unknown[]): Error {
  const attemptErrors = rawAttemptErrors.flatMap((err) => getRetryAttemptErrors(err) ?? [err]);
  const failure = toRetryError(
    attemptErrors.at(-1) ?? new Error("Retry failed"),
    "Non-Error thrown",
  );
  if (attemptErrors.length > 1) {
    recordRetryAttemptErrors(failure, attemptErrors);
  }
  return failure;
}

export const retryAsync = createRetryRunner({
  shouldRetry: (error) => !isStateDatabaseAdmissionClosedError(error),
  random: generateSecureFraction,
  createFailure: createRetryFailure,
});
