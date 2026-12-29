import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { compactionWatchdogs } from "../../context-engine/compaction-watchdog.js";
import type { CompactResult, ContextEngine } from "../../context-engine/types.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runAbortableTimeout } from "../../node-host/with-timeout.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";

const getEmbeddedCompactionTimeoutMs = (cfg?: OpenClawConfig) =>
  resolveTimeoutMs("agents.embedded-compaction", 180_000, cfg);
const COMPACTION_CEILING_WINDOWS = 10;

export function resolveCompactionTimeoutMs(cfg?: OpenClawConfig): number {
  return (
    finiteSecondsToTimerSafeMilliseconds(cfg?.agents?.defaults?.compaction?.timeoutSeconds, {
      floorSeconds: true,
    }) ?? getEmbeddedCompactionTimeoutMs(cfg)
  );
}

export function compactionDeadlineAt(timeoutMs: number): number {
  return Date.now() + timeoutMs * COMPACTION_CEILING_WINDOWS;
}

export async function compactWithSafetyTimeout<T>(
  compact: (abortSignal: AbortSignal | undefined, resetTimeout: () => void) => Promise<T>,
  timeoutMs: number = getEmbeddedCompactionTimeoutMs(),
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
  timeoutMs: number = getEmbeddedCompactionTimeoutMs(),
  abortSignal?: AbortSignal,
): Promise<CompactResult> {
  const deadlineAt = compactionDeadlineAt(timeoutMs);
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
