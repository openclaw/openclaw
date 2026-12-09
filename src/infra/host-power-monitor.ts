/** Cached power source readings with change listeners. */
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";

export type HostPowerSource = "ac" | "battery";

/** One reading. Undefined: the computer reports no battery or no source; it counts as "ac". */
export type HostPowerSourceReader = () =>
  | HostPowerSource
  | undefined
  | Promise<HostPowerSource | undefined>;

const log = createSubsystemLogger("host-power");
// Local model unload times are minutes long, so a change seen within a minute is in time.
const HOST_POWER_REFRESH_MS = 60_000;

/**
 * Caches the last reading. A read older than refreshMs starts a new one; macOS and
 * Windows read through a command, so their first answer is "ac" until it returns.
 * Listeners keep a refresh running every refreshMs and hear only real changes.
 */
export function createHostPowerMonitor(
  read: HostPowerSourceReader,
  refreshMs = HOST_POWER_REFRESH_MS,
) {
  let current: HostPowerSource = "ac";
  let readAt: number | undefined;
  let reading: Promise<void> | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  const listeners = new Set<(source: HostPowerSource) => void>();

  const publish = (source: HostPowerSource | undefined) => {
    readAt = monotonicNow();
    const next = source ?? "ac";
    if (next === current) {
      return;
    }
    current = next;
    // A Set may lose members while iterated: a listener can unsubscribe itself here.
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (error) {
        log.warn("power source listener failed", { error: String(error) });
      }
    }
  };
  // A reading that fails counts as unknown: "ac", the same as no battery.
  const refresh = () => {
    if (reading) {
      return;
    }
    let result: ReturnType<HostPowerSourceReader>;
    try {
      // A command read must not carry the request context that happened to start it.
      result = runInDetachedAsyncContext(read);
    } catch {
      publish(undefined);
      return;
    }
    if (!(result instanceof Promise)) {
      publish(result);
      return;
    }
    reading = result.then(
      (source) => {
        reading = undefined;
        publish(source);
      },
      () => {
        reading = undefined;
        publish(undefined);
      },
    );
  };
  const get = (): HostPowerSource => {
    if (readAt === undefined || monotonicNow() - readAt >= refreshMs) {
      refresh();
    }
    return current;
  };

  return {
    get,
    /** A new reading, or the one already in progress. */
    async readCurrent(): Promise<HostPowerSource> {
      refresh();
      await reading;
      return current;
    },
    subscribe(listener: (source: HostPowerSource) => void): () => void {
      // Read before adding: a synchronous change must not call back into the subscriber
      // before it has its unsubscribe function.
      get();
      listeners.add(listener);
      if (!refreshTimer) {
        // Detached: the first subscriber's request context must not outlive it.
        refreshTimer = runInDetachedAsyncContext(() => setInterval(refresh, refreshMs));
        refreshTimer.unref();
      }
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
