import type {
  CronJobMutation,
  CronReauthorization,
  CronReauthorizationResult,
} from "../store/job-mutations.types.js";
import { locked } from "./locked.js";
import { refreshCronScheduler } from "./scheduler-actor.js";
import { captureCronSchedulerSnapshot } from "./scheduler-config.js";
import { describeCronHostExecutionRestriction, emit, type CronServiceState } from "./state.js";
import {
  captureCronJobMutationSource,
  ensureLoadedForOperation,
  persistCronJobMutation,
  prepareCronJobMutation,
} from "./store.js";

export async function reauthorizeOpenClawIdJobs(
  state: CronServiceState,
  reviewed: CronReauthorization[],
  assertCurrent: () => void,
): Promise<CronReauthorizationResult> {
  const jobs = structuredClone(reviewed);
  return locked(state, async () => {
    const source = captureCronJobMutationSource(state);
    const check = () => {
      if (state.stopped) {
        throw new Error("The automation scheduler has stopped.");
      }
      assertCurrent();
    };
    check();
    await ensureLoadedForOperation(state);
    const current = new Map(state.store?.jobs.map((job) => [job.id, job]));
    const result: CronReauthorizationResult = { restored: [], skipped: [] };
    const accepted = jobs.filter(({ id }) => {
      const job = current.get(id);
      if (job && describeCronHostExecutionRestriction(job, state.deps.hostExecutionDisabled)) {
        result.skipped.push({ id, reason: "approval-required" });
        return false;
      }
      return true;
    });
    if (accepted.length === 0) {
      return result;
    }
    const jobMutation: CronJobMutation = { kind: "reauthorize-openclaw-id", jobs: accepted };
    const jobMutationSnapshot = {
      nowMs: state.deps.nowMs(),
      scheduler: await captureCronSchedulerSnapshot(state, undefined, source),
    };
    await prepareCronJobMutation(state, source, jobMutation, jobMutationSnapshot);
    await persistCronJobMutation({
      state,
      source,
      method: "cron.update",
      assertCurrent: check,
      jobMutation,
      jobMutationSnapshot,
      afterPublish(outcome) {
        if (!outcome) {
          throw new Error("Missing automation reauthorization result.");
        }
        result.restored = outcome.restored;
        result.skipped.push(...outcome.skipped);
        const changed = new Set(result.restored.map(({ id }) => id));
        for (const job of state.store!.jobs) {
          if (changed.has(job.id)) {
            emit(state, {
              jobId: job.id,
              action: "updated",
              job,
              nextRunAtMs: job.state.nextRunAtMs,
            });
          }
        }
        refreshCronScheduler(state);
      },
    });
    return result;
  });
}
