import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureSqliteWorkerClosePolicy } from "./bun-sqlite-library.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import type { SqliteWalCheckpointSnapshot } from "./sqlite-wal-checkpoint.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";
import { createOwnedWorkerTaskPool } from "./worker-task-pool.js";

export type WalTick = {
  identity: DatabasePathIdentity;
  checkpoint?: SqliteWalCheckpointSnapshot;
};

export type WalTickResult = {
  checkpoint: SqliteWalCheckpointSnapshot;
  elapsedMs: number;
};

function createTickPool() {
  return createOwnedWorkerTaskPool<WalTick, WalTickResult>(
    { workerUrl: resolveRuntimeProcessEntrypointUrl("sqliteWalTick"), maxWorkers: 1 },
    { dedicated: true },
  );
}

export async function runWalTick(signal: AbortSignal, prepare: () => WalTick | undefined) {
  if (signal.aborted) {
    return undefined;
  }
  const state = resolveGlobalSingleton<{
    pool?: ReturnType<typeof createTickPool>;
    reusable: boolean;
  }>(
    Symbol.for("openclaw.sqliteWalTick"),
    () => ({ reusable: captureSqliteWorkerClosePolicy() }),
    async (owner) => owner.pool?.close(),
  );
  if (!state.pool || state.pool.isClosed) {
    state.pool = createTickPool();
  }
  const pending = new AbortController();
  const skipped = new Error("SQLite checkpoint no longer scheduled");
  const cancel = () => pending.abort(skipped);
  signal.addEventListener("abort", cancel, { once: true });
  const task = state.pool.runTask(
    () => {
      signal.removeEventListener("abort", cancel);
      const input = prepare();
      if (!input) {
        throw skipped;
      }
      return input;
    },
    { signal: pending.signal },
  );
  let reuse = false;
  try {
    const result = await task.result;
    reuse = state.reusable;
    return result;
  } catch (error) {
    if (error === skipped) {
      return undefined;
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    await task.close(reuse ? undefined : { retire: true });
  }
}
