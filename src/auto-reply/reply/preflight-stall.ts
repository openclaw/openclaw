import { resolveCompactionTimeoutMs } from "../../agents/embedded-agent-runner/compaction-safety-timeout.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import { formatCompactionModelRef } from "./compaction-notice.js";

export function startMemoryFlushStallGuard(
  {
    cfg,
    replyOperation,
    watchdog = replyOperation?.watchdog,
  }: {
    cfg: OpenClawConfig;
    replyOperation?: ReplyOperation;
    watchdog?: ReplyOperation["watchdog"];
  },
  model: { provider?: string; model?: string },
  abortSignal: AbortSignal | undefined,
) {
  const windowMs = resolveCompactionTimeoutMs(cfg);
  const parentWaitDeadline = () => Date.now() + windowMs + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
  const parentWait = watchdog?.beginWait({
    kind: "deferred_maintenance",
    deadlineAtMs: parentWaitDeadline(),
    isCurrent: () => true,
  });
  const controller = new AbortController();
  let modelRef = formatCompactionModelRef(model.provider, model.model);
  let stall: Error | undefined;
  const timer = setTimeout(() => {
    stall = new Error(
      `memory flush timed out on ${modelRef} after ${Math.round(windowMs / 1000)}s without output`,
    );
    controller.abort(stall);
  }, windowMs);
  timer.unref();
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
            timer.refresh();
            parentWait?.updateDeadline(parentWaitDeadline());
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
