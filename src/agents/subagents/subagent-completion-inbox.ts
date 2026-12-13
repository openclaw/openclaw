import { isDeepStrictEqual } from "node:util";
import {
  deliverGoalCommandResult,
  resumeParkedGoal,
} from "../../auto-reply/reply/goal-continuation.js";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { restoreGatewayQueuedOperatorRecovery } from "../../gateway/operator-run-recovery.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import {
  drainSessionInbox,
  listOpenSessionInboxRows,
  markSessionInboxRows,
  registerSessionInboxDeliverer,
} from "../../sessions/session-inbox.js";
import type { SessionInboxMark, SessionInboxRow } from "../../sessions/session-inbox.kernel.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import { subagentCompletionForOutcome } from "../../shared/subagent-completion.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { buildAnnounceIdempotencyKey } from "../announce-idempotency.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "../internal-events.js";
import {
  deliverSubagentAnnouncement,
  loadRequesterSessionEntry,
} from "./announce/subagent-announce-delivery.js";
import {
  resolveAnnounceOrigin,
  resolveSubagentCompletionOrigin,
} from "./announce/subagent-announce-origin.js";
import { readSubagentRunAnnounceResult } from "./announce/subagent-announce-output.js";
import { getFollowupCohortOwner } from "./completion/session-followup-cohort.js";
import {
  getFollowupForCohort,
  withFollowupSuccessor,
} from "./completion/session-followup-completion.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./completion/subagent-completion-instructions.js";
import { isSubagentDeliveryWithheld } from "./registry/subagent-delivery-state.js";
import { withSubagentProgressDraft } from "./registry/subagent-progress-draft.js";
import { subagentRuns } from "./registry/subagent-registry-memory.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  listSubagentRunsForRequester,
} from "./registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import { isClaimedByLiveRequesterTurn } from "./registry/subagent-requester-turn-liveness.js";
import { isRequesterSettleMemberReady } from "./registry/subagent-run-liveness.js";
import {
  captureRequesterContinuationCaller,
  captureRequesterFollowupContinuationCaller,
} from "./requester-cron-authority.js";
import {
  finalizeRequesterFinalAttachment,
  transferRequesterFinalAttachment,
} from "./requester-final-attachment.js";
import { getSubagentDepthFromSessionStoreInWorker } from "./spawn/subagent-depth.js";
import {
  owesSubagentCompletion,
  subagentCompletionInboxTarget,
  type SubagentCompletionInboxPayload,
} from "./subagent-completion-inbox.kernel.js";

function readCompletionPayload(row: SessionInboxRow): SubagentCompletionInboxPayload {
  // SAFETY: buildSubagentCompletionInboxRow is the only writer of subagent_completion rows.
  return row.payload as SubagentCompletionInboxPayload;
}

function hasRunningCompletionChild(
  first: SubagentCompletionInboxPayload,
  payloads: readonly SubagentCompletionInboxPayload[],
): boolean {
  const reported = new Set(payloads.map((payload) => payload.childSessionKey));
  return listSubagentRunsForRequester(first.requesterSessionKey, {
    requesterAgentId: first.requesterAgentId,
  }).some(
    (child) =>
      child.expectsCompletionMessage === true &&
      !child.collect &&
      child.execution.status !== "terminal" &&
      !reported.has(child.childSessionKey),
  );
}

