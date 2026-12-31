import { normalizeAgentId } from "../../routing/session-key.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { eligibleRetirementTime, retiredJobRetentionMs } from "../retired-jobs.js";
import { sweepCronRunSessions } from "../session-reaper.js";
import { hasActiveCronRun } from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { captureCronSchedulerSnapshot } from "./scheduler-config.js";
import { emit, type CronServiceState } from "./state.js";
import { captureCronJobMutationSource, ensureLoaded, persistCronJobMutation } from "./store.js";

async function expireRetiredJobs(state: CronServiceState) {
  await ensureLoaded(state);
  const nowMs = state.deps.nowMs();
  const retentionMs = retiredJobRetentionMs(state.deps.cronConfig?.retiredJobRetention);
  if (retentionMs === undefined) {
    return;
  }
  const retiredThroughMs = nowMs - retentionMs;
  const candidates = state.store?.jobs.filter((job) => {
    const retiredAtMs = eligibleRetirementTime(job);
    return retiredAtMs !== undefined && retiredAtMs <= retiredThroughMs && !hasActiveCronRun(job);
  });
  if (!candidates?.length) {
    return;
  }
  await locked(state, async () => {
    if (state.stopped || state.schedulingPaused) {
      return;
    }
    await persistCronJobMutation({
      state,
      source: captureCronJobMutationSource(state),
      method: "cron.remove",
      jobMutation: { kind: "remove", ids: candidates.map((job) => job.id), retiredThroughMs },
      jobMutationSnapshot: { nowMs, scheduler: await captureCronSchedulerSnapshot(state) },
      afterPublish: () => {
        const remaining = new Set(state.store?.jobs.map((job) => job.id));
        for (const job of candidates) {
          if (!remaining.has(job.id)) {
            emit(state, { jobId: job.id, action: "removed", job });
          }
        }
      },
    });
  });
}

export async function runCronSchedulerMaintenance(state: CronServiceState): Promise<void> {
  try {
    if (state.deps.resolveSessionStorePath || state.deps.sessionStorePath) {
      if (!state.store) {
        try {
          await ensureLoaded(state);
        } catch (err) {
          state.deps.log.warn({ err: String(err) }, "cron: session reaper inventory unavailable");
        }
      }
      const configuredDefaultAgentId = (
        state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId
      )?.trim();
      const defaultAgentId = configuredDefaultAgentId
        ? normalizeAgentId(configuredDefaultAgentId)
        : undefined;
      const reaperAgentIds = new Set(
        ((await state.deps.resolveSessionStoreAgentIds?.()) ?? []).map(normalizeAgentId),
      );
      for (const job of state.store?.jobs ?? []) {
        const agentId = tryResolveCronJobEffectiveAgentId(job, defaultAgentId);
        if (agentId) {
          reaperAgentIds.add(agentId);
        }
      }
      if (defaultAgentId) {
        reaperAgentIds.add(defaultAgentId);
      }
      const nowMs = state.deps.nowMs();
      for (const agentId of reaperAgentIds) {
        const storePath = state.deps.resolveSessionStorePath
          ? state.deps.resolveSessionStorePath(agentId)
          : state.deps.sessionStorePath;
        if (!storePath) {
          continue;
        }
        try {
          await sweepCronRunSessions({
            agentId,
            cronConfig: state.deps.cronConfig,
            sessionStorePath: storePath,
            isAgentAvailable: state.deps.isAgentAvailable,
            nowMs,
            log: state.deps.log,
          });
        } catch (err) {
          state.deps.log.warn({ err: String(err), storePath }, "cron: session reaper sweep failed");
        }
      }
    }
  } catch (err) {
    state.deps.log.warn({ err: String(err) }, "cron: session reaper preparation failed");
  }
  try {
    await expireRetiredJobs(state);
  } catch (err) {
    state.deps.log.warn({ err: String(err) }, "cron: retired automation cleanup failed");
  }
}
