import { hashCronJobConfigRevision } from "./definition-hash.js";
import { projectCronJobThroughStorageCodec } from "./store/row-codec.js";
import type { CronStoredJob } from "./types.js";

export class CronJobConfigRevisionConflictError extends Error {
  constructor(
    readonly expectedConfigRevision: string,
    readonly actualConfigRevision: string,
  ) {
    super("cron job definition no longer matches the loaded version");
    this.name = "CronJobConfigRevisionConflictError";
  }
}

export function resolveCronJobConfigRevision(job: CronStoredJob): string {
  const projected = projectCronJobThroughStorageCodec({ ...job, updatedAtMs: 0, state: {} });
  return hashCronJobConfigRevision(projected);
}

export type CronJobConfigRevisionResult = string | Error;

export function captureCronJobConfigRevision(job: CronStoredJob): CronJobConfigRevisionResult {
  try {
    return resolveCronJobConfigRevision(job);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
