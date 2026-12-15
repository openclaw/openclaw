import type { FileLockOptions } from "openclaw/plugin-sdk/file-lock";

export const MATRIX_IDB_PERSIST_INTERVAL_MS = 60_000;

export const MATRIX_IDB_SNAPSHOT_LOCK_OPTIONS: FileLockOptions = {
  retries: { retries: 18, factor: 2, minTimeout: 50, maxTimeout: 5_000, randomize: true },
  stale: 5 * 60_000,
};
