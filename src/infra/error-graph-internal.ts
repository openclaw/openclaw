import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";

export { collectNestedErrorCandidates };
export { extractErrorCodeOrErrno } from "@openclaw/normalization-core/error-coercion";

export async function settleWithCleanup<T>(
  operation: Promise<T>,
  cleanup: () => void | Promise<void>,
  message: string,
): Promise<T> {
  const [outcome] = await Promise.allSettled([operation]);
  try {
    await cleanup();
  } catch (error) {
    if (outcome.status === "rejected") {
      throw new AggregateError([outcome.reason, error], message, { cause: error });
    }
    throw error;
  }
  if (outcome.status === "rejected") {
    throw outcome.reason;
  }
  return outcome.value;
}

export function throwIfSettledRejected(
  results: readonly PromiseSettledResult<unknown>[],
  message: string,
): void {
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  throwCollectedErrors(failures, message);
}

export function throwSettledAggregate(
  results: readonly PromiseSettledResult<unknown>[],
  message: string,
): void {
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length) {
    throw new AggregateError(failures, message);
  }
}

export function throwCollectedErrors(errors: readonly unknown[], message: string): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, message);
  }
}

export function materializeErrorStack(failure: unknown): void {
  try {
    for (const error of collectNestedErrorCandidates(failure)) {
      try {
        if (!(error instanceof Error)) {
          continue;
        }
        try {
          error.stack = String(error.stack);
        } catch {
          error.stack = "Stack trace unavailable: custom formatter failed";
        }
      } catch {}
    }
  } catch {}
}

export function collectSynchronousErrors<T>(
  items: Iterable<T>,
  run: (item: T) => unknown,
): unknown[] {
  const errors: unknown[] = [];
  for (const item of items) {
    try {
      run(item);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}
