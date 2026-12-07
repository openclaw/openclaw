import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveCronJobConfigRevision } from "./config-revision.js";
import { isChatRetryJob } from "./service/one-shot-schedule.js";

type Target = { agentId?: string; sessionKey?: string };
type Context = Pick<GatewayRequestContext, "cron" | "localEmbedded">;

/** Accepted input and Stop use their existing Gateway, never another instance's scheduler. */
export function captureChatRetryCancellation(context?: Context) {
  const scope = context ? undefined : getPluginRuntimeGatewayRequestScope();
  const gateway =
    context ?? (scope?.resolveGatewayContext ? scope.resolveGatewayContext() : scope?.context);
  // Local embedded execution has no scheduler; its cron facade rejects unsupported calls.
  const owner = gateway?.localEmbedded ? undefined : gateway?.cron;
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
