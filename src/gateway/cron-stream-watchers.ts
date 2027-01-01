import { resolveCronTriggerMinIntervalMs } from "../config/cron-limits.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { describeCronHostExecutionRestriction } from "../cron/service/state.js";
import { assertCanonicalCronDeliveryMode } from "../cron/store/delivery-codec.js";
import { cronStreamScheduleKey } from "../cron/stream-schedule.js";
import type { CronStoredJob } from "../cron/types.js";
import { getSpawnBroker } from "../process/spawn-broker/context.js";
import {
  CronStreamJobOwner,
  isCronStreamJob,
  type CronStreamOwnerParams,
  type CronStreamOwnerSnapshot,
  type CronStreamStopReason,
} from "./cron-stream-job-owner.js";
import type { CronStreamJob } from "./cron-stream-output.js";
import { isOwnerStop } from "./cron-stream-source-authority.js";

export type { CronStreamFireDisposition } from "./cron-stream-output.js";

type CronStreamWatchers = {
  reconcile: (jobs: CronStoredJob[], enabled: boolean, triggersEnabled?: boolean) => Promise<void>;
  resume: () => void;
  start: (job: CronStoredJob) => Promise<void>;
  stop: (jobId: string, reason: CronStreamStopReason, job?: CronStoredJob) => Promise<void>;
  stopAll: (reason: CronStreamStopReason) => Promise<void>;
  activeJobIds: () => string[];
  inspect: (jobId: string) => CronStreamOwnerSnapshot | undefined;
};

export function resolveStreamStopReason(
  job: CronStoredJob,
  cronEnabled = true,
  triggersEnabled = true,
): CronStreamStopReason | undefined {
  if (!triggersEnabled) {
    return "trust-disabled";
  }
  if (!cronEnabled) {
    return "cron-disabled";
  }
  if (!isCronStreamJob(job)) {
    return "schedule-update";
  }
  if (!job.enabled) {
    return "disabled";
  }
  return job.state.streamRestartExhausted ? "restart-exhausted" : undefined;
}

export function createCronStreamWatchers({
  hostExecutionDisabled,
  ...params
}: Omit<CronStreamOwnerParams, "minIntervalMs"> & {
  hostExecutionDisabled?: boolean;
  minIntervalMs?: number;
}): CronStreamWatchers {
  const spawnBroker = getSpawnBroker();
  const owners = new Map<string, CronStreamJobOwner>();
  let stopped = false;

  const ownerParams: CronStreamOwnerParams = {
    ...params,
    minIntervalMs: params.minIntervalMs ?? resolveCronTriggerMinIntervalMs(),
  };

  const createOwner = (job: CronStreamJob): CronStreamJobOwner => {
    const owner = new CronStreamJobOwner(job, ownerParams, spawnBroker);
    owners.set(job.id, owner);
    return owner;
  };

  const getOrCreateOwner = async (job: CronStreamJob): Promise<CronStreamJobOwner | undefined> => {
    while (true) {
      if (stopped) {
        return undefined;
      }
      const existing = owners.get(job.id);
      if (existing?.acceptsStart()) {
        return existing;
      }
      if (!existing) {
        return createOwner(job);
      }
      await existing.stop("schedule-update");
      if (stopped) {
        return undefined;
      }
      if (owners.get(job.id) === existing) {
        owners.delete(job.id);
      }
    }
  };

  const stop = async (
    jobId: string,
    reason: CronStreamStopReason,
    job?: CronStoredJob,
  ): Promise<void> => {
    const streamJob = job && isCronStreamJob(job) ? job : undefined;
    const owner =
      owners.get(jobId) ?? (reason !== "removed" && streamJob ? createOwner(streamJob) : undefined);
    if (!owner) {
      return;
    }
    await owner.stop(reason, streamJob);
    if (reason === "removed" && owners.get(jobId) === owner) {
      owners.delete(jobId);
    }
  };

  const start = async (job: CronStoredJob): Promise<void> => {
    if (stopped) {
      return;
    }
    if (!isCronStreamJob(job)) {
      await stop(job.id, "schedule-update");
      return;
    }
    if (describeCronHostExecutionRestriction(job, hostExecutionDisabled)) {
      await stop(job.id, "host-execution-disabled", job);
      return;
    }
    try {
      assertCanonicalCronDeliveryMode(job.delivery);
      resolveCronJobEffectiveAgentId(job, params.getDefaultAgentId?.());
    } catch (error) {
      if (owners.has(job.id)) {
        await stop(job.id, "disabled", job);
      }
      throw error;
    }
    const owner = await getOrCreateOwner(job);
    if (!owner || stopped) {
      return;
    }
    await owner.start(job);
  };

  const stopOwnerLogged = async (
    owner: CronStreamJobOwner,
    reason: CronStreamStopReason,
    job?: CronStreamJob,
  ): Promise<boolean> => {
    try {
      await owner.stop(reason, job);
      return true;
    } catch (error) {
      params.logger.warn(
        { jobId: owner.id, reason, err: String(error) },
        "cron-stream: owner stop failed",
      );
      return false;
    }
  };

  const stopAll = async (reason: CronStreamStopReason): Promise<void> => {
    if (reason === "shutdown") {
      stopped = true;
    }
    const settled = await Promise.allSettled(
      Array.from(owners.values(), (owner) => owner.stop(reason)),
    );
    const failures = settled
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "stream owner stops failed");
    }
  };

  const reconcile = async (
    jobs: CronStoredJob[],
    enabled: boolean,
    triggersEnabled = enabled,
  ): Promise<void> => {
    if (stopped) {
      return;
    }
    const streamJobs = jobs.filter(isCronStreamJob);
    const wantedIds = new Set(streamJobs.map((job) => job.id));
    for (const [jobId, owner] of owners.entries()) {
      if (wantedIds.has(jobId)) {
        continue;
      }
      if (stopped) {
        return;
      }
      if (await stopOwnerLogged(owner, "removed")) {
        if (owners.get(jobId) === owner) {
          owners.delete(jobId);
        }
      }
    }

    for (const job of streamJobs) {
      const stale = !owners.has(job.id) && isOwnerStop(job.state.streamError);
      try {
        const owner = await getOrCreateOwner(job);
        if (!owner || stopped) {
          return;
        }
        if (
          stale &&
          resolveStreamStopReason(job, enabled, triggersEnabled) === "restart-exhausted"
        ) {
          const patch = { streamConsecutiveFailures: 0, streamRestartExhausted: undefined };
          const key = cronStreamScheduleKey(job.schedule, job.streamSandbox);
          try {
            await params.updateState(job.id, patch, key, owner.snapshot().sourceIdentity);
          } catch (error) {
            owners.delete(job.id);
            throw error;
          }
          Object.assign(job.state, patch);
        }
        const stopReason = resolveStreamStopReason(job, enabled, triggersEnabled);
        if (stopReason) {
          await stopOwnerLogged(owner, stopReason, job);
          continue;
        }
        await start(job);
      } catch (error) {
        params.logger.warn(
          { jobId: job.id, err: String(error) },
          "cron-stream: reconcile start failed",
        );
      }
    }
  };

  return {
    reconcile,
    resume: () => {
      stopped = false;
    },
    start,
    stop,
    stopAll,
    activeJobIds: () =>
      Array.from(owners.values())
        .filter((owner) => {
          const state = owner.snapshot().state;
          return (
            state === "starting" ||
            state === "running" ||
            state === "stopping" ||
            state === "backoff"
          );
        })
        .map((owner) => owner.id),
    inspect: (jobId) => owners.get(jobId)?.snapshot(),
  };
}
