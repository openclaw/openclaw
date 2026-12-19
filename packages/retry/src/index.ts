import { createAbortError, MAX_TIMER_TIMEOUT_MS } from "./core.js";

export function racePromiseWithAbortSignal<T>(
  operation: Promise<T> | (() => Promise<T>),
  signal?: AbortSignal,
  createError: (abortedSignal: AbortSignal) => unknown = (abortedSignal) =>
    createAbortError("Operation aborted", { cause: abortedSignal.reason }),
): Promise<T> {
  const run = () => {
    try {
      return typeof operation === "function" ? operation() : operation;
    } catch (error) {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the operation's rejection identity, including non-Error values.
      return Promise.reject(error);
    }
  };
  if (!signal) {
    return run();
  }
  const abortError = () => createError(signal);
  if (signal.aborted) {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Callers own abort reasons, including non-Error values.
    const aborted = Promise.reject(abortError());
    return typeof operation === "function" ? aborted : Promise.race([aborted, operation]);
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Callers own abort reasons, including non-Error values.
    onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([run(), aborted]).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

export async function raceWithTimeout<T, F>(
  operation: Promise<T> | (() => Promise<T>),
  timeoutMs: number,
  onTimeout: () => F,
  options: { ref?: boolean; signal?: AbortSignal; onAbort?: (signal: AbortSignal) => F } = {},
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const deadline = new Promise<F>((resolve, reject) => {
      const settle = (result: () => F) => {
        try {
          resolve(result());
        } catch (error) {
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the boundary callback's rejection identity.
          reject(error);
        }
      };
      timer = setTimeout(() => settle(onTimeout), timeoutMs);
      if (options.ref === false) {
        timer.unref?.();
      }
      const signal = options.signal;
      if (signal) {
        onAbort = () =>
          settle(() => {
            if (options.onAbort) {
              return options.onAbort(signal);
            }
            throw createAbortError("Operation aborted", { cause: signal.reason });
          });
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
        }
      }
    });
    let source: Promise<T>;
    try {
      source = typeof operation === "function" ? operation() : operation;
    } catch (error) {
      void deadline.catch(() => {});
      throw error;
    }
    return await Promise.race([source, deadline]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}

export {
  computeBackoff,
  computeBackoffSchedule,
  createAbortError,
  resolveSleepDelayMs,
  RetrySupervisor,
  sleepWithAbort,
} from "./core.js";
export type { BackoffPolicy } from "./core.js";

export type RetryConfig = {
  attempts?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  jitter?: number | "full";
};

type RetryDelayContext = {
  attempt: number;
  maxAttempts: number;
  err: unknown;
  label?: string;
};

export type RetryInfo = RetryDelayContext & {
  delayMs: number;
};

export type RetryOptions = RetryConfig & {
  label?: string;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  retryAfterMs?: (err: unknown) => number | undefined;
  retryAfterMaxDelayMs?: number;
  delayMs?: number | ((context: RetryDelayContext) => number);
  onRetry?: (info: RetryInfo) => unknown;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type RetryRuntime = {
  shouldRetry?: (err: unknown) => boolean;
  random?: () => number;
  createFailure?: (attemptErrors: readonly unknown[]) => Error;
};

const DEFAULT_RETRY_CONFIG: Required<RetryConfig> = {
  attempts: 3,
  minDelayMs: 300,
  maxDelayMs: 30_000,
  jitter: 0,
};

const defaultSleep = async (ms: number): Promise<void> => {
  let remainingMs = ms;
  do {
    const delayMs = Math.min(remainingMs, MAX_TIMER_TIMEOUT_MS);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delayMs);
    });
    remainingMs -= delayMs;
  } while (remainingMs > 0);
};

function clampNumber(value: unknown, fallback: number, min?: number, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(
    Math.max(value, min ?? Number.NEGATIVE_INFINITY),
    max ?? Number.POSITIVE_INFINITY,
  );
}

function resolveRetryDelayMs(value: number): number {
  const finite =
    value === Number.POSITIVE_INFINITY ? MAX_TIMER_TIMEOUT_MS : Number.isFinite(value) ? value : 0;
  return Math.min(Math.max(Math.round(finite), 0), MAX_TIMER_TIMEOUT_MS);
}

export function resolveRetryConfig(
  defaults: Required<RetryConfig> = DEFAULT_RETRY_CONFIG,
  overrides?: RetryConfig,
): Required<RetryConfig> {
  const attempts = Math.max(1, Math.round(clampNumber(overrides?.attempts, defaults.attempts)));
  const minDelayMs = resolveRetryDelayMs(
    clampNumber(overrides?.minDelayMs, defaults.minDelayMs, 0),
  );
  const maxDelayMs = Math.max(
    minDelayMs,
    resolveRetryDelayMs(clampNumber(overrides?.maxDelayMs, defaults.maxDelayMs, 0)),
  );
  const jitter = overrides?.jitter;
  const fallbackJitter = defaults.jitter;
  return {
    attempts,
    minDelayMs,
    maxDelayMs,
    jitter:
      jitter === "full"
        ? jitter
        : typeof jitter === "number" && Number.isFinite(jitter)
          ? Math.min(Math.max(jitter, 0), 1)
          : fallbackJitter,
  };
}

