import {
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { resumeSubagentRun } from "../agents/subagents/registry/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../agents/subagents/registry/subagent-run-generation.js";
import { isRestartResumeEntryOutOfScope } from "../config/sessions/session-restart-resume-scope.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  GatewayDrainingError,
  isGatewayRestartDraining,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type {
  PreparedRestartStore,
  RestartResumeParams,
} from "./session-restart-resume-discovery.js";

/** Subagents whose result a restarted chat still waits for: `resume` continues their delivery. */
export function prepareRestartCompletionCustody(
  { context, signal }: Pick<RestartResumeParams, "context" | "signal">,
  { target, entries }: Pick<PreparedRestartStore, "target" | "entries">,
): { assertCurrent: () => void; resume: () => void } {
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (isGatewayRestartDraining()) {
      throw new GatewayDrainingError();
    }
  };
  assertCurrent();
  const owed: SubagentRunRecord[] = [];
  for (const { sessionKey, entry } of entries) {
    if (isRestartResumeEntryOutOfScope(entry) || entry.archivedAt !== undefined) {
      continue;
    }
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId;
    const retired = getSubagentRunsForRequesterSession(sessionKey).filter(
      (child) =>
        child.requesterAgentId === agentId &&
        subagentRuns.isCompletionAuthorityRetired(child) &&
        (child.delivery?.status === "pending" ||
          (child.delivery?.status === "delivered" && child.cleanupCompletedAt === undefined)),
    );
    for (const child of retired) {
      bindGatewayContextResolver(child, context.resolveGatewayContext);
      subagentRuns.resumeCompletionDelivery(child);
      owed.push(child);
    }
  }
  return {
    assertCurrent,
    resume: () => {
      signal.throwIfAborted();
      if (isGatewayRestartDraining()) {
        return;
      }
      for (const child of owed) {
        if (isSameSubagentRunOwner(subagentRuns.get(child.runId), child)) {
          resumeSubagentRun(child.runId);
        }
      }
    },
  };
}
