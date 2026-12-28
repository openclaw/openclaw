import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { compactionWatchdogs } from "../../context-engine/compaction-watchdog.js";
import type { CompactResult, ContextEngine } from "../../context-engine/types.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runAbortableTimeout } from "../../node-host/with-timeout.js";
import { runOutsideAsyncWorkScope, trackAsyncWork } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";

const EMBEDDED_COMPACTION_TIMEOUT_MS = 180_000;
const COMPACTION_CEILING_WINDOWS = 10;

export function resolveCompactionTimeoutMs(cfg?: OpenClawConfig): number {
  return (
    finiteSecondsToTimerSafeMilliseconds(cfg?.agents?.defaults?.compaction?.timeoutSeconds, {
      floorSeconds: true,
    }) ?? EMBEDDED_COMPACTION_TIMEOUT_MS
  );
}

export function compactionDeadlineAt(timeoutMs: number): number {
  return Date.now() + timeoutMs * COMPACTION_CEILING_WINDOWS;
}

export async function runCompactionStage<T>(
  params: { config?: OpenClawConfig; compactionDeadlineAt?: number; abortSignal?: AbortSignal },
  work: (signal: AbortSignal | undefined, reset: () => void) => Promise<T>,
  releaseLate?: (value: T) => void | Promise<void>,
): Promise<T> {
  if (params.compactionDeadlineAt === undefined) {
    return await work(params.abortSignal, () => {});
  }
  const remaining = params.compactionDeadlineAt - Date.now();
  params.abortSignal?.throwIfAborted();
  if (remaining <= 0) {
    throw new Error("Compaction timed out");
  }
  let pending: Promise<T> | undefined;
  try {
    return await runAbortableTimeout(
      async (timeout, reset) => {
        const signal =
          timeout && params.abortSignal
            ? AbortSignal.any([params.abortSignal, timeout])
            : (timeout ?? params.abortSignal);
        pending = runOutsideAsyncWorkScope(() => work(signal, reset));
        return await racePromiseWithAbortSignal(pending, signal, (aborted) => aborted.reason);
      },
      Math.min(resolveCompactionTimeoutMs(params.config), remaining),
      "Compaction",
      remaining,
    );
  } catch (error) {
    if (releaseLate && pending) {
      void pending.then(releaseLate).catch(() => {});
    }
    throw error;
  }
}

export async function runCompactionWriteStage<T>(
  params: Parameters<typeof runCompactionStage>[0],
  work: (
    signal: AbortSignal | undefined,
    observer: {
      onCommitGranted: (settled: Promise<unknown>) => void;
      onCommitted: (value: T) => void;
    },
  ) => Promise<T>,
  options: {
    onCommitGranted?: () => void;
    onCommitted?: (value: T) => void;
    onCleanupFailure?: (error: unknown) => void;
  } = {},
): Promise<T> {
  const receipt = createDeferredCore();
  let settlement: Promise<unknown> | undefined;
  let confirmed: { value: T } | undefined;
  try {
    return await runCompactionStage(params, (signal, reset) =>
      work(signal, {
        onCommitGranted(settled) {
          settlement = Promise.race([settled, receipt.promise]);
          options.onCommitGranted?.();
        },
        onCommitted(value) {
          confirmed = { value };
          receipt.resolve();
          reset();
          options.onCommitted?.(value);
        },
      }),
    );
  } catch (error) {
    if (!confirmed && settlement) {
      await settlement;
    }
    if (!confirmed) {
      throw error;
    }
    options.onCleanupFailure?.(error);
    return confirmed.value;
  }
}

export async function compactWithSafetyTimeout<T>(
  compact: (abortSignal: AbortSignal | undefined, resetTimeout: () => void) => Promise<T>,
  timeoutMs: number = EMBEDDED_COMPACTION_TIMEOUT_MS,
  opts?: {
    abortSignal?: AbortSignal;
    onCancel?: () => void;
    deadlineAt?: number;
  },
): Promise<T> {
  const deadlineAt = opts?.deadlineAt ?? compactionDeadlineAt(timeoutMs);
  let canceled = false;
  const cancel = () => {
    if (canceled) {
      return;
    }
    canceled = true;
    try {
      opts?.onCancel?.();
    } catch {}
  };

  return await runAbortableTimeout(
    async (timeoutSignal, resetTimeout) => {
      const abortSignal = opts?.abortSignal;
      const composedAbortSignal =
        timeoutSignal && abortSignal
          ? AbortSignal.any([timeoutSignal, abortSignal])
          : (timeoutSignal ?? abortSignal);

      timeoutSignal?.addEventListener("abort", cancel, { once: true });

      try {
        return await racePromiseWithAbortSignal(
          () => trackAsyncWork(() => compact(composedAbortSignal, resetTimeout)),
          abortSignal,
          (signal) => {
            cancel();
            const reason = signal.reason;
            return reason instanceof Error
              ? reason
              : createAbortError("aborted", reason ? { cause: reason } : undefined);
          },
        );
      } finally {
        timeoutSignal?.removeEventListener("abort", cancel);
      }
    },
    timeoutMs,
    "Compaction",
    deadlineAt - Date.now(),
  );
}

type ContextEngineCompactParams = Parameters<ContextEngine["compact"]>[0];

export function compactContextEngineWithSafetyTimeout(
  contextEngine: Pick<ContextEngine, "compact" | "info">,
  params: ContextEngineCompactParams,
  timeoutMs: number = EMBEDDED_COMPACTION_TIMEOUT_MS,
  abortSignal?: AbortSignal,
  deadlineAt = compactionDeadlineAt(timeoutMs),
): Promise<CompactResult> {
  return compactWithSafetyTimeout(
    (compactionAbortSignal, resetTimeout) => {
      if (!compactionAbortSignal) {
        return contextEngine.compact(params);
      }
      compactionWatchdogs.set(compactionAbortSignal, { reset: resetTimeout, deadlineAt });
      return contextEngine.compact({
        ...params,
        abortSignal: compactionAbortSignal,
        ...(contextEngine.info.acceptedHostParams?.includes("onProgress")
          ? { onProgress: resetTimeout }
          : {}),
      });
    },
    timeoutMs,
    abortSignal ? { abortSignal, deadlineAt } : { deadlineAt },
  );
}
