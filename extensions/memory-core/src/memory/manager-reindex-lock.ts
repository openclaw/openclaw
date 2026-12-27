import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveUserPath } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

export type MemoryReindexLockHandle = { release: () => Promise<void> };

const builds = resolveGlobalMap<string, Promise<void>>(
  Symbol.for("openclaw.memoryCore.reindexBuilds"),
);
function createMemoryReindexBusyError(lockPath: string): Error & { code: string } {
  return Object.assign(
    new Error(`Memory reindex lock is held at ${lockPath}; another reindex is active.`),
    { code: "SQLITE_BUSY" },
  );
}

export async function waitForMemoryReindexLock(
  dbPath: string,
  options: { waitForActive?: boolean; cfg?: OpenClawConfig } = {},
): Promise<MemoryReindexLockHandle> {
  const lockPath = `${dbPath}.reindex-lock.sqlite`;
  const entered = createDeferred();
  const released = createDeferred();
  const completed = enqueueKeyedTask({
    tails: builds,
    key: resolveUserPath(dbPath),
    task: async () => {
      entered.resolve();
      await released.promise;
    },
  });
  const timeout = options.waitForActive
    ? undefined
    : AbortSignal.timeout(resolveTimeoutMs("plugin.memory-core.reindex-lock", 2_000, options.cfg));
  try {
    if (timeout) {
      await racePromiseWithAbortSignal(entered.promise, timeout);
    } else {
      await entered.promise;
    }
    return {
      release: async () => {
        released.resolve();
        await completed;
      },
    };
  } catch (error) {
    released.resolve();
    if (timeout?.aborted) {
      throw createMemoryReindexBusyError(lockPath);
    }
    throw error;
  }
}
