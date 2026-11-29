import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import { captureSessionEventTargetForHost } from "../auto-reply/reply/session-event-handoff.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import type { CronStoredJob } from "../cron/types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { hasAutomationAdminDelegation } from "./operator-run-recovery-source.codec.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

/**
 * Capture the requester's reference; the event admits it when its work starts. A later job edit
 * applies from the next occurrence; it does not stop a turn that already started.
 */
export async function captureCronJobTurnTarget(params: {
  job: CronStoredJob;
  agentId: string;
  sessionKey: string;
  context: GatewayRequestContext;
}): Promise<SessionEventTarget> {
  const { job, agentId, sessionKey, context } = params;
  const capture = async (options?: Parameters<typeof captureSessionEventTargetForHost>[2]) => {
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
      ...options,
      // Fence the notice's subject, not its requester's already admitted authority.
      assertCurrent: () => {
        if (context.cron.getJob(job.id)?.createdAtMs !== job.createdAtMs) {
          throw new Error("The automation for this notice no longer exists.");
        }
      },
    });
    bindGatewayContextResolver(target, context.resolveGatewayContext ?? (() => context));
    return target;
  };
  const requester = resolveScheduledRequester(job);
  if (requester.kind === "unknown") {
    return await capture();
  }
  if (requester.kind !== "operator-source") {
    return await capture({ requesterOwner: { requester } });
  }
  const { source } = requester;
  if (
    source.agentId !== agentId ||
    (source.kind !== "gateway" && source.sessionKey !== sessionKey)
  ) {
    throw new Error("Automation operator source names another conversation");
  }
  return await capture({
    operatorSource: source,
    ...(hasAutomationAdminDelegation(source.snapshot) &&
    operatorScopeSatisfied("operator.admin", source.snapshot.scopes)
      ? { ownerContinuation: true as const }
      : {}),
  });
}
