import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import type { CronJob } from "../types.js";

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;

const AGENT_TURN_SAFETY_TIMEOUT_MS = 60 * 60_000;

export function resolveCronJobTimeoutMs(job: CronJob): number | undefined {
  if (job.state.restartResume?.phase === "running") {
    return job.state.restartResume.remainingTimeoutMs;
  }
  const configuredTimeoutMs =
    (job.payload.kind === "agentTurn" ||
      job.payload.kind === "command" ||
      job.payload.kind === "script") &&
    typeof job.payload.timeoutSeconds === "number"
      ? (finiteSecondsToTimerSafeMilliseconds(job.payload.timeoutSeconds) ?? 0)
      : undefined;
  if (configuredTimeoutMs === undefined) {
    return job.payload.kind === "agentTurn" ? AGENT_TURN_SAFETY_TIMEOUT_MS : DEFAULT_JOB_TIMEOUT_MS;
  }
  return configuredTimeoutMs <= 0 ? undefined : configuredTimeoutMs;
}
