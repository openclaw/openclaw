import type { CronStoredJob } from "./types.js";

export type CronOwnerAccess = {
  /** Undefined when the job has no recorded owner to check. */
  assert: (job: CronStoredJob) => Promise<void> | undefined;
  pause: (job: CronStoredJob) => Promise<void>;
};
