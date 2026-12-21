import { workerData } from "node:worker_threads";
import { serveSqliteWalCheckpointer } from "./sqlite-wal-checkpointer-server.js";

const { slot, generation } = workerData as { slot: SharedArrayBuffer; generation: number };
serveSqliteWalCheckpointer(new Int32Array(slot), generation);
