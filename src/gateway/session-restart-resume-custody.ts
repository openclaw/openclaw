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
) {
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
  const readingTurns = new Map<string | undefined, Promise<unknown>>();
  const goOn = (child: SubagentRunRecord) => {
    if (
      !signal.aborted &&
      !isGatewayRestartDraining() &&
      isSameSubagentRunOwner(subagentRuns.get(child.runId), child)
    ) {
      resumeSubagentRun(child.runId);
    }
  };
  return {
    assertCurrent,
    holdReadBy: (runId: string | undefined, turn: Promise<unknown>) => {
      readingTurns.set(runId, turn);
    },
    resume: () => {
      signal.throwIfAborted();
      for (const child of owed) {
        const readBy = subagentRuns.get(child.runId)?.delivery?.readByRunId;
        const turn = readBy && readingTurns.get(readBy);
        if (turn) {
          void Promise.allSettled([turn]).then(() => goOn(child));
        } else {
          goOn(child);
        }
      }
    },
  };
}
