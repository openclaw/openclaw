import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-tools.js";
import { isSessionLifecycleChangedGatewayError } from "../../config/sessions/lifecycle.js";
import { bindGatewayLifecycleRequest } from "../../gateway/server-lifecycle-runtime-context.js";
import { isCronSessionKey } from "../../routing/session-key.js";
import type { CronJob } from "../types.js";

export type CronRunSessionCleanupOutcome =
  | "not-requested"
  | "deleted"
  | "retired"
  | "survived"
  | "changed";

export async function deleteCronSessionViaGateway(params: {
  agentSessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  sessionUpdatedAt?: number;
}): Promise<boolean> {
  const result = await bindGatewayLifecycleRequest()<{ deleted?: boolean }>({
    method: "sessions.delete",
    params: {
      key: params.agentSessionKey,
      deleteTranscript: true,
      emitLifecycleHooks: false,
      expectedSessionId: params.sessionId,
      expectedLifecycleRevision: params.lifecycleRevision,
      expectedSessionUpdatedAt: params.sessionUpdatedAt,
    },
    timeoutMs: null,
  });
  return result.deleted === true;
}

export async function cleanupCronRunSessionAfterRun(params: {
  job: Pick<CronJob, "deleteAfterRun" | "sessionTarget">;
  agentSessionKey: string;
  sessionId: string;
  lifecycleRevision: string;
  sessionUpdatedAt: number;
  beforeDelete?: () => void;
  reason: string;
}): Promise<CronRunSessionCleanupOutcome> {
  if (!shouldDeleteCronRunSessionAfterRun(params)) {
    return "not-requested";
  }
  params.beforeDelete?.();
  try {
    return (await deleteCronSessionViaGateway(params)) ? "deleted" : "changed";
  } catch (error) {
    if (isSessionLifecycleChangedGatewayError(error)) {
      return "changed";
    }
    if (params.job.sessionTarget === "isolated") {
      await retireSessionMcpRuntime({
        sessionId: params.sessionId,
        reason: params.reason,
      });
      return "retired";
    }
    return "survived";
  }
}

function shouldDeleteCronRunSessionAfterRun(params: {
  job: Pick<CronJob, "deleteAfterRun" | "sessionTarget">;
  agentSessionKey: string;
}): boolean {
  return params.job.deleteAfterRun === true && isCronSessionKey(params.agentSessionKey);
}
