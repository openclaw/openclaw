import { workerData } from "node:worker_threads";
import { serveSqliteWalCheckpointer } from "./sqlite-wal-checkpointer-server.js";

// SAFETY: ensureSqliteWalCheckpointer spawns this worker with exactly this workerData.
const { slot } = workerData as { slot: SharedArrayBuffer };
serveSqliteWalCheckpointer(new Int32Array(slot));
