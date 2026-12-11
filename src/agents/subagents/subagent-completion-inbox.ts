import {
  finishGoalContinuationSettlement,
  withGoalContinuationSettlement,
} from "../../auto-reply/reply/goal-continuation-return.js";
import { restoreGatewayQueuedOperatorRecovery } from "../../gateway/operator-run-recovery.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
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
  markSessionInboxRows,
  registerSessionInboxDeliverer,
} from "../../sessions/session-inbox.js";
import type { SessionInboxMark, SessionInboxRow } from "../../sessions/session-inbox.kernel.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import { subagentCompletionForOutcome } from "../../shared/subagent-completion.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "../internal-events.js";
import {
  deliverSubagentAnnouncement,
  loadRequesterSessionEntry,
} from "./announce/subagent-announce-delivery.js";
import {
  resolveAnnounceOrigin,
  resolveSubagentCompletionOrigin,
} from "./announce/subagent-announce-origin.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./completion/subagent-completion-instructions.js";
import { subagentRuns } from "./registry/subagent-registry-memory.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  listSubagentRunsForRequester,
} from "./registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import { getSubagentDepthFromSessionStoreInWorker } from "./spawn/subagent-depth.js";
import {
  subagentCompletionInboxTarget,
  type SubagentCompletionInboxPayload,
} from "./subagent-completion-inbox.kernel.js";

function readCompletionPayload(row: SessionInboxRow): SubagentCompletionInboxPayload {
  // SAFETY: buildSubagentCompletionInboxRow is the only writer of subagent_completion rows.
  return row.payload as SubagentCompletionInboxPayload;
}

function hasRunningCompletionChild(payload: SubagentCompletionInboxPayload): boolean {
  return listSubagentRunsForRequester(payload.requesterSessionKey, {
    requesterAgentId: payload.requesterAgentId,
  }).some(
    (child) =>
      child.expectsCompletionMessage === true &&
      !child.collect &&
      child.execution.status !== "terminal",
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
    killed: `ended without a result: stopped before finishing (${payload.label})`,
  }[payload.status];
  const replyInstruction =
    payload.completionTarget === "parent"
      ? buildSubagentPrivateCompletionInstruction(directOrigin)
      : requesterIsSubagent
        ? `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words. Keep this internal context private (don't mention system/log/stats/session details or announce type).`
        : `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn. Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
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

export async function deliverSubagentCompletions(
  rows: readonly SessionInboxRow[],
): Promise<readonly SessionInboxMark[]> {
  const payloads = rows.map((row) => readCompletionPayload(row));
  const first = payloads[0];
  if (!first) {
    return [];
  }
  const appended = rows.filter((row) => row.state === "appended");
  if (appended.length > 0) {
    return [{ ids: appended.map((row) => row.id), state: "delivered" }];
  }
  if (hasRunningCompletionChild(first)) {
    return [];
  }
  const requesterSessionKey = first.requesterSessionKey;
  const requesterAgentId = first.requesterAgentId;
  const requester = await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId);
  const sessionId = requester.entry?.sessionId;
  if (!sessionId || !requester.agentId || !requester.storePath) {
    return requester.entry ? [] : [{ ids: rows.map((row) => row.id), state: "delivered" }];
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
  const idempotencyKey = `announce:inbox:${ids.join(",")}`;
  const controllerInput = reserveSessionControllerSource(requester.canonicalKey, {
    reservationId: idempotencyKey,
    protocolRunId: idempotencyKey,
    sourceSessionId: sessionId,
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
    yieldedRequester !== undefined || yieldWakes.some((wake) => wake?.requesterYieldBatch);
  const settle = async (delivery: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>) => {
    const wasAccepted = accepted !== undefined;
    await accepted;
    if (delivery.delivered || delivery.path === "steered" || wasAccepted) {
      return [{ ids, state: "delivered" as const }];
    }
    throw new Error(delivery.error ?? delivery.reason ?? "subagent completion was not delivered");
  };
  try {
    const deliver = () =>
      deliverSubagentAnnouncement({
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
        onAccepted: markAppended,
        onExecutionStarted: markAppended,
      });
    const goalCohort = payloads.flatMap((payload) => {
      const entry = subagentRuns.get(payload.runId);
      return entry ? [entry] : [];
    });
    // A Goal that yielded on these children resumes once their results land.
    const deliverWithGoal = async () => {
      const delivery = await withGoalContinuationSettlement(
        goalCohort,
        idempotencyKey,
        () => true,
        deliver,
      );
      // An armed yield batch resumes its Goal after the batch commit, in the settle path.
      if (goalCohort.length > 0 && goalCohort.every((entry) => !entry.requesterSettleWake)) {
        await finishGoalContinuationSettlement(goalCohort, delivery.delivered === true);
      }
      return delivery;
    };
    if (getPluginRuntimeGatewayRequestScope()?.client?.internal?.operatorRunAuthority) {
      return await settle(await deliverWithGoal());
    }
    const child = subagentRuns.get(first.runId);
    const resolveGatewayContext =
      (child && getGatewayContextResolver(child)) ??
      getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext ??
      getGatewayContextResolver(subagentRuns);
    const context = resolveGatewayContext?.();
    if (!context) {
      throw new Error("Subagent completion has no current Gateway");
    }
    const source = first.requesterOperatorSource;
    if (!source) {
      return await settle(
        await withPluginRuntimeGatewayContextResolver(resolveGatewayContext, deliverWithGoal),
      );
    }
    // Queued work is admitted when it starts: the wake runs as the spawning requester again.
    const admitted = await restoreGatewayQueuedOperatorRecovery({
      agentId: requester.agentId,
      source,
      context,
      assertCurrent: () => {},
    });
    const delivery = await withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      withOperatorToolGatewayAuthority(
        {
          operatorRunAuthority: admitted.authority,
          operatorRoleActor: { kind: "system" },
          scopes: admitted.authority.scopes,
        },
        deliverWithGoal,
      ),
    ).finally(admitted.release);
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

/** A finishing child drains under its own Gateway and completion custody while both are live. */
export function drainSubagentCompletionInboxForChild(entry: SubagentRunRecord): Promise<void> {
  const drain = () =>
    withPluginRuntimeGatewayContextResolver(getGatewayContextResolver(entry), () =>
      drainSubagentCompletionInbox(entry),
    );
  return subagentRuns.runWithCompletionBatchAuthority([entry], (authority) =>
    authority?.requesterOrigin || authority?.runtimePolicySessionKey
      ? authority.runWithRequester(drain)
      : drain(),
  );
}

registerSessionInboxDeliverer("subagent_completion", deliverSubagentCompletions);
