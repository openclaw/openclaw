import { resolveCompactionTimeoutMs } from "../../agents/embedded-agent-runner/compaction-safety-timeout.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";
import type { MemoryFlushRunParams } from "./agent-runner-memory.types.js";
import { formatCompactionModelRef } from "./compaction-notice.js";

// Give a progressing save time to finish, while bounding the queue behind it.
const BACKGROUND_FLUSH_WINDOWS = 3;

export function startMemoryFlushStallGuard(
  {
    cfg,
    replyOperation,
    watchdog = replyOperation?.watchdog,
    backgroundMaintenance,
  }: Pick<MemoryFlushRunParams, "cfg" | "replyOperation" | "watchdog" | "backgroundMaintenance">,
  model: { provider?: string; model?: string },
  abortSignal: AbortSignal | undefined,
) {
  const windowMs = resolveCompactionTimeoutMs(cfg);
  const totalMs = backgroundMaintenance ? windowMs * BACKGROUND_FLUSH_WINDOWS : Infinity;
  const ceiling = monotonicDeadlineAfter(totalMs);
  let capped = false;
  // The watchdog accepts epoch timestamps, but timer budgets measure elapsed time.
  const parentWaitDeadline = (delayMs: number) =>
    Date.now() + delayMs + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
  const parentWait = watchdog?.beginWait({
    kind: "deferred_maintenance",
    deadlineAtMs: parentWaitDeadline(windowMs),
    isCurrent: () => true,
  });
  const controller = new AbortController();
  let modelRef = formatCompactionModelRef(model.provider, model.model);
  let stall: Error | undefined;
  const expire = () => {
    const duration = capped
      ? `${Math.round(totalMs / 1000)}s total`
      : `${Math.round(windowMs / 1000)}s without output`;
    stall = new Error(`memory flush timed out on ${modelRef} after ${duration}`);
    controller.abort(stall);
  };
  let timer = setTimeout(expire, windowMs).unref();
  return {
    signal: abortSignal ? AbortSignal.any([abortSignal, controller.signal]) : controller.signal,
    get stall() {
      return stall;
    },
    setModel(provider: string, modelId: string) {
      modelRef = formatCompactionModelRef(provider, modelId);
    },
    runObservers(flushSignal: AbortSignal) {
      return {
        onMemoryFlushModelProgress() {
          if (!flushSignal.aborted && !stall) {
            watchdog?.progress("semantic", "memory_flush:model_output");
            const remaining = Math.max(0, Math.ceil(remainingMonotonicMs(ceiling)));
            if (!capped && remaining <= windowMs) {
              capped = true;
              clearTimeout(timer);
              timer = setTimeout(expire, remaining).unref();
            } else if (!capped) {
              timer.refresh();
            }
            parentWait?.updateDeadline(parentWaitDeadline(Math.min(windowMs, remaining)));
          }
        },
      };
    },
    stop() {
      clearTimeout(timer);
      if (!stall) {
        watchdog?.progress("semantic", "memory_flush:exited");
        parentWait?.close();
      }
    },
  };
}
