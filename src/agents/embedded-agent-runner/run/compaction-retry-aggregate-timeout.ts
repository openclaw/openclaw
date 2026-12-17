import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";

export function hasActiveCompactionRetryWork(params: {
  isCompactionInFlight: boolean;
  isSessionStreaming: boolean;
}): boolean {
  return params.isCompactionInFlight || params.isSessionStreaming;
}

export async function waitForCompactionRetryWithAggregateTimeout(params: {
  waitForCompactionRetry: () => Promise<void>;
  abortable: <T>(promise: Promise<T>) => Promise<T>;
  aggregateTimeoutMs: number;
  isCompactionRetryStillActive?: () => boolean;
}): Promise<{ timedOut: boolean }> {
  const timeoutMs = resolveTimerTimeoutMs(params.aggregateTimeoutMs, 1);

  const waitPromise = params.waitForCompactionRetry();

  while (true) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await params.abortable(
        Promise.race([
          waitPromise,
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
          }),
        ]),
      );

      if (result !== "timeout") {
        return { timedOut: false };
      }

      if (params.isCompactionRetryStillActive?.()) {
        continue;
      }

      return { timedOut: true };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
