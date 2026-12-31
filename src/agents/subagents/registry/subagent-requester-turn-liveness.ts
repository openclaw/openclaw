import { getSessionControllerEntryForOperation } from "../../../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../../../sessions/session-controller.queries.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { matchesSubagentChildSessionOwner } from "./subagent-child-owner-match.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { hasRequesterTurnYielded } from "./subagent-requester-turn-custody.js";

/** The turn that started this helper, while it still runs. */
function findRequesterTurn(entry: SubagentRunRecord) {
  const runId = entry.requesterTurnRunId;
  if (entry.expectsCompletionMessage !== true || !runId) {
    return undefined;
  }
  const operation = findSessionControllerOperationByRunId(runId);
  if (!operation) {
    return undefined;
  }
  const target = getSessionControllerEntryForOperation(operation).target;
  return target !== undefined &&
    (!entry.requesterStorePath ||
      entry.requesterStorePath ===
        (getReplyOperationSessionReader(operation)?.database.path ??
          target.physicalStorePath ??
          target.storeScope)) &&
    matchesSubagentChildSessionOwner(
      { childSessionKey: entry.requesterSessionKey, childAgentId: entry.requesterAgentId },
      operation.key,
      operation.agentId ?? target.agentId,
    )
    ? operation
    : undefined;
}

export const isRequesterTurnLive = (entry: SubagentRunRecord): boolean =>
  findRequesterTurn(entry) !== undefined;

/** Until the turn that started this helper has ended, it may still pause to wait for it. */
export async function requesterTurnEnd(entry: SubagentRunRecord): Promise<void> {
  await findRequesterTurn(entry)?.ownerSettlement;
}

/** The turn may still yield, so the result can't be offered yet. */
export const isClaimedByLiveRequesterTurn = (entry: SubagentRunRecord): boolean =>
  !hasRequesterTurnYielded(entry) && isRequesterTurnLive(entry);
