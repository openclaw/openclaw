import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import type { CronConfig } from "../../config/types.cron.js";
import {
  isScheduledBackupCommand,
  resolveScheduledBackupTimeoutSeconds,
} from "../backup-command.js";
import { resolveCronScriptTimeoutMs } from "../script-payload.js";
import type { CronJob } from "../types.js";

export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;

const AGENT_TURN_SAFETY_TIMEOUT_MS = 60 * 60_000;

export function resolveCronJobTimeoutMs(job: CronJob, config?: CronConfig): number | undefined {
  if (job.state.restartResume?.phase === "running") {
    return job.state.restartResume.remainingTimeoutMs;
  }
  if (job.payload.kind === "script") {
    return resolveCronScriptTimeoutMs(job.payload.timeoutSeconds);
  }
  if (
    (job.payload.kind === "agentTurn" || job.payload.kind === "command") &&
    typeof job.payload.timeoutSeconds === "number"
  ) {
    return finiteSecondsToTimerSafeMilliseconds(job.payload.timeoutSeconds);
  }
  if (isScheduledBackupCommand(job)) {
    return finiteSecondsToTimerSafeMilliseconds(resolveScheduledBackupTimeoutSeconds());
  }
  if (job.payload.kind === "agentTurn") {
    return config?.agentTurnTimeoutMs ?? AGENT_TURN_SAFETY_TIMEOUT_MS;
  }
  return config?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
}