function buildCompletionEvent(
  payload: SubagentCompletionInboxPayload,
  requesterIsSubagent: boolean,
  directOrigin: ReturnType<typeof resolveAnnounceOrigin>,
): AgentInternalEvent {
  if (payload.pausedAcknowledgment !== undefined) {
    return {
      type: "task_completion",
      source: "subagent",
      announceType: "subagent task",
      childSessionKey: payload.childSessionKey,
      childSessionId: payload.childSessionId ?? "unknown",
      taskLabel: payload.label,
      status: "unknown",
      statusLabel: "paused awaiting a continuation; this is not a completion",
      result: payload.pausedAcknowledgment,
      replyInstruction: `The child resumes only through sessions_send to ${payload.childSessionKey}. Do not wait for its completion without sending the needed continuation.`,
    };
  }
  const statusLabel = {
    ok: "completed; ready for parent review",
    timeout: payload.error ? `timed out: ${payload.error}` : "timed out",
    error: `failed: ${payload.error || "unknown error"}`,
    unknown: payload.error || "worker outcome unknown",
    interrupted: payload.error || "worker outcome unknown",
    killed: `ended without a result: 1 stopped, killed, or deleted before finishing (${payload.label})`,
  }[payload.status];
  const replyInstruction =
    payload.completionTarget === "parent"
      ? buildSubagentPrivateCompletionInstruction(directOrigin)
      : requesterIsSubagent
        ? `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words. Keep this internal context private (don't mention system/log/stats/session details or announce type).`
        : `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn.${payload.status === "ok" ? ` If the user's request was already answered and this result changes nothing they need to know (a duplicate or superseded child, for example), reply with exactly ${SILENT_REPLY_TOKEN}: that settles this completion quietly.` : ""} Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
  return {
    type: "task_completion",
    source: "subagent",
    announceType: "subagent task",
    childSessionKey: payload.childSessionKey,
    childSessionId: payload.childSessionId ?? "unknown",
    taskLabel: payload.label,
    status:
      payload.status === "killed"
        ? "error"
        : payload.status === "interrupted"
          ? "unknown"
          : payload.status,
    statusLabel,
    result: payload.result || "(no output)",
    ...(payload.result ? {} : { noVisibleResult: true }),
    modelRouteChange: payload.modelRouteChange,
    replyInstruction,
  };
}

const log = createSubsystemLogger("agents/subagent-completion-inbox");
const goalResumeRuns = new Map<string, string>();

