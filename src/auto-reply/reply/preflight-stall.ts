import { resolveCompactionTimeoutMs } from "../../agents/embedded-agent-runner/compaction-safety-timeout.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { SESSION_WATCHDOG_MAINTENANCE_GRACE_MS } from "../../sessions/session-controller.watchdog-state.js";
import { formatCompactionModelRef } from "./compaction-notice.js";

/**
 * Bounds a reply's private memory flush by the same progress window as compaction.
 * Output deltas reset it. Expiry aborts only the optional flush, which then fails
 * non-fatally like any other flush failure, so the reply continues.
 */
export function startMemoryFlushStallGuard(
  { cfg, replyOperation }: { cfg: OpenClawConfig; replyOperation?: ReplyOperation },
  model: { provider?: string; model?: string },
  abortSignal: AbortSignal | undefined,
) {
  // Only a waiting reply needs its silent flush bounded; detached maintenance keeps its owner's limits.
  if (!replyOperation) {
    return undefined;
  }
  const windowMs = resolveCompactionTimeoutMs(cfg);
  // The waiting reply's semantic deadline must survive the whole bounded flush
  // window, not only the compaction that may follow it. Without this, a silent
  // prefill longer than the watchdog abort floor cancels the turn before the
  // fail-open timer can fire (openclaw/openclaw#205566). The bounded
  // deferred-maintenance wait keeps the reply observing until the window plus
  // the maintenance grace; the flush still fails open at windowMs.
  const parentWaitDeadline = () => Date.now() + windowMs + SESSION_WATCHDOG_MAINTENANCE_GRACE_MS;
  const parentWait = replyOperation.watchdog.beginWait({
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
            replyOperation.watchdog.progress("semantic", "memory_flush:model_output");
            timer.refresh();
            // The refreshed fail-open window bounds the parent wait too, so the
            // reply is not cancelled before the flush may legitimately run.
            parentWait.updateDeadline(parentWaitDeadline());
          }
        },
      };
    },
    stop() {
      clearTimeout(timer);
      // A stalled flush fails open into recovery compaction or the reply run;
      // keep the bounded wait live through its grace so the continuation can
      // register its own deadline or progress without a stall-tick gap.
      if (!stall) {
        // A completed or early-exiting flush (for example a provider error
        // before the window) must not expose the pre-flush semantic deadline
        // to the next watchdog tick: record the exit as progress so the
        // continuation starts from a fresh bounded horizon, then release.
        replyOperation.watchdog.progress("semantic", "memory_flush:exited");
        parentWait.close();
      }
    },
  };
}
