import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";

export type HostPowerSource = "ac" | "battery";

/** Undefined means no battery or unknown, which counts as "ac". */
export type HostPowerSourceReader = () =>
  | HostPowerSource
  | undefined
  | Promise<HostPowerSource | undefined>;

const log = createSubsystemLogger("host-power");
const HOST_POWER_REFRESH_MS = 60_000;

/** Cached power source; async readers answer "ac" until their first reading returns. */
export function createHostPowerMonitor(
  read: HostPowerSourceReader,
  refreshMs = HOST_POWER_REFRESH_MS,
) {
  let current: HostPowerSource = "ac";
  let readAt: number | undefined;
  let reading = false;
  let refreshTimer: NodeJS.Timeout | undefined;
  const listeners = new Set<(source: HostPowerSource) => void>();

  const publish = (source: HostPowerSource | undefined) => {
    reading = false;
    readAt = monotonicNow();
    const next = source ?? "ac";
    if (next === current) {
      return;
    }
    current = next;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (error) {
        log.warn("power source listener failed", { error: String(error) });
      }
    }
  };
  const refresh = () => {
    if (reading) {
      return;
    }
    reading = true;
    try {
      const result = runInDetachedAsyncContext(read);
      if (result instanceof Promise) {
        result.then(publish, () => publish(undefined));
      } else {
        publish(result);
      }
    } catch {
      publish(undefined);
    }
  };
  const get = (): HostPowerSource => {
    if (readAt === undefined || monotonicNow() - readAt >= refreshMs) {
      refresh();
    }
    return current;
  };

  return {
    get,
    subscribe(listener: (source: HostPowerSource) => void): () => void {
      get();
      listeners.add(listener);
      refreshTimer ??= runInDetachedAsyncContext(() => setInterval(refresh, refreshMs).unref());
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && refreshTimer) {
          clearInterval(refreshTimer);
          refreshTimer = undefined;
        }
      };
    },
  };
}
