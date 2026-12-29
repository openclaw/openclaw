import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { CronJobConfigRevisionConflictError } from "../../cron/config-revision.js";
import type { CronJobsStoreChangedError } from "../../cron/store/save-error.js";
import type { RespondFn } from "./types.js";

export function respondCronJobConfigRevisionConflict(
  respond: RespondFn,
  error: CronJobConfigRevisionConflictError | CronJobsStoreChangedError,
): void {
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      "cron job definition no longer matches the loaded version; review the latest version before retrying",
      {
        details: {
          code: "CRON_JOB_CHANGED",
          ...(error instanceof CronJobConfigRevisionConflictError
            ? {
                expectedConfigRevision: error.expectedConfigRevision,
                actualConfigRevision: error.actualConfigRevision,
              }
            : {}),
        },
      },
    ),
  );
}
