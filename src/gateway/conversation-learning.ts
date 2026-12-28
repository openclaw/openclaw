import { keepsLearning } from "../agents/knowledge-scribe-scope.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { tryCronScheduleIdentity } from "../cron/schedule-identity.js";
import type { CronService } from "../cron/service.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getCommandLaneSnapshot } from "../process/command-queue.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { isCronSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { onInternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";

export function watchConversationLearning(cron: CronService, scheduler: GatewayScheduler) {
  const scope = scheduler.scope();
  const wake = (id: string, identity: string | undefined, agent: string, delayMs = 15_000) => {
    if (scope.signal.aborted || !identity) {
      return;
    }
    scope.schedule({
      id: `knowledge:${id}`,
      delayMs,
      mode: "earliest",
      run: async () => {
        const job = cron.getJob(id);
        if (
          !job?.enabled ||
          tryCronScheduleIdentity(job) !== identity ||
          tryResolveCronJobEffectiveAgentId(job, cron.getDefaultAgentId()) !== agent ||
          job.state.autoDisabled ||
          job.state.admissionDeferred
        ) {
          return;
        }
        if (job.state.runningAtMs !== undefined || job.state.queuedAtMs !== undefined) {
          wake(id, identity, agent);
          return;
        }
        if (job.state.consecutiveErrors || job.state.pacedNextRunAtMs) {
          return;
        }
        const wait = (job.state.learningProviderRetryAtMs ?? 0) - Date.now();
        if (wait > 0) {
          wake(id, identity, agent, Math.min(wait, 2_147_483_647));
          return;
        }
        if (getCommandLaneSnapshot().queuedCount) {
          wake(id, identity, agent);
          return;
        }
        await runWithGatewayIndependentRootWorkAdmission(
          async () => {
            await cron.enqueueRun(id, "if-enabled", {
              commitGuard: () => {
                const current = cron.getJob(id);
                if (
                  scope.signal.aborted ||
                  !current?.enabled ||
                  current.updatedAtMs !== job.updatedAtMs ||
                  tryCronScheduleIdentity(current) !== identity ||
                  tryResolveCronJobEffectiveAgentId(current, cron.getDefaultAgentId()) !== agent
                ) {
                  throw new Error("Conversation learning job is not eligible for this wakeup");
                }
              },
            });
          },
          "cron:conversation-activity",
          scope.signal,
        );
      },
    });
  };
  const off = onInternalSessionTranscriptUpdate((event) => {
    const key = event.target?.sessionKey ?? event.sessionKey,
      agent = event.target?.agentId ?? event.agentId;
    if (
      !key ||
      !agent ||
      !event.message ||
      event.modelPromptProjectionOnly ||
      isSubagentSessionKey(key) ||
      isCronSessionKey(key) ||
      isIncognitoSessionKey(key)
    ) {
      return;
    }
    for (const job of cron.getLoadedJobs() ?? []) {
      if (
        job.enabled &&
        keepsLearning(job) &&
        job.sessionKey !== key &&
        tryResolveCronJobEffectiveAgentId(job, cron.getDefaultAgentId()) === agent
      ) {
        wake(job.id, tryCronScheduleIdentity(job), agent);
      }
    }
  });
  return () => {
    off();
    scope.beginClose();
    void scope.stop();
  };
}
