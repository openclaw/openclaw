import { randomUUID } from "node:crypto";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { cronStreamScheduleKey } from "./stream-schedule.js";
import type { CronJob, CronSchedule, CronStoredJob } from "./types.js";

export function isCronEventSchedule(
  value: unknown,
): value is Extract<CronJob["schedule"], { kind: "event" }> {
  return (
    isRecord(value) &&
    value.kind === "event" &&
    typeof value.source === "string" &&
    /^[a-z0-9][a-z0-9._-]*$/.test(value.source) &&
    isRecord(value.options)
  );
}

export function isWatchSchedule(job: Partial<Pick<CronJob, "schedule" | "trigger">>): boolean {
  return job.schedule?.kind === "event" || job.schedule?.kind === "stream" || Boolean(job.trigger);
}

export function isTemporaryWatch(
  job: Partial<Pick<CronJob, "schedule" | "trigger" | "deleteAfterRun">>,
): boolean {
  return job.deleteAfterRun === true && isWatchSchedule(job);
}

export function createCronSourceIdentity(): string {
  return randomUUID();
}

function cronSourceScheduleKey(
  schedule: CronSchedule,
  streamSandbox?: CronStoredJob["streamSandbox"],
  streamOperatorSource?: CronStoredJob["streamOperatorSource"],
): string | undefined {
  if (schedule.kind === "stream") {
    return cronStreamScheduleKey(schedule, streamSandbox, streamOperatorSource);
  }
  if (schedule.kind === "event") {
    return stableStringify({
      kind: schedule.kind,
      source: schedule.source,
      options: schedule.options,
    });
  }
  return undefined;
}

export function cronSourceIdentity(job: Pick<CronJob, "schedule" | "state">): string | undefined {
  return job.schedule.kind === "stream"
    ? job.state.streamSourceIdentity
    : job.schedule.kind === "event"
      ? job.state.sourceIdentity
      : undefined;
}

export function setCronSourceIdentity(
  job: Pick<CronJob, "schedule" | "state">,
  identity: string | undefined,
): void {
  job.state.streamSourceIdentity = job.schedule.kind === "stream" ? identity : undefined;
  job.state.sourceIdentity = job.schedule.kind === "event" ? identity : undefined;
}

export function ownsCronSource(job: CronStoredJob, scheduleKey: string, identity: string): boolean {
  return (
    cronSourceScheduleKey(job.schedule, job.streamSandbox, job.streamOperatorSource) ===
      scheduleKey && cronSourceIdentity(job) === identity
  );
}

export function reconcileCronSourceIdentity(
  previous: CronStoredJob,
  next: CronStoredJob,
  streamRestartExhaustedRequested = false,
): void {
  const key = cronSourceScheduleKey(next.schedule, next.streamSandbox, next.streamOperatorSource);
  if (key === undefined) {
    setCronSourceIdentity(next, undefined);
    return;
  }
  const identity = cronSourceIdentity(previous);
  const changed =
    cronSourceScheduleKey(
      previous.schedule,
      previous.streamSandbox,
      previous.streamOperatorSource,
    ) !== key ||
    isTemporaryWatch(previous) !== isTemporaryWatch(next) ||
    (previous.enabled ?? true) !== (next.enabled ?? true) ||
    Boolean(previous.state.autoDisabled) !== Boolean(next.state.autoDisabled) ||
    (next.schedule.kind === "stream" &&
      ((previous.state.streamRestartExhausted === true &&
        next.state.streamRestartExhausted !== true) ||
        (streamRestartExhaustedRequested && next.state.streamRestartExhausted === true)));
  setCronSourceIdentity(next, changed || !identity ? createCronSourceIdentity() : identity);
}