export async function deliverSubagentCompletions(
  rows: readonly SessionInboxRow[],
): Promise<readonly SessionInboxMark[]> {
  // A row accepted before a crash, a completion whose run was later retired, or a pause notice
  // whose run is no longer paused owes nothing; a yielded cohort still reports a retired member.
  const settled = rows.filter((row) => {
    const payload = readCompletionPayload(row);
    const entry = subagentRuns.get(payload.runId);
    return (
      row.state === "appended" ||
      entry === undefined ||
      (payload.pausedAcknowledgment === undefined
        ? !owesSubagentCompletion(entry) &&
          (!entry.requesterSettleWake?.requesterYieldBatch || isSubagentDeliveryWithheld(entry))
        : entry.pauseReason !== "sessions_yield" || Boolean(entry.killIntent))
    );
  });
  // A live requester turn owns its own paused child; its notice waits for that turn to end.
  const claimed = rows.filter((row) => {
    const payload = readCompletionPayload(row);
    const entry = subagentRuns.get(payload.runId);
    return (
      payload.pausedAcknowledgment !== undefined &&
      entry !== undefined &&
      isClaimedByLiveRequesterTurn(entry)
    );
  });
  if (claimed.length > 0 && settled.length === 0) {
    const rest = rows.filter((row) => !claimed.includes(row));
    return rest.length > 0 ? await deliverSubagentCompletions(rest) : [];
  }
  if (settled.length > 0) {
    const owed = rows.filter((row) => !settled.includes(row));
    return [
      { ids: settled.map((row) => row.id), state: "delivered" },
      ...(owed.length > 0 ? await deliverSubagentCompletions(owed) : []),
    ];
  }
  const payloads = rows.map(readCompletionPayload);
  const [first] = payloads;
  if (!first) {
    return [];
  }
  // Each turn runs under one requester's custody and saved source; others wait for their own turn.
  const anchor = subagentRuns.get(first.runId);
  const admitted = new Set(
    anchor
      ? subagentRuns
          .selectCompletionAuthorityBatch(
            payloads.flatMap((payload) => subagentRuns.get(payload.runId) ?? []),
            anchor,
          )
          .map((entry) => entry.runId)
      : [],
  );
  const partition = rows.filter((row) => {
    const payload = readCompletionPayload(row);
    return (
      admitted.has(payload.runId) &&
      isDeepStrictEqual(payload.requesterOperatorSource, first.requesterOperatorSource)
    );
  });
  if (partition.length < rows.length) {
    const rest = rows.filter((row) => !partition.includes(row));
    return [
      ...(partition.length > 0 ? await deliverSubagentCompletions(partition) : []),
      ...(await deliverSubagentCompletions(rest)),
    ];
  }
  // A yielded cohort wakes its requester per settled partition; other completions batch.
  const yieldBatch = subagentRuns.get(first.runId)?.requesterSettleWake?.requesterYieldBatch;
  if (!yieldBatch && hasRunningCompletionChild(first, payloads)) {
    return [];
  }
  // The terminal reply is a bounded preview; review gets the child's complete final answer.
  for (const payload of payloads) {
    const child = subagentRuns.get(payload.runId);
    if (payload.pausedAcknowledgment === undefined && child) {
      const prepared = await readSubagentRunAnnounceResult(child, (id) => subagentRuns.get(id));
      payload.result = prepared.text || payload.result;
    }
  }
  const requesterSessionKey = first.requesterSessionKey;
  const requesterAgentId = first.requesterAgentId;
  const requester = await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId);
  const sessionId = requester.entry?.sessionId;
  if (!requester.entry) {
    return [{ ids: rows.map((row) => row.id), state: "delivered" }];
  }
  if (!sessionId || !requester.agentId || !requester.storePath) {
    throw new Error("subagent completion requester session is not ready");
  }
  const requesterIsSubagent =
    isCronSessionKey(requesterSessionKey) ||
    (await getSubagentDepthFromSessionStoreInWorker(requesterSessionKey, {
      cfg: requester.cfg,
      agentId: requester.agentId,
    })) >= 1;
  const requesterOrigin = normalizeDeliveryContext(first.requesterOrigin);
  const directOrigin = requesterIsSubagent
    ? requesterOrigin
    : resolveAnnounceOrigin(requester.entry, requesterOrigin);
  const isPrivate = payloads.every((payload) => payload.completionTarget === "parent");
  const visible = payloads.find((payload) => payload.completionTarget !== "parent");
  const completionDirectOrigin =
    visible && !requesterIsSubagent
      ? await resolveSubagentCompletionOrigin({
          childSessionKey: visible.childSessionKey,
          requesterSessionKey,
          requesterOrigin: directOrigin,
          childRunId: visible.runId,
          spawnMode: visible.spawnMode,
          expectsCompletionMessage: true,
        })
      : requesterOrigin;
  const internalEvents = payloads.map((payload) =>
    buildCompletionEvent(payload, requesterIsSubagent, directOrigin),
  );
  const ids = rows.map((row) => row.id);
  // A single completion keeps its pre-inbox key, so a delivery begun before an upgrade dedupes.
  const idempotencyKey =
    payloads.length === 1 && first.pausedAcknowledgment === undefined
      ? buildAnnounceIdempotencyKey(`v1:${first.childSessionKey}:${first.runId}`)
      : `announce:inbox:${ids.join(",")}`;
  const cohort = payloads.flatMap((payload) => {
    const entry = subagentRuns.get(payload.runId);
    return entry ? [entry] : [];
  });
  const yieldWake = cohort[0]?.requesterSettleWake;
  // The requester's automation authority continues only into its own owed continuation.
  const continuationCaller =
    yieldWake?.requesterYieldBatch && yieldWake.rearmGeneration !== undefined
      ? captureRequesterContinuationCaller({
          requesterSessionKey,
          requesterSessionId: sessionId,
          requesterAgentId,
          batch: cohort,
          rearmGeneration: yieldWake.rearmGeneration,
          runId: idempotencyKey,
          isCurrent: () => true,
        })
      : cohort[0] && captureRequesterFollowupContinuationCaller(cohort[0], idempotencyKey);
  const controllerInput = reserveSessionControllerSource(requester.canonicalKey, {
    reservationId: idempotencyKey,
    protocolRunId: idempotencyKey,
    sourceSessionId: sessionId,
    continuationCaller,
    policy: { mode: "followup" },
    target: captureSessionTarget({
      storeScope: requester.storePath,
      physicalStorePath: requester.physicalStorePath,
      sessionKey: requester.canonicalKey,
      aliases: [requesterSessionKey],
      agentId: requester.agentId,
      incarnation: sessionId,
    }),
  });
  let accepted: Promise<void> | undefined;
  const markAppended = () => {
    accepted ??= markSessionInboxRows([{ ids, state: "appended" }]);
  };
  // A requester paused by sessions_yield resumes through the settle source, which re-adopts its run.
  const yieldedRequester = getLatestLiveSubagentRunByChildSessionKey(
    requesterSessionKey,
    (entry) => entry.pauseReason === "sessions_yield",
    requester.agentId,
  );
  const yieldWakes = payloads.map(
    (payload) => subagentRuns.get(payload.runId)?.requesterSettleWake,
  );
  // A yield hands the conversation back, so the woken turn's final reply is visible again.
  const yieldedFinalDeliverable = yieldWakes.some((wake) => wake?.yieldedFinalDeliverable === true);
  const settleSource =
    Boolean(yieldedRequester) || yieldWakes.some((wake) => wake?.requesterYieldBatch);
  const settle = async (delivery: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>) => {
    const wasAccepted = accepted !== undefined;
    await accepted;
    if (delivery.delivered || delivery.path === "steered" || wasAccepted) {
      // The requester's turn consumes the input after its reply; settle once it has.
      if (controllerInput.custody.rpcAdopted) {
        await controllerInput.settlement.promise.catch(() => {});
      }
      return [{ ids, state: "delivered" as const }];
    }
    throw new Error(delivery.error ?? delivery.reason ?? "subagent completion was not delivered");
  };
  const batchRunIds = cohort.map((entry) => entry.runId).toSorted();
  const pause = payloads.some((payload) => payload.pausedAcknowledgment !== undefined);
  if (
    !pause &&
    yieldWake?.requesterYieldBatch &&
    yieldWake.rearmGeneration !== undefined &&
    requesterAgentId
  ) {
    transferRequesterFinalAttachment({
      requesterAgentId,
      requesterSessionKey,
      requesterSessionId: sessionId,
      batchRunIds,
      rearmGeneration: yieldWake.rearmGeneration,
      requesterTurnRunId: idempotencyKey,
    });
  }
  const child = subagentRuns.get(first.runId);
  const resolveGatewayContext =
    (child && getGatewayContextResolver(child)) ??
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext ??
    getGatewayContextResolver(subagentRuns);
  try {
    const deliver = () => {
      return deliverSubagentAnnouncement({
        requesterSessionKey,
        requesterAgentId,
        targetRequesterSessionKey: requesterSessionKey,
        triggerMessage:
          formatAgentInternalEventsForPrompt(internalEvents) ||
          "A background task finished. Process the completion update now.",
        // A yielded requester replays its settle input, so the findings persist with the message.
        ...(settleSource ? {} : { internalEvents }),
        subagentCompletions: payloads.flatMap((payload) => {
          if (payload.pausedAcknowledgment !== undefined) {
            return [];
          }
          const completion = subagentCompletionForOutcome(
            { runId: payload.runId, sessionKey: payload.childSessionKey, label: payload.label },
            payload.status,
          );
          return completion ? [completion] : [];
        }),
        requesterSessionOrigin: requesterOrigin,
        completionDirectOrigin,
        directOrigin,
        sourceSessionKey: first.childSessionKey,
        sourceAgentId: first.childAgentId,
        ...(settleSource
          ? {
              sourceTool: "subagent_settle" as const,
              settleWakeSourceSessionKeys: payloads.map((payload) => payload.childSessionKey),
            }
          : { sourceTool: "subagent_announce" as const }),
        requesterIsSubagent,
        expectsCompletionMessage: true,
        ...(isPrivate && !yieldedFinalDeliverable ? { completionTarget: "parent" as const } : {}),
        directIdempotencyKey: idempotencyKey,
        controllerInput,
        resolveGatewayContext,
        onAccepted: markAppended,
        onExecutionStarted: markAppended,
      });
    };
    // A Goal that yielded on these children resumes once their results land.
    const deliverWithGoal = async () => {
      // A follow-up caller awaits one reply; the delivering turn continues it.
      const owner = pause ? undefined : getFollowupForCohort(cohort);
      const followup =
        owner &&
        !listSubagentRunsForRequester(requesterSessionKey).some(
          (entry) =>
            getFollowupCohortOwner(entry) === owner &&
            !cohort.includes(entry) &&
            !isRequesterSettleMemberReady(entry),
        )
          ? owner
          : undefined;
      const delivery = await deliverGoalCommandResult(
        { sessionKey: requesterSessionKey, runId: idempotencyKey, input: controllerInput },
        () =>
          withSubagentProgressDraft(cohort, idempotencyKey, () =>
            followup
              ? withFollowupSuccessor(
                  followup.successor(cohort, idempotencyKey, () => {}),
                  deliver,
                )
              : deliver(),
          ),
      );
      finalizeRequesterFinalAttachment({
        requesterAgentId,
        requesterSessionKey,
        requesterSessionId: sessionId,
        batchRunIds,
        rearmGeneration: yieldWake?.rearmGeneration,
        requesterYieldBatch: yieldWake?.requesterYieldBatch,
        pause,
        delivered: delivery.delivered,
        finalAssistantVisibleText: delivery.finalAssistantVisibleText,
      });
      if (!pause && delivery.delivered) {
        // An armed yield batch resumes its Goal after the batch commit, in the settle path.
        if (cohort.some((entry) => entry.requesterSettleWake)) {
          for (const entry of cohort) {
            goalResumeRuns.set(entry.runId, idempotencyKey);
          }
        } else {
          await resumeParkedGoal(requesterSessionKey, idempotencyKey);
        }
      }
      return delivery;
    };
    const admitAndDeliver = async () => {
      if (getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority) {
        return await deliverWithGoal();
      }
      const source = first.requesterOperatorSource;
      const context = source && resolveGatewayContext?.();
      if (!source || !context) {
        return await withPluginRuntimeGatewayContextResolver(
          resolveGatewayContext,
          deliverWithGoal,
        );
      }
      // Queued work is admitted when it starts: the wake runs as the spawning requester again.
      const restored = await restoreGatewayQueuedOperatorRecovery({
        agentId: requester.agentId,
        source,
        context,
        assertCurrent: () => {},
      });
      return await withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
        withOperatorToolGatewayAuthority(
          {
            operatorRunAuthority: restored.authority,
            operatorRoleActor: { kind: "system" },
            scopes: restored.authority.scopes,
          },
          deliverWithGoal,
        ),
      ).finally(restored.release);
    };
    // The caller's request scope never lends its grant to this batch; only the batch's custody does.
    const delivery = await withPluginRuntimeGatewayContextResolver(
      resolveGatewayContext,
      () =>
        subagentRuns.runWithCompletionBatchAuthority(cohort, (authority) =>
          authority?.requesterOrigin || authority?.runtimePolicySessionKey
            ? authority.runWithRequester(admitAndDeliver)
            : admitAndDeliver(),
        ),
      { inheritRequestScope: false },
    );
    return await settle(delivery);
  } finally {
    if (!controllerInput.custody.rpcAdopted) {
      retireSessionControllerInput(controllerInput);
    }
  }
}

