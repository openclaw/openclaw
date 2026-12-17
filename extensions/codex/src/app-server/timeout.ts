import {
  racePromiseWithAbortSignal,
  withTimeout as withSharedTimeout,
} from "openclaw/plugin-sdk/time-runtime";

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  createError?: () => Error,
): Promise<T> {
  return await withSharedTimeout(promise, timeoutMs, {
    message: timeoutMessage,
    ...(createError ? { createError } : {}),
  });
}

export async function withAbortableTimeout<T>(params: {
  promise: Promise<T>;
  timeoutMs: number;
  signal?: AbortSignal;
  timeoutMessage: string;
  createTimeoutError?: () => Error;
}): Promise<T> {
  const signal = params.signal;
  if (signal?.aborted) {
    throw abortReason(signal, "Codex app-server operation aborted");
  }
  let removeAbortListener: (() => void) | undefined;
  const operation = signal
    ? Promise.race([
        params.promise,
        new Promise<never>((_, reject) => {
          const onAbort = () => reject(abortReason(signal, "Codex app-server operation aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        }),
      ])
    : params.promise;
  try {
    return await withTimeout(
      operation,
      params.timeoutMs,
      params.timeoutMessage,
      params.createTimeoutError,
    );
  } finally {
    removeAbortListener?.();
  }
}

export async function waitForPromiseOrAbort(
  promise: Promise<unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }
  const aborted = Symbol("codex-promise-aborted");
  return await racePromiseWithAbortSignal(
    promise.then(() => true),
    signal,
    () => aborted,
  ).catch((error: unknown) => {
    if (error !== aborted) {
      throw error;
    }
    return false;
  });
}

export function abortReason(signal: AbortSignal, fallbackMessage?: string): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return fallbackMessage
    ? new Error(fallbackMessage, { cause: signal.reason })
    : new Error(String(signal.reason ?? "codex app-server thread route aborted"));
}
