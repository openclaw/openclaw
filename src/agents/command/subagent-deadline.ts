import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import type { RunEmbeddedAgentAttemptParams } from "./run-embedded-attempt.types.js";

export type SubagentDeadline = { startedAt: number; remaining: () => number };

export async function withSubagentDeadline<T>(
  params: RunEmbeddedAgentAttemptParams,
  runAttempts: (params: RunEmbeddedAgentAttemptParams, deadline?: SubagentDeadline) => Promise<T>,
): Promise<T> {
  const { isSubagentLane, runTimeoutOverrideMs } = params.prepared;
  if (!isSubagentLane || !runTimeoutOverrideMs || runTimeoutOverrideMs === MAX_TIMER_TIMEOUT_MS) {
    return runAttempts(params);
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  const parent = params.opts.abortSignal;
  const abortSignal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expire = () => controller.abort(new DOMException("Subagent run timed out", "TimeoutError"));
  const timer = setTimeout(expire, runTimeoutOverrideMs);
  timer.unref();
  const remaining = () => {
    const ms = startedAt + runTimeoutOverrideMs - Date.now();
    if (ms <= 0) {
      expire();
    }
    abortSignal.throwIfAborted();
    return Math.min(ms, runTimeoutOverrideMs);
  };
  try {
    return await runAttempts(
      { ...params, opts: { ...params.opts, abortSignal } },
      { startedAt, remaining },
    );
  } finally {
    clearTimeout(timer);
  }
}