export function drainSubagentCompletionInbox(entry: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): Promise<void> {
  return drainSessionInbox(subagentCompletionInboxTarget(entry));
}

/** Resumes a Goal parked on a yield batch once its wake commit lands. */
export async function resumeGoalAfterBatch(entry: SubagentRunRecord): Promise<void> {
  const runId = goalResumeRuns.get(entry.runId);
  goalResumeRuns.delete(entry.runId);
  if (runId) {
    await resumeParkedGoal(entry.requesterSessionKey, runId);
  }
}

/** Only a requester with children can be owed a completion; others never touch the inbox. */
export async function drainRequesterTurnEnd(entry: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): Promise<void> {
  try {
    if (listSubagentRunsForRequester(entry.requesterSessionKey).length > 0) {
      await drainSubagentCompletionInbox(entry);
    }
  } catch (error) {
    // Detached turn-end work; the owed rows stay for the next drain.
    log.warn("Turn-end session inbox drain failed", { error });
  }
}

/**
 * A finishing child drains under its own Gateway and completion custody while both are live.
 * Resolves whether the child's completion is no longer owed.
 */
export async function drainSubagentCompletionInboxForChild(
  entry: SubagentRunRecord,
): Promise<boolean> {
  await withPluginRuntimeGatewayContextResolver(getGatewayContextResolver(entry), () =>
    drainSubagentCompletionInbox(entry),
  );
  const open = await listOpenSessionInboxRows(subagentCompletionInboxTarget(entry));
  const owner = `subagent:${entry.runId}:`;
  return !open.some((row) => row.idempotencyKey.startsWith(owner));
}

registerSessionInboxDeliverer("subagent_completion", deliverSubagentCompletions);
