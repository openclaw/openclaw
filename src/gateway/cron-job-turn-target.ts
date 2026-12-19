import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import type { CronStoredJob } from "../cron/types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

export async function captureCronJobTurnTarget(params: {
  job: CronStoredJob;
  agentId: string;
  sessionKey: string;
  context: GatewayRequestContext;
  purpose: "followup" | "notice";
}): Promise<SessionEventTarget> {
  const { job, agentId, sessionKey, context } = params;
  const assertJobCurrent = () => {
    if (context.cron.getJob(job.id)?.createdAtMs !== job.createdAtMs) {
      throw new Error("The automation for this notice no longer exists.");
    }
  };
  const capture = async (options?: Parameters<typeof captureSessionEventTargetForHost>[2]) => {
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
      ...options,
      assertCaptureCurrent: assertJobCurrent,
      ...(params.purpose === "notice" ? { assertCurrent: assertJobCurrent } : {}),
    });
    bindGatewayContextResolver(target, context.resolveGatewayContext ?? (() => context));
    if (
      params.purpose === "followup" &&
      job.payload.kind === "script" &&
      requester.kind !== "unknown" &&
      !(
        job.deleteAfterRun === true &&
        (job.schedule.kind === "at" || job.schedule.kind === "on-exit")
      )
    ) {
      target.retainedScriptWake = {
        jobId: job.id,
        jobRevision: resolveCronJobConfigRevision(job),
        ...(job.delivery?.mode === "none" ? { deliver: false as const } : {}),
      };
    }
    return target;
  };
  const requester = resolveScheduledRequester(job);
  if (requester.kind === "unknown") {
    return await capture();
  }
  if (requester.kind !== "operator-source") {
    return await capture({ scheduledRequester: requester });
  }
  const { source } = requester;
  if (
    source.agentId !== agentId ||
    (source.kind !== "gateway" && source.sessionKey !== sessionKey)
  ) {
    throw new Error("Automation operator source names another conversation");
  }
  return await capture({ operatorSource: source });
}
