import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { settlesWithin } from "../shared/settle-within.js";

export type MediaCleanupStopResult = "drained" | "timed-out";
export const MEDIA_CLEANUP_STOP_TIMEOUT_MS = 5_000;

const mediaCleanupDrains = resolveGlobalSingleton(
  Symbol.for("openclaw.gateway.mediaCleanupDrains"),
  () => new Set<Promise<void>>(),
);

export function registerMediaCleanupDrain(drain: Promise<void>): void {
  mediaCleanupDrains.add(drain);
  void drain.finally(() => mediaCleanupDrains.delete(drain));
}

export async function waitForMediaCleanupDrainsToSettle(): Promise<void> {
  while (mediaCleanupDrains.size > 0) {
    await Promise.allSettled(mediaCleanupDrains);
  }
}

export async function waitForMediaCleanupDrains(params: {
  timeoutMs: number;
  onTimeout?: () => void;
}): Promise<MediaCleanupStopResult> {
  const drains = [...mediaCleanupDrains];
  if (drains.length === 0) {
    return "drained";
  }
  if (!(await settlesWithin(Promise.allSettled(drains), params.timeoutMs))) {
    params.onTimeout?.();
    return "timed-out";
  }
  return "drained";
}
