import { formatErrorMessage } from "../../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import {
  buildScheduledParentPauseNotice,
  type ScheduledOccurrence,
  unadmittedScheduledOccurrence,
} from "../scheduled-occurrence.js";
import type { CronJobExecutionResult, CronStoredJob } from "../types.js";
import type { CronServiceState } from "./state.js";

export async function admitCronOccurrence(
  state: CronServiceState,
  job: CronStoredJob,
  agentId: string | undefined,
): Promise<ScheduledOccurrence> {
  if (!agentId) {
    return unadmittedScheduledOccurrence(
      "automation has no effective agent. Choose an agent for this automation.",
    );
  }
  if (!state.deps.admitScheduledOccurrence) {
    return unadmittedScheduledOccurrence("occurrence admission is not configured");
  }
  return await state.deps.admitScheduledOccurrence({ job });
}

export async function refuseGuestOccurrence(
  occurrence: ScheduledOccurrence,
  agentId: string,
): Promise<CronJobExecutionResult | undefined> {
  try {
    (await occurrence.admitGuest?.(agentId))?.release();
    return undefined;
  } catch (error) {
    return {
      status: "error",
      error: formatErrorMessage(error),
      executionStarted: false,
      errorClassification: {
        kind: isOperatorAuthorityUnavailable(error) ? "transient-preflight" : "permanent",
      },
    };
  }
}

export function resolvePausedOccurrence(
  job: CronStoredJob,
  occurrence: ScheduledOccurrence,
): CronJobExecutionResult | undefined {
  if (!occurrence.pause || job.payload.kind === "command") {
    return undefined;
  }
  return {
    status: "skipped",
    error: buildScheduledParentPauseNotice({ job, pause: occurrence.pause }),
    parentUnavailable: occurrence.pause,
    executionStarted: false,
    delivered: false,
    deliveryAttempted: false,
  };
}
