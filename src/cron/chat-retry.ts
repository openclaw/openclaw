import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveCronJobConfigRevision } from "./config-revision.js";
import type { CronServiceContract } from "./service-contract.js";
import { isChatRetryJob } from "./service/one-shot-schedule.js";

type Target = { agentId?: string; sessionKey?: string };
type Cron = Pick<CronServiceContract, "list" | "remove">;

/** Accepted input and Stop use their existing Gateway, never another instance's scheduler. */
export function captureChatRetryCancellation(cron?: Cron) {
  const scope = cron ? undefined : getPluginRuntimeGatewayRequestScope();
  const owner =
    cron ?? (scope?.resolveGatewayContext ? scope.resolveGatewayContext() : scope?.context)?.cron;
  return async (targets: Iterable<Target>): Promise<void> => {
    const selected = [...targets].map(({ agentId, sessionKey }) => ({ agentId, sessionKey }));
    if (!owner || !selected.length) {
      return;
    }
    const jobs = await owner.list({ includeDisabled: true });
    for (const job of jobs) {
      if (
        !isChatRetryJob(job) ||
        job.state.runningAtMs !== undefined ||
        job.state.oneShotEnded ||
        !selected.some(
          (target) =>
            target.agentId &&
            target.sessionKey &&
            job.agentId === target.agentId &&
            job.sessionTarget === `session:${target.sessionKey}`,
        )
      ) {
        continue;
      }
      // Active turns retain their normal Stop/steer semantics; only pending retries are removed.
      await owner.remove(job.id, { expectedConfigRevision: resolveCronJobConfigRevision(job) });
    }
  };
}
