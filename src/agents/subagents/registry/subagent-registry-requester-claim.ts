import { captureOperatorToolGatewayContinuationContext } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { getActiveAgentRunDelegatedAuthority } from "../../../infra/agent-run-registry.js";
import {
  mergeAcceptedSessionSpawnsForRun,
  retireAcceptedSessionSpawnCompletionForRun,
} from "../../accepted-session-spawn.js";
import type { OperationalRunInstanceRef } from "../../admitted-run-context.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { getSubagentRunsForRequesterSession, subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { resumeSubagentRun, settleRequesterAfterSessionSpawns } from "./subagent-registry.js";
import { hasRequesterTurnYielded, hasRequesterTurn } from "./subagent-requester-turn-custody.js";
import { hasSubagentRunEnded } from "./subagent-run-liveness.js";

export async function acknowledgeSubagentResultForRequesterTurn(params: {
  runId: string;
  requesterSessionKey: string;
  requesterAgentId: string;
  requesterTurnRunId: string;
  assertCurrent?: () => void;
}): Promise<void> {
  const instance = getGatewayToolCallerIdentity()?.operationalRunInstance;
  const accepted = await mutateSubagentRuns(
    [params.runId],
    (rows) => {
      const entry = rows.get(params.runId);
      if (
        !entry ||
        entry.requesterSessionKey !== params.requesterSessionKey ||
        entry.requesterAgentId !== params.requesterAgentId ||
        !hasRequesterTurn(entry, params.requesterTurnRunId) ||
        hasRequesterTurnYielded(entry) ||
        hasSubagentKill(entry)
      ) {
        throw new Error("Inline child result no longer belongs to its requester turn.");
      }
      const next = {
        ...entry,
        expectsCompletionMessage: false,
        completion: { ...entry.completion, required: false },
        delivery: { status: "delivered" as const, announcedAt: Date.now() },
      };
      return {
        value: {
          receipt: {
            runId: entry.taskRunId ?? entry.runId,
            childSessionKey: entry.childSessionKey,
          },
          ended: hasSubagentRunEnded(entry),
        },
        postimages: new Map([[entry.runId, next]]),
      };
    },
    { runs: subagentRuns, assertCurrent: params.assertCurrent },
  );
  if (instance) {
    retireAcceptedSessionSpawnCompletionForRun(instance, accepted.receipt);
  }
  if (accepted.ended) {
    resumeSubagentRun(params.runId);
  }
}

export async function reconcileRequesterTurnClaimForRun(params: {
  runId: string;
  requesterSessionKey: string;
  requesterAgentId: string;
  requesterRunInstance: OperationalRunInstanceRef;
}): Promise<boolean> {
  const requesterTurnRunId = params.requesterRunInstance.runId;
  const ownedEntries = () =>
    [...getSubagentRunsForRequesterSession(params.requesterSessionKey)].filter(
      (entry) =>
        entry.requesterAgentId === params.requesterAgentId &&
        hasRequesterTurn(entry, requesterTurnRunId) &&
        entry.expectsCompletionMessage === true,
    );
  const owned = ownedEntries();
  const acceptedEntry = owned.find((entry) => entry.runId === params.runId);
  if (!acceptedEntry) {
    return false;
  }
  mergeAcceptedSessionSpawnsForRun(params.requesterRunInstance, [
    {
      runId: acceptedEntry.taskRunId ?? acceptedEntry.runId,
      childSessionKey: acceptedEntry.childSessionKey,
      expectsCompletionMessage: true,
    },
  ]);
  if (getActiveAgentRunDelegatedAuthority(params.requesterRunInstance)) {
    return true;
  }
  const entries = subagentRuns.selectCompletionAuthorityBatch(owned, acceptedEntry);
  return subagentRuns.runWithCompletionBatchAuthority(entries, async () => {
    const custody = await captureOperatorToolGatewayContinuationContext();
    try {
      const current = subagentRuns.selectCompletionAuthorityBatch(ownedEntries(), acceptedEntry);
      if (!current.includes(acceptedEntry)) {
        return false;
      }
      return await subagentRuns.runWithCompletionBatchAuthority(current, () => {
        const settle = () =>
          settleRequesterAfterSessionSpawns({
            ...params,
            requesterTurnRunId,
            requesterYielded: false,
            acceptedSessionSpawns: current.map((entry) => ({
              runId: entry.taskRunId ?? entry.runId,
              childSessionKey: entry.childSessionKey,
              expectsCompletionMessage: true,
            })),
            assertCurrent: () => custody?.assertCurrent(),
          });
        return custody ? custody.runWithRequester(settle, params.requesterAgentId) : settle();
      });
    } finally {
      custody?.release();
    }
  });
}
