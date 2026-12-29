import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { waitForActiveCronJobs } from "../cron/active-jobs.js";
import {
  CronJobConfigRevisionConflictError,
  resolveCronJobConfigRevision,
} from "../cron/config-revision.js";
import type { CronService } from "../cron/service.js";
import {
  abortActiveCronTaskRuns,
  waitForActiveCronTaskRuns,
} from "../cron/service/active-run-cancellation.js";
import type { CronJob } from "../cron/types.js";
import type { getChildLogger } from "../logging.js";
import { type createCronStreamWatchers, resolveStreamStopReason } from "./cron-stream-watchers.js";
import { measureGatewayCloseStep } from "./restart-trace.js";

const getCronActiveRunShutdownDrainMs = () =>
  resolveTimeoutMs("gateway.cron-active-run-shutdown-drain", 10_000);

export async function drainGatewayCron(params: {
  settlements: readonly Promise<unknown>[];
  logger: Pick<ReturnType<typeof getChildLogger>, "warn">;
}): Promise<void> {
  const abortedRuns = abortActiveCronTaskRuns();
  const [activeRunDrain, activeJobDrain, settlements] = await Promise.all([
    measureGatewayCloseStep("restart.close.cron-active-runs", () =>
      waitForActiveCronTaskRuns(getCronActiveRunShutdownDrainMs()),
    ),
    measureGatewayCloseStep("restart.close.cron-active-jobs", () =>
      waitForActiveCronJobs(getCronActiveRunShutdownDrainMs()),
    ),
    Promise.allSettled(
      params.settlements.map((settlement, index) =>
        measureGatewayCloseStep(`restart.close.cron-settlement-${index}`, () => settlement),
      ),
    ),
  ]);
  if (!activeRunDrain.drained || !activeJobDrain.drained) {
    params.logger.warn(
      { abortedRuns, activeRuns: activeRunDrain.active, activeJobs: activeJobDrain.active },
      "cron: active runs did not drain before shutdown timeout",
    );
  }
  for (const settlement of settlements) {
    if (settlement.status === "rejected") {
      throw settlement.reason;
    }
  }
}

async function settleCronStreamStopAfterCommit(params: {
  jobId: string;
  stop: Promise<void> | undefined;
  logger: Pick<ReturnType<typeof getChildLogger>, "warn">;
}): Promise<void> {
  try {
    await params.stop;
  } catch (error) {
    params.logger.warn(
      { jobId: params.jobId, err: String(error) },
      "cron-stream: source teardown failed after committed update",
    );
  }
}

export function withObservedCronStreamState<T extends CronJob>(
  cron: Pick<CronService, "getJob">,
  job: T,
): T {
  if (job.schedule.kind !== "stream") {
    return job;
  }
  const current = cron.getJob(job.id);
  const matches =
    current &&
    current.state.streamSourceIdentity === job.state.streamSourceIdentity &&
    resolveCronJobConfigRevision(current) === resolveCronJobConfigRevision(job);
  return {
    ...job,
    state: matches
      ? { ...current.state }
      : { ...job.state, streamStatus: undefined, streamError: undefined },
  };
}

export function bindCronStreamUpdate({
  cron,
  streamWatchers,
  reconcile,
  cancelDisabledExitWatcher,
  logger,
}: {
  cron: CronService;
  streamWatchers: Pick<ReturnType<typeof createCronStreamWatchers>, "stop">;
  reconcile: (jobId: string) => Promise<void>;
  cancelDisabledExitWatcher: (
    job: CronJob,
    precondition?: Parameters<CronService["updateWithPrecondition"]>[2],
  ) => void;
  logger: Pick<ReturnType<typeof getChildLogger>, "warn">;
}) {
  const queueStreamStopAfterCommit = (previous: CronJob | undefined, current: CronJob) => {
    if (
      previous?.schedule.kind !== "stream" ||
      cron.getJob(current.id)?.state.streamSourceIdentity !== current.state.streamSourceIdentity ||
      (current.schedule.kind === "stream" &&
        current.state.streamSourceIdentity === previous.state.streamSourceIdentity)
    ) {
      return undefined;
    }
    return streamWatchers?.stop(
      current.id,
      resolveStreamStopReason(current) ?? "schedule-update",
      current,
    );
  };
  const updateCronWithPrecondition = cron.updateWithPrecondition.bind(cron);
  return async (
    jobId: string,
    patch: Parameters<CronService["update"]>[1],
    opts?: Parameters<CronService["update"]>[2],
    precondition?: Parameters<CronService["updateWithPrecondition"]>[2],
  ) => {
    let previous: CronJob | undefined;
    const result = await updateCronWithPrecondition(
      jobId,
      patch,
      (current, nowMs) => {
        previous = current;
        return precondition?.(current, nowMs);
      },
      opts,
    );
    if (patch.enabled === false) {
      cancelDisabledExitWatcher(result, precondition);
    }
    await settleCronStreamStopAfterCommit({
      jobId,
      stop: queueStreamStopAfterCommit(previous, result),
      logger,
    });
    await reconcile(jobId);
    return withObservedCronStreamState(cron, result);
  };
}

export function bindCronStreamRemoval({
  cron,
  streamWatchers,
  reconcile,
}: {
  cron: CronService;
  streamWatchers: ReturnType<typeof createCronStreamWatchers>;
  reconcile: (jobId: string) => Promise<void>;
}): CronService["remove"] {
  const removeCron = cron.remove.bind(cron);
  return async (jobId, opts) => {
    opts?.commitGuard?.();
    const previous = cron.getJob(jobId);
    if (previous?.schedule.kind === "stream" && opts?.expectedConfigRevision !== undefined) {
      const actualConfigRevision = resolveCronJobConfigRevision(previous);
      if (actualConfigRevision !== opts.expectedConfigRevision) {
        throw new CronJobConfigRevisionConflictError(
          opts.expectedConfigRevision,
          actualConfigRevision,
        );
      }
    }
    try {
      if (previous?.schedule.kind === "stream") {
        await streamWatchers?.stop(jobId, "removed", previous);
      }
      const result = await removeCron(jobId, opts);
      if (!result.removed) {
        await reconcile(jobId);
      }
      return result;
    } catch (error) {
      await reconcile(jobId);
      throw error;
    }
  };
}
