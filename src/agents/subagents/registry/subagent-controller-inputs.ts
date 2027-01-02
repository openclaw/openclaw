import { getRuntimeConfig } from "../../../config/config.js";
import { SESSION_CONTROLLER_DRAIN_TIMEOUT_MS } from "../../../sessions/session-controller.contracts.js";
import { waitForSessionControllerSettlement } from "../../../sessions/session-controller.lifecycle-observation.js";
import {
  abortSessionControllerInput,
  holdSessionControllerSourceWithdrawal,
  sessionControllerMailboxes,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { hasReplyOperationExecutionStarted } from "../../../sessions/session-controller.state.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
} from "./subagent-child-owner-match.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { getHeldSubagentReply, joinHeldSubagentReply } from "./subagent-registry-run-pause.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { prepareRequesterSettleWakeBatchKey } from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";

const SUBAGENT_COMPLETION_SOURCE_PREFIX = "subagent-completion:";

export const subagentCompletionSourceId = (entry: SubagentRunRecord) =>
  `${SUBAGENT_COMPLETION_SOURCE_PREFIX}${entry.runId}:${entry.generation ?? 0}`;

export const subagentLateExecCompletionSourceId = (entry: SubagentRunRecord) =>
  entry.lateExecCompletion
    ? `${subagentCompletionSourceId(entry)}:late-exec:${entry.lateExecCompletion.runId}`
    : undefined;

export const subagentLateExecCompletionRunId = (entry: SubagentRunRecord) =>
  entry.lateExecCompletion
    ? `announce:late-exec:${entry.taskRunId ?? entry.runId}:${entry.lateExecCompletion.runId}`
    : undefined;

export const isSubagentCompletionSourceId = (sourceTurnId: string | undefined): boolean =>
  sourceTurnId?.startsWith(SUBAGENT_COMPLETION_SOURCE_PREFIX) === true;

function resolveControllerRequesterAgentId(entry: SubagentRunRecord) {
  // Recorded ownership does not need the ambient config used by retained bare keys.
  return (
    resolveRecordedRequester(entry) ?? resolveSubagentRequesterAgentId(getRuntimeConfig(), entry)
  );
}

function* subagentControllerInputs(
  entry: SubagentRunRecord,
  requesterAgentId = resolveControllerRequesterAgentId(entry),
) {
  if (!requesterAgentId) {
    return;
  }
  const completionId = subagentCompletionSourceId(entry);
  const correctionId = subagentLateExecCompletionSourceId(entry);
  const wake = entry.requesterSettleWake;
  const pause = isSubagentPausedByYield(entry) && Boolean(wake?.pauseNotice);
  const batchRunIds = (pause ? [entry.runId] : wake?.batchRunIds)?.filter((runId) => {
    const member = runId === entry.runId ? entry : subagentRuns.get(runId);
    return (
      member?.requesterSessionKey === entry.requesterSessionKey &&
      member.requesterAgentId === entry.requesterAgentId &&
      member.requesterStorePath === entry.requesterStorePath &&
      member.requesterSettleWake !== undefined &&
      member.requesterSettleWake.rearmGeneration === wake?.rearmGeneration
    );
  });
  const batchKey = batchRunIds?.includes(entry.runId)
    ? prepareRequesterSettleWakeBatchKey({
        requesterSessionKey: entry.requesterSessionKey,
        batchRunIds,
        rearmGeneration: wake?.rearmGeneration,
        pause,
      })
    : undefined;
  const recordedKey = batchKey?.(entry.requesterAgentId);
  const resolvedKey =
    requesterAgentId === entry.requesterAgentId ? recordedKey : batchKey?.(requesterAgentId);
  const targetKey = (agentId?: string) =>
    agentId === requesterAgentId ? resolvedKey : batchKey?.(agentId);
  for (const mailbox of sessionControllerMailboxes()) {
    for (const input of mailbox.entries) {
      const { sourceTurnId } = input;
      if (input.phase === "consumed" || sourceTurnId === undefined) {
        continue;
      }
      const sourceTarget = input.target ?? mailbox.owner.target;
      if (
        !sourceTarget ||
        (sourceTurnId !== completionId &&
          sourceTurnId !== correctionId &&
          sourceTurnId !== recordedKey &&
          sourceTurnId !== targetKey(sourceTarget.agentId)) ||
        (entry.requesterStorePath &&
          (sourceTarget.physicalStorePath ?? sourceTarget.storeScope) !==
            entry.requesterStorePath) ||
        !sourceTarget.aliases.some((alias) =>
          matchesSubagentChildSessionOwner(
            { childSessionKey: entry.requesterSessionKey, childAgentId: requesterAgentId },
            alias,
            sourceTarget.agentId,
          ),
        )
      ) {
        continue;
      }
      yield input;
    }
  }
}

export const hasSubagentControllerInput = (entry: SubagentRunRecord): boolean =>
  !subagentControllerInputs(entry).next().done;

