import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import type { SqliteWalCheckpointSnapshot } from "./sqlite-wal-checkpoint.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";
import { createOwnedWorkerTaskPool } from "./worker-task-pool.js";

export type WalTick = {
  identity: DatabasePathIdentity;
  checkpoint?: SqliteWalCheckpointSnapshot;
  emergency: boolean;
};

export type WalTickResult = {
  checkpoint: SqliteWalCheckpointSnapshot;
  elapsedMs: number;
  truncateDeferred: boolean;
};

function createTickPool() {
  return createOwnedWorkerTaskPool<WalTick, WalTickResult>(
    { workerUrl: resolveRuntimeProcessEntrypointUrl("sqliteWalTick"), maxWorkers: 1 },
    { dedicated: true },
  );
}

export function runWalTick(input: WalTick) {
  const state = resolveGlobalSingleton<{ pool?: ReturnType<typeof createTickPool> }>(
    Symbol.for("openclaw.sqliteWalTick"),
    () => ({}),
    async (owner) => owner.pool?.close(),
  );
  if (!state.pool || state.pool.isClosed) {
    state.pool = createTickPool();
  }
  return state.pool.run(input, {});
}
