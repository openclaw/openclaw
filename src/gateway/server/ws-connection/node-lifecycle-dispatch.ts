import { raceWithTimeout } from "../../../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import { monotonicNow } from "../../../shared/monotonic-time.js";

const NODE_LIFECYCLE_METHODS = new Set(["node.invoke.progress", "node.invoke.result"]);

export const NODE_LIFECYCLE_DISPATCH_DRAIN_TIMEOUT_MS = 1_000;

export class GatewayNodeLifecycleDispatchTracker {
  private active = new Set<Promise<void>>();

  hasActive(): boolean {
    return this.active.size > 0;
  }

  dispatch(method: string, run: () => Promise<void>): Promise<void> {
    const execution = run();
    if (!NODE_LIFECYCLE_METHODS.has(method)) {
      return execution;
    }
    const settled = execution.then(
      () => undefined,
      () => undefined,
    );
    this.active.add(settled);
    void settled.finally(() => {
      this.active.delete(settled);
    });
    return execution;
  }

  async drain(
    timeoutMs = resolveTimeoutMs(
      "gateway.node-lifecycle-dispatch.drain",
      NODE_LIFECYCLE_DISPATCH_DRAIN_TIMEOUT_MS,
    ),
  ): Promise<boolean> {
    const deadlineAt = monotonicNow() + Math.max(0, timeoutMs);
    while (this.active.size > 0) {
      const remainingMs = deadlineAt - monotonicNow();
      if (remainingMs <= 0) {
        return false;
      }
      const timedOut = Symbol("node-lifecycle-dispatch-timeout");
      const result = await raceWithTimeout(
        Promise.allSettled(this.active),
        remainingMs,
        () => timedOut,
      );
      if (result === timedOut) {
        return false;
      }
    }
    return true;
  }
}
