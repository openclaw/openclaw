import { resolveCompactionTimeoutMs } from "../../agents/embedded-agent-runner/compaction-safety-timeout.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { formatCompactionModelRef } from "./compaction-notice.js";

export function startMemoryFlushStallGuard(
  { cfg, replyOperation }: { cfg: OpenClawConfig; replyOperation?: ReplyOperation },
  model: { provider?: string; model?: string },
  abortSignal: AbortSignal | undefined,
) {
  if (!replyOperation) {
    return undefined;
  }
  const windowMs = resolveCompactionTimeoutMs(cfg);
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
          }
        },
      };
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
