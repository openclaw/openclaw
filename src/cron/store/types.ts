import type { QuarantinedCronConfigJob } from "../types-shared.js";
import type { CronStoreFile } from "../types.js";

type CronConfigJobRuntimeEntry = {
  updatedAtMs?: number;
  scheduleIdentity?: string;
  state?: Record<string, unknown>;
};

export type LoadedCronStore = {
  store: CronStoreFile;
  configJobs: Array<Record<string, unknown>>;
  configJobIndexes: number[];
  configJobRuntimeEntries: CronConfigJobRuntimeEntry[];
  invalidConfigRows: QuarantinedCronConfigJob[];
  jobsFingerprint?: string;
  runtimeFingerprint?: string;
};
