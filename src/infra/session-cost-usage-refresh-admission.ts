import { createPermitPool } from "../shared/permit-pool.js";
import { resolveSqliteBrokerWorkerCount } from "./worker-pool-sizing.js";

// Bound independent per-agent queues before they reach the shared worker lanes.
const usageCostRefreshPermits = createPermitPool(resolveSqliteBrokerWorkerCount());

type UsageCostRefreshAdmissionState = {
  sessionActor?: unknown;
  waitingSessionFiles: { size: number };
  resume?: () => void;
};

type UsageCostRefreshAdmission =
  | { kind: "aborted" }
  | { kind: "retry" }
  | { kind: "ready"; releasePermit: (() => void) | null };

export async function acquireUsageCostRefreshPermit(
  state: UsageCostRefreshAdmissionState,
  signal: AbortSignal | undefined,
): Promise<UsageCostRefreshAdmission> {
  let releasePermit: (() => void) | null = null;
  if (signal?.aborted) {
    return { kind: "aborted" };
  }
  if (state.sessionActor) {
    return { kind: "ready", releasePermit: null };
  }
  if (state.waitingSessionFiles.size === 0) {
    const permitWait = new AbortController();
    const abortForScope = () => permitWait.abort(signal?.reason);
    const resumeForRead = () => {
      if (state.waitingSessionFiles.size > 0) {
        permitWait.abort();
      }
    };
    signal?.addEventListener("abort", abortForScope, { once: true });
    state.resume = resumeForRead;
    try {
      releasePermit = await usageCostRefreshPermits.acquire({ signal: permitWait.signal });
    } finally {
      signal?.removeEventListener("abort", abortForScope);
      if (state.resume === resumeForRead) {
        state.resume = undefined;
      }
    }
  }
  if (signal?.aborted) {
    releasePermit?.();
    return { kind: "aborted" };
  }
  // Only a report still waiting for publication can bypass the fleet queue.
  if (!releasePermit && state.waitingSessionFiles.size === 0) {
    return { kind: "retry" };
  }
  return { kind: "ready", releasePermit };
}
