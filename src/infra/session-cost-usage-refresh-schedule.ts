import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Deferred } from "../shared/deferred.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
const USAGE_COST_PUBLICATION_QUIET_MS = 30_000;
const USAGE_COST_PUBLICATION_MAX_WAIT_MS = 5 * 60_000;
export type UsageCostRefreshState = {
  agentId: string;
  config?: OpenClawConfig;
  databasePath: string;
  statePath: string;
  queueKey: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  fullRefreshRequested: boolean;
  pendingSessionFiles: Map<string, { firstAt: number; lastAt: number } | null>;
  pendingRebuildRows: Map<string, SessionCostUsageRollupRow>;
  storePath: string;
  dirtySessionFiles: Set<string>;
  readingSessionFiles: Map<string, Deferred>;
  runningSessionFiles: Set<string> | "all";
  agentBusy: boolean;
  idleAt: number;
  resume?: () => void;
};

export function usageCostRefreshDelay(
  state: UsageCostRefreshState,
  now: number,
  file?: string,
): number {
  if (
    (file === undefined && (state.readingSessionFiles.size > 0 || state.fullRefreshRequested)) ||
    (file !== undefined && state.readingSessionFiles.has(file))
  ) {
    return 0;
  }
  const delays =
    file === undefined
      ? state.pendingSessionFiles.entries()
      : [[file, state.pendingSessionFiles.get(file)] as const];
  let delay = Infinity;
  for (const [pendingFile, pending] of delays) {
    if (!pending) {
      return 0;
    }
    const quietAt =
      state.agentBusy && state.dirtySessionFiles.has(pendingFile)
        ? Infinity
        : Math.max(pending.lastAt, state.idleAt) + USAGE_COST_PUBLICATION_QUIET_MS;
    delay = Math.min(
      delay,
      Math.min(pending.firstAt + USAGE_COST_PUBLICATION_MAX_WAIT_MS, quietAt) - now,
    );
  }
  return Math.max(0, delay);
}

export function waitForUsageCostRefresh(
  signal: AbortSignal | undefined,
  delayMs: number,
  state?: UsageCostRefreshState,
): Promise<void> {
  return new Promise((resolve) => {
    // Zero must remain a real timer so cache reads return before refresh starts.
    const timer = Number.isFinite(delayMs) ? setTimeout(finish, delayMs) : undefined;
    timer?.unref?.();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      if (state) {
        state.resume = undefined;
      }
      resolve();
    }
    if (state) {
      state.resume = finish;
    }
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) {
      finish();
    }
  });
}
