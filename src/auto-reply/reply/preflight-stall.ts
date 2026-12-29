import {
  compactionDeadlineAt,
  resolveCompactionTimeoutMs,
} from "../../agents/embedded-agent-runner/compaction-safety-timeout.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import type { MemoryFlushRunParams } from "./agent-runner-memory.types.js";
import { formatCompactionModelRef } from "./compaction-notice.js";

export function startMemoryFlushStallGuard(
  {
    cfg,
    replyOperation,
    backgroundMaintenance,
  }: Pick<MemoryFlushRunParams, "cfg" | "replyOperation" | "backgroundMaintenance">,
  model: { provider?: string; model?: string },
  abortSignal: AbortSignal | undefined,
) {
  const windowMs = resolveCompactionTimeoutMs(cfg);
  const startedAt = Date.now();
  const ceiling = backgroundMaintenance ? compactionDeadlineAt(windowMs) : Infinity;
  let deadline = startedAt + windowMs;
  const parentWaitDeadline = () => deadline + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
  const parentWait = replyOperation?.watchdog.beginWait({
    kind: "deferred_maintenance",
    deadlineAtMs: parentWaitDeadline(),
    isCurrent: () => true,
  });
  const controller = new AbortController();
  let modelRef = formatCompactionModelRef(model.provider, model.model);
  let stall: Error | undefined;
  const expire = () => {
    const duration =
      deadline === ceiling
        ? `${Math.round((ceiling - startedAt) / 1000)}s total`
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
            replyOperation?.watchdog.progress("semantic", "memory_flush:model_output");
            if (deadline === ceiling) {
              return;
            }
            const now = Date.now();
            deadline = Math.min(now + windowMs, ceiling);
            if (deadline === ceiling) {
              clearTimeout(timer);
              timer = setTimeout(expire, Math.max(0, ceiling - now)).unref();
            } else {
              timer.refresh();
            }
            parentWait?.updateDeadline(parentWaitDeadline());
          }
        },
      };
    },
    stop() {
      clearTimeout(timer);
      if (!stall) {
        replyOperation?.watchdog.progress("semantic", "memory_flush:exited");
        parentWait?.close();
      }
    },
  };
}
