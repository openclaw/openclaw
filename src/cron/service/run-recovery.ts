import { writeConfigMachineStateAsync } from "../../state/config-machine-state-async.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { getCronJobsStoreRevision } from "../store.js";
import { listLiveCronRunReceiptIds } from "./run-queue.js";
import { emitInterruptedCronRun } from "./run-recovery-events.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import type { CronServiceState } from "./state.js";
import { noteLoadedCronStoreCommit, runPostPersistCronNotifications } from "./store.js";

export async function recoverCronRuns(state: CronServiceState): Promise<Set<string>> {
  const storeKey = state.deps.storeKey;
  const observedRevision = getCronJobsStoreRevision(storeKey);
  const outcome = await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
    type: "cron.recoverRuns",
    input: {
      storeKey,
      nowMs: state.deps.nowMs(),
      cronConfig: state.deps.cronConfig,
      defaultAgentId: state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
      liveReceiptIds: listLiveCronRunReceiptIds(state),
    },
  });
  applyCronRuntimeRowsToState(state, outcome.jobs, outcome.removedJobIds);
  noteLoadedCronStoreCommit(state, observedRevision);
  for (const { jobId, agentId, key } of outcome.proactiveNotices ?? []) {
    const text = `OpenClaw paused your built-in Proactive check after this update. It can use model tokens even when you send no messages. Do you want to turn it back on? In Automations, enable the check or run \`openclaw automations enable ${jobId}\`. Otherwise leave it off.`;
    try {
      const posted = await state.deps.enqueueSessionEvent?.(text, {
        jobId,
        agentId,
        noticeOnlyKey: `cron-proactive-opt-in:${jobId}`,
        skipRepairAfterPost: true,
      });
      if (!posted?.ok) {
        throw new Error(posted?.error ?? "Owner notice unavailable");
      }
      await writeConfigMachineStateAsync(key, "complete");
    } catch (error) {
      state.deps.log.warn(
        { jobId, err: String(error) },
        "Proactive check paused. Owner notice pending until next startup.",
      );
    }
  }
  for (const entry of outcome.logs) {
    state.deps.log[entry.level](entry.fields, entry.message);
  }
  for (const interrupted of outcome.interruptedRuns) {
    emitInterruptedCronRun(state, interrupted);
  }
  void runPostPersistCronNotifications(state, outcome.notifications).catch((error: unknown) => {
    state.deps.log.warn({ err: String(error) }, "cron: recovery notification dispatch failed");
  });
  return new Set(outcome.skipJobIds);
}