export function getCarriedSubagentReply(entry: SubagentRunRecord): string {
  const question = entry.requesterSettleWake?.pauseNotice?.acknowledgment;
  const undelivered =
    question &&
    isSubagentPausedByYield(entry) &&
    !entry.waitForMessage &&
    ![...subagentControllerInputs(entry)].some(
      ({ claim, injection }) =>
        injection || (claim?.operation && hasReplyOperationExecutionStarted(claim.operation)),
    );
  return joinHeldSubagentReply(getHeldSubagentReply(entry), undelivered ? question : undefined);
}

export function settleRetiredSubagentControllerInput(input: SessionControllerInput): void {
  const isCurrent = () =>
    input.retirementRequested === true &&
    input.withdrawalHolds > 0 &&
    !input.custody.rpcAdopted &&
    !input.custody.adopted &&
    !input.custody.cancellationRetired &&
    !input.claim &&
    !input.injection;
  if (!isCurrent()) {
    return;
  }
  // The producer retires this input independently of the registry write's unknown outcome.
  abortSessionControllerInput(
    input,
    new Error("Subagent input producer finished before adoption"),
    () => {
      if (!isCurrent()) {
        throw new Error("Subagent input is no longer owned by its retiring producer");
      }
    },
    true,
  );
}

export function captureSubagentControllerInputWithdrawal(entry: SubagentRunRecord) {
  const requesterAgentId = resolveControllerRequesterAgentId(entry);
  if (!requesterAgentId) {
    return undefined;
  }
  if (!resolveRecordedRequester(entry)) {
    const completionId = subagentCompletionSourceId(entry);
    for (const mailbox of sessionControllerMailboxes()) {
      for (const input of mailbox.entries) {
        const target = input.target ?? mailbox.owner.target;
        if (
          input.sourceTurnId === completionId &&
          input.phase !== "consumed" &&
          !input.abortSignal.aborted &&
          !input.retirementRequested &&
          !input.custody.cancellationRetired &&
          target &&
          target.agentId !== requesterAgentId &&
          (!entry.requesterStorePath ||
            (target.physicalStorePath ?? target.storeScope) === entry.requesterStorePath) &&
          target.aliases.some((alias) =>
            matchesSubagentChildSessionOwner(
              { childSessionKey: entry.requesterSessionKey, childAgentId: target.agentId },
              alias,
              target.agentId,
            ),
          )
        ) {
          return undefined;
        }
      }
    }
  }
  const holds: ReturnType<typeof holdSessionControllerSourceWithdrawal>[] = [];
  const release = () => {
    for (const hold of holds.splice(0)) {
      hold.release();
    }
  };
  for (const input of subagentControllerInputs(entry, requesterAgentId)) {
    if (input.claim || input.injection || input.withdrawalHolds) {
      release();
      return undefined;
    }
    if (
      input.abortSignal.aborted ||
      input.retirementRequested ||
      input.custody.cancellationRetired
    ) {
      continue;
    }
    try {
      holds.push(holdSessionControllerSourceWithdrawal(input));
    } catch {
      release();
      return undefined;
    }
  }
  return {
    release,
    commit(reason: unknown) {
      const failures: unknown[] = [];
      try {
        for (const hold of holds) {
          try {
            hold.commit(reason);
          } catch (error) {
            failures.push(error);
          }
        }
      } finally {
        release();
      }
      if (failures.length) {
        throw new AggregateError(failures, "Subagent input withdrawal failed");
      }
    },
  };
}

export function retireSubagentControllerInputs(entry: SubagentRunRecord): void {
  captureSubagentControllerInputRetirement(entry)();
}

export function captureSubagentControllerInputRetirement(entry: SubagentRunRecord): () => void {
  const inputs = [...subagentControllerInputs(entry)];
  return () => {
    for (const input of inputs) {
      if (!input.claim) {
        abortSessionControllerInput(input, new Error("Subagent obligation retired"));
      }
    }
  };
}

export async function cancelClaimedSubagentControllerInputs(
  entries: readonly SubagentRunRecord[],
): Promise<void> {
  const claimed = entries.flatMap((entry) => [...subagentControllerInputs(entry)]);
  for (const input of claimed) {
    abortSessionControllerInput(input, new Error("Subagent obligation retired"));
  }
  await waitForSessionControllerSettlement(
    Promise.allSettled(claimed.map((input) => input.settlement.promise)).then(() => undefined),
    SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  );
}

export function retireSubagentCompletionControllerInput(entry: SubagentRunRecord): void {
  const completionId = subagentCompletionSourceId(entry);
  const inputs = [...subagentControllerInputs(entry)];
  for (const input of inputs) {
    if (input.sourceTurnId === completionId && !input.claim) {
      abortSessionControllerInput(input, new Error("Subagent completion delivery settled"));
    }
  }
}