export function toRetryError(value: unknown, fallbackMessage = "Non-Error thrown"): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === "string") {
    return new Error(value);
  }
  const error = new Error(fallbackMessage, { cause: value });
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    Object.assign(error, value);
  }
  return error;
}

export function createRetryRunner(runtime: RetryRuntime = {}) {
  const runtimeRandom = runtime.random ?? Math.random;
  const createFailure =
    runtime.createFailure ??
    ((errors: readonly unknown[]) => toRetryError(errors.at(-1) ?? new Error("Retry failed")));

  return async function retryAsync<T>(
    fn: () => Promise<T>,
    attemptsOrOptions: number | RetryOptions = 3,
    initialDelayMs = 300,
  ): Promise<T> {
    const attemptErrors: unknown[] = [];
    const numeric = typeof attemptsOrOptions === "number";
    const options: RetryOptions =
      typeof attemptsOrOptions === "number" ? { attempts: attemptsOrOptions } : attemptsOrOptions;
    const resolved = resolveRetryConfig(DEFAULT_RETRY_CONFIG, options);
    const maxAttempts = resolved.attempts;
    const minDelayMs = resolved.minDelayMs;
    const maxDelayMs = resolved.maxDelayMs > 0 ? resolved.maxDelayMs : Number.POSITIVE_INFINITY;
    const retryAfterMaxDelayMs =
      options.retryAfterMaxDelayMs === undefined
        ? maxDelayMs
        : Math.max(
            minDelayMs,
            resolveRetryDelayMs(clampNumber(options.retryAfterMaxDelayMs, maxDelayMs, 0)),
          );
    const random = options.random ?? runtimeRandom;
    const sleep = options.sleep ?? defaultSleep;
    const shouldRetry = options.shouldRetry ?? (() => true);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        attemptErrors.push(err);
        if (
          attempt >= maxAttempts ||
          runtime.shouldRetry?.(err) === false ||
          !shouldRetry(err, attempt)
        ) {
          break;
        }
        if (numeric) {
          await defaultSleep(resolveRetryDelayMs(initialDelayMs * 2 ** (attempt - 1)));
          continue;
        }

        const context: RetryDelayContext = {
          attempt,
          maxAttempts,
          err,
          label: options.label,
        };
        const retryAfterMs = options.retryAfterMs?.(err);
        const hasRetryAfter = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs);
        if (hasRetryAfter && retryAfterMs > retryAfterMaxDelayMs) {
          break;
        }
        const configuredDelay =
          typeof options.delayMs === "function" ? options.delayMs(context) : options.delayMs;
        const resolvedConfiguredDelay =
          configuredDelay === undefined ? undefined : resolveRetryDelayMs(configuredDelay);
        const baseDelay = hasRetryAfter
          ? Math.max(retryAfterMs, minDelayMs)
          : resolvedConfiguredDelay === undefined
            ? minDelayMs * 2 ** (attempt - 1)
            : Math.max(resolvedConfiguredDelay, minDelayMs);
        const delayCap = hasRetryAfter ? retryAfterMaxDelayMs : maxDelayMs;
        const cappedBase = Math.min(baseDelay, delayCap);
        let delay: number;
        if (resolved.jitter === "full") {
          const fraction = clampNumber(random(), 0, 0, 1);
          if (hasRetryAfter || resolvedConfiguredDelay !== undefined) {
            const upper = Math.min(2 * cappedBase, delayCap, Number.MAX_VALUE);
            delay = Math.ceil(cappedBase + (upper - cappedBase) * fraction);
          } else {
            delay =
              minDelayMs === 0 ? 0 : Math.round(minDelayMs + (cappedBase - minDelayMs) * fraction);
          }
        } else if (resolved.jitter === 0) {
          delay = Math.ceil(cappedBase);
        } else {
          const spread = cappedBase * resolved.jitter;
          const lower = hasRetryAfter ? cappedBase : Math.max(minDelayMs, cappedBase - spread);
          const upper = Math.min(delayCap, cappedBase + spread, Number.MAX_VALUE);
          const sampled = lower + (upper - lower) * clampNumber(random(), 0, 0, 1);
          delay = hasRetryAfter ? Math.ceil(sampled) : Math.round(sampled);
        }

        await options.onRetry?.({ ...context, delayMs: delay });
        if (delay > 0) {
          await sleep(delay);
        }
      }
    }

    throw createFailure(attemptErrors);
  };
}

export const retryAsync = /* @__PURE__ */ createRetryRunner();
