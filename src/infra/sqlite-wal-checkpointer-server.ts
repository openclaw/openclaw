import type { DatabaseSync } from "node:sqlite";
import {
  BroadcastChannel,
  isMainThread,
  setEnvironmentData,
  type Worker,
} from "node:worker_threads";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { formatErrorMessage } from "./errors.js";
import { resolveNodeCompileCacheEnv } from "./node-compile-cache-env.js";
import { openPrivateNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import {
  readSqliteWalCheckpointerSlot,
  SQLITE_WAL_CHECKPOINTER_CHANNEL,
  SQLITE_WAL_CHECKPOINTER_SLOT,
  type SqliteWalCheckpointerMessage,
} from "./sqlite-wal-checkpointer.js";
import type { SqliteWalPeriodicResult } from "./sqlite-wal-write-admission.js";
import { configureSqliteWalMaintenance, type SqliteWalMaintenance } from "./sqlite-wal.js";
import { assertExistingDatabaseIdentity } from "./sqlite-worker-identity.js";
import { createCpuTrackedWorker } from "./worker-cpu.js";

const log = createSubsystemLogger("infra/sqlite-wal-checkpointer");

// A writer that dies without releasing (a retired carrier) leaves at most this much idle time.
const IDLE_CONNECTION_MS = 60_000;
const STARTUP_RETRY_MS = 60_000;

/** Serves checkpoint-only requests on this thread until the returned stop runs. */
export function serveSqliteWalCheckpointer(slot: Int32Array, generation: number): () => void {
  const connections = new Map<
    string,
    {
      db: DatabaseSync;
      maintenance: SqliteWalMaintenance;
      identity: string;
      idle?: ReturnType<typeof setTimeout>;
    }
  >();
  const release = (path: string) => {
    const entry = connections.get(path);
    connections.delete(path);
    if (entry) {
      clearTimeout(entry.idle);
      // stop() only cancels this connection's (empty) schedule; close() would checkpoint.
      void entry.maintenance.stop();
      entry.db.close();
    }
  };
  const checkpoint = (
    message: Extract<SqliteWalCheckpointerMessage, { type: "checkpoint" }>,
  ): SqliteWalPeriodicResult | undefined => {
    try {
      const identity = `${message.key}:${message.birthtime ?? ""}`;
      let entry = connections.get(message.path);
      if (entry && entry.identity !== identity) {
        release(message.path);
        entry = undefined;
      }
      if (!entry) {
        assertExistingDatabaseIdentity(message.path, message.key, message.birthtime);
        // sqlite-allow-raw -- Checkpoint-only connection inside the writer's custody; no rows.
        const db = openPrivateNodeSqliteDatabase(resolveExistingSqliteFileUri(message.path));
        try {
          entry = {
            db,
            maintenance: configureSqliteWalMaintenance(db, {
              autoCheckpointPages: 0,
              checkpointIntervalMs: 0,
              databaseLabel: "sqlite-wal-checkpointer",
              databasePath: message.path,
            }),
            identity,
          };
        } catch (error) {
          db.close();
          throw error;
        }
        connections.set(message.path, entry);
      }
      clearTimeout(entry.idle);
      entry.idle = setTimeout(() => release(message.path), IDLE_CONNECTION_MS);
      entry.idle.unref();
      return entry.maintenance.maintainPeriodic?.(message.request);
    } catch (error) {
      log.warn("SQLite WAL checkpointer could not checkpoint a database", {
        databasePath: message.path,
        error: formatErrorMessage(error),
      });
      release(message.path);
      return undefined;
    }
  };
  const channel = new BroadcastChannel(SQLITE_WAL_CHECKPOINTER_CHANNEL);
  const post: (message: SqliteWalCheckpointerMessage) => void = channel.postMessage.bind(channel);
  channel.addEventListener("message", (event) => {
    const data = (event as MessageEvent<SqliteWalCheckpointerMessage>).data;
    if (data.type === "checkpoint") {
      const result = checkpoint(data);
      post({ type: "reply", id: data.id, to: data.from, result });
    } else if (data.type === "release") {
      release(data.path);
      post({ type: "reply", id: data.id, to: data.from });
    }
  });
  Atomics.store(slot, 0, generation);
  return () => {
    Atomics.compareExchange(slot, 0, generation, 0);
    channel.close();
    for (const path of connections.keys()) {
      release(path);
    }
  };
}

let checkpointer: { worker: Worker; generation: number } | undefined;
let nextGeneration = 0;

/** Publishes the slot before workers spawn; environment data is copied at spawn. */
export function publishSqliteWalCheckpointerSlot(): Int32Array | undefined {
  if (!isMainThread) {
    return undefined;
  }
  const existing = readSqliteWalCheckpointerSlot();
  if (existing) {
    return existing;
  }
  setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, new SharedArrayBuffer(4));
  return readSqliteWalCheckpointerSlot();
}

export function ensureSqliteWalCheckpointer(): void {
  const slot = publishSqliteWalCheckpointerSlot();
  if (!slot || checkpointer) {
    return;
  }
  const generation = ++nextGeneration;
  let worker: ReturnType<typeof createCpuTrackedWorker>;
  try {
    const url = resolveRuntimeProcessEntrypointUrl("sqliteWalCheckpointer");
    worker = createCpuTrackedWorker(url, {
      env: resolveNodeCompileCacheEnv(),
      execArgv: resolveRuntimeWorkerThreadExecArgv(url),
      workerData: { slot: slot.buffer, generation },
    });
  } catch (error) {
    // Writers keep working without a checkpointer; never fail the caller's open.
    log.warn("SQLite WAL checkpointer could not start; retrying in a minute", {
      error: formatErrorMessage(error),
    });
    setTimeout(ensureSqliteWalCheckpointer, STARTUP_RETRY_MS).unref();
    return;
  }
  worker.unref();
  checkpointer = { worker, generation };
  worker.on("error", (error) => {
    log.warn("SQLite WAL checkpointer failed", { error: formatErrorMessage(error) });
  });
  worker.once("exit", (exitCode) => {
    if (checkpointer?.worker === worker) {
      checkpointer = undefined;
    }
    // A serving checkpointer is replaced at once; a startup failure retries after a delay so it cannot spin.
    if (Atomics.compareExchange(slot, 0, generation, 0) === generation) {
      const channel = new BroadcastChannel(SQLITE_WAL_CHECKPOINTER_CHANNEL);
      const post: (message: SqliteWalCheckpointerMessage) => void =
        channel.postMessage.bind(channel);
      post({ type: "lost" });
      channel.close();
      log.warn("SQLite WAL checkpointer exited; starting a replacement", { exitCode });
      ensureSqliteWalCheckpointer();
    } else {
      log.warn("SQLite WAL checkpointer exited before serving; retrying in a minute", {
        exitCode,
      });
      setTimeout(ensureSqliteWalCheckpointer, STARTUP_RETRY_MS).unref();
    }
  });
}
