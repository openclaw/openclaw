import crypto from "node:crypto";
import { appendCurrentInboundContext } from "../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import {
  combineAgentRunTerminalOutcomes,
  type AgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import type { SessionEntry } from "../../config/sessions.js";
import { captureSessionGoalBudget } from "../../config/sessions/goals-transitions.js";
import { withBeforeAgentReplyObserver } from "../../plugins/before-agent-reply.js";
import { getGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { withCurrentUserTurnInput } from "../../sessions/user-turn-transcript-runtime-context.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { withAgentTurnCompletion } from "./agent-runner-completion.js";
import {
  resolveReplyRunDeliveryContext,
  resolveSourceReplyPolicy,
  scheduleFollowupDrainAfterReplyOperationClear,
  type RunReplyAgentParams,
} from "./agent-runner-core.js";
import { executeAgentTurn } from "./agent-runner-execution.js";
import { markPostCompactionModelFailurePayload } from "./agent-runner-failure-reply.js";
import {
  accountAgentTurnCompaction,
  prepareRejectedGoalUsage,
} from "./agent-runner-result-accounting.js";
import { finalizeReplyAgentRun } from "./agent-runner-result.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import { createFollowupRunner } from "./followup-runner.js";
import {
  buildRecoverablePendingFinalDeliveryText,
  normalizePendingFinalDeliveryPayloads,
} from "./pending-final-delivery.js";
import { claimNextQueuedFollowupRequestFrom, enqueueFollowupRun } from "./queue.js";
import { admitFollowupRunLifecycle } from "./queue/lifecycle.js";
import type { PendingReplyDelivery } from "./reply-input-admission.js";
import {
  isReplyOperationSuperseded,
  resolveReplyOperationAbortReason,
} from "./reply-operation-abort.js";
import {
  recordReplyOperationAgentTurn,
  resolveReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { buildStalledTurnRecoveryRun, STALLED_TURN_GUIDANCE } from "./stalled-turn-recovery.js";

export function prependCompactionNotices(
  result: ReplyPayload | ReplyPayload[] | undefined,
  notices: readonly ReplyPayload[],
  operation: ReplyOperation,
): ReplyPayload | ReplyPayload[] | undefined {
  if (notices.length === 0 || resolveReplyOperationAbortReason(operation)) {
    return result;
  }
  return [...notices, ...(Array.isArray(result) ? result : result ? [result] : [])];
}

export function continueStalledReplyTurn({
  followupRun,
  queueKey,
  resolvedQueue,
  replyOperation,
  runFollowupTurn,
  guidance,
}: Pick<RunReplyAgentParams, "followupRun" | "queueKey" | "resolvedQueue"> & {
  replyOperation: ReplyOperation;
  runFollowupTurn: FinalizeReplyAgentRunInput["runFollowupTurn"];
  guidance?: string;
}): boolean {
  if (replyOperation.staleExpiryReason === "rate_limited") {
    return false;
  }
  if (
    followupRun.stalledTurnRecovery ||
    followupRun.userTurnTranscriptRecorder?.hasPersisted() !== true
  ) {
    return false;
  }
  if (followupRun.operatorAuthority?.signal?.aborted) {
    return false;
  }
  const queuedRequest = !guidance && claimNextQueuedFollowupRequestFrom(queueKey, followupRun);
  if (queuedRequest) {
    queuedRequest.stalledTurnRecovery = true;
    followupRun.stalledTurnRecovery = true;
    queuedRequest.currentInboundContext = appendCurrentInboundContext(
      queuedRequest.currentInboundContext,
      [{ kind: "runtime-instruction", text: STALLED_TURN_GUIDANCE }],
    );
    return true;
  }
  if (followupRun.queuedFollowupReplyDisposition?.kind === "drop") {
    return false;
  }
  const enqueued = enqueueFollowupRun(
    queueKey,
    buildStalledTurnRecoveryRun(followupRun, guidance),
    resolvedQueue,
    "none",
    runFollowupTurn,
    false,
    {
      position: "front",
      storePath: followupRun.controllerInput?.mailbox.owner.target?.storeScope,
    },
  );
  if (enqueued) {
    followupRun.stalledTurnRecovery = true;
    scheduleFollowupDrainAfterReplyOperationClear({
      operation: replyOperation,
      queueKey,
      runFollowup: runFollowupTurn,
    });
  }
  return enqueued;
}

type ExecutePreparedReplyAgentRunInput = Omit<
  FinalizeReplyAgentRunInput,
  "activeSessionEntry" | "preflightCompactionApplied" | "execution" | "runId" | "runStartedAt"
> &
  Pick<
    RunReplyAgentParams,
    "blockReplyChunking" | "toolProgressDetail" | "transcriptCommandBody" | "typingMode"
  > & {
    admitUserTurn: (recorder?: UserTurnTranscriptRecorder) => Promise<void>;
    applyReplyToMode: (payload: ReplyPayload) => ReplyPayload;
    recordPendingDelivery: (delivery: PendingReplyDelivery) => Promise<void>;
    resolveVisibleReplyDelivery: () => Promise<boolean>;
    observeReplyDelivery?: () => Promise<void>;
    getActiveSessionEntry: () => SessionEntry | undefined;
    onCompactionNoticePayload: (payload: ReplyPayload) => void;
    preflightCompactionApplied: boolean;
    setRunFollowupTurn: (runner: FinalizeReplyAgentRunInput["runFollowupTurn"]) => void;
    shouldEmitToolOutput: () => boolean;
    shouldEmitToolResult: () => boolean;
    traceAgentPhase: <T>(name: string, run: () => Promise<T> | T) => Promise<T>;
  };

export async function executePreparedReplyAgentRun(
  context: ExecutePreparedReplyAgentRunInput,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const onAgentRunTerminalOutcome = context.opts?.onAgentRunTerminalOutcome;
  let terminalOutcome: AgentRunTerminalOutcome | undefined;
  let executionOutcome: AgentRunTerminalOutcome | undefined;
  const executionOpts = {
    ...context.opts,
    ...(context.observeReplyDelivery
      ? { onObservedReplyDelivery: context.observeReplyDelivery }
      : {}),
    onAgentRunTerminalOutcome: (outcome: AgentRunTerminalOutcome) => {
      terminalOutcome = combineAgentRunTerminalOutcomes(terminalOutcome, outcome);
    },
  };
  const activitySummaryCompletion =
    context.sessionKey && context.storePath
      ? getGatewayContextResolver(
          context.replyOperation,
        )?.()?.sessionActivitySummaries?.beginCompletion(
          {
            agentId: context.followupRun.run.agentId,
            key: context.sessionKey,
            storePath: context.storePath,
          },
          context.getActiveSessionEntry(),
        )
      : undefined;
  try {
    return await executePreparedReplyAgentRunWithCompletion(
      { ...context, activitySummaryCompletion },
      executionOpts,
      (outcome) => {
        executionOutcome = outcome;
      },
    );
  } catch (error) {
    if ((executionOutcome ?? terminalOutcome) === "failed") {
      context.replyOperation.fail("run_failed", error);
    } else if (terminalOutcome === "completed") {
      terminalOutcome = "failed";
    }
    throw error;
  } finally {
    activitySummaryCompletion?.release();
    if (terminalOutcome) {
      onAgentRunTerminalOutcome?.(terminalOutcome);
    }
  }
}

async function executePreparedReplyAgentRunWithCompletion(
  context: ExecutePreparedReplyAgentRunInput,
  executionOpts: ExecutePreparedReplyAgentRunInput["opts"],
  onExecutionOutcome: (outcome: AgentRunTerminalOutcome) => void,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const {
    activeSessionStore,
    admitUserTurn,
    recordPendingDelivery,
    defaultModel,
    followupRun,
    getActiveSessionEntry,
    opts,
    replyOperation,
    replyThreadingOverride,
    returnWithQueuedFollowupDrain,
    preflightCompactionApplied,
    sessionCtx,
    sessionKey,
    setRunFollowupTurn,
    storePath,
    toolProgressDetail,
    traceAgentPhase,
    typingMode,
  } = context;
  let activeSessionEntry = getActiveSessionEntry();

  const runFollowupTurn = createFollowupRunner({
    resolveGatewayContext: getGatewayContextResolver(replyOperation),
    opts,
    typingMode,
    sessionEntry: activeSessionEntry,
    sessionStore: activeSessionStore,
    sessionKey,
    storePath,
    defaultModel,
    toolProgressDetail,
  });
  setRunFollowupTurn(runFollowupTurn);

  replyOperation.setPhase("running");
  const runStartedAt = Date.now();
  await admitUserTurn(followupRun.userTurnTranscriptRecorder);
  activeSessionEntry = getActiveSessionEntry();
  const admittedGoalBudget = captureSessionGoalBudget(activeSessionEntry?.goal);
  await admitFollowupRunLifecycle(followupRun);
  const runOutcome = await withBeforeAgentReplyObserver(
    {
      beforeDispatch: async () => {
        replyOperation.abortSignal.throwIfAborted();
        return true;
      },
      afterDispatch: async (hookResult) => {
        if (!hookResult?.handled) {
          return hookResult;
        }
        await followupRun.userTurnTranscriptRecorder?.persistHandledReply?.();
        activeSessionEntry = getActiveSessionEntry();
        const hookReply = hookResult.reply ?? {};
        const hookFinalDeliveryText = buildRecoverablePendingFinalDeliveryText([hookReply]);
        const normalizedHookReplies = normalizePendingFinalDeliveryPayloads([hookReply]);
        if (sessionKey && storePath && normalizedHookReplies.length > 0) {
          const sourceReplyPolicy = resolveSourceReplyPolicy({
            ...context,
            sessionKey,
            sessionEntry: activeSessionEntry,
          });
          if (!sourceReplyPolicy.suppressDelivery) {
            const pendingFinalDeliveryIntentId = crypto.randomUUID();
            const pendingFinalDeliveryDeliveryId = crypto.randomUUID();
            setReplyPayloadMetadata(hookReply, {
              pendingFinalDeliveryCompletion: {
                agentId: followupRun.run.agentId,
                deliveryId: pendingFinalDeliveryDeliveryId,
                intentId: pendingFinalDeliveryIntentId,
                sessionId: replyOperation.sessionId,
                sessionKey,
                storePath,
              },
            });
            await recordPendingDelivery({
              text: hookFinalDeliveryText ?? "",
              intentId: pendingFinalDeliveryIntentId,
              deliveries: [{ id: pendingFinalDeliveryDeliveryId, state: "prepared" }],
              context: resolveReplyRunDeliveryContext({
                ...context,
                sessionKey,
                sessionEntry: activeSessionEntry,
              }),
            });
          }
        }
        activeSessionEntry = getActiveSessionEntry();
        return hookResult;
      },
    },
    () =>
      withCurrentUserTurnInput(followupRun.userTurnTranscriptRecorder, () =>
        traceAgentPhase("reply.run_agent_turn", () =>
          executeAgentTurn({
            ...context,
            opts: executionOpts,
            onExecutionOutcome,
            resolveVisibleReplyDelivery: context.resolveVisibleReplyDelivery,
            replyThreading: replyThreadingOverride ?? sessionCtx.ReplyThreading,
          }),
        ),
      ),
  );
  const operationSuperseded = isReplyOperationSuperseded(replyOperation);
  recordReplyOperationAgentTurn(
    followupRun.replyOperationRunStates,
    replyOperation,
    runOutcome.outcome,
  );
  activeSessionEntry = getActiveSessionEntry();

  if (runOutcome.outcome.kind !== "settled") {
    await accountAgentTurnCompaction({
      compaction: runOutcome.outcome.compaction,
      sessionStore: activeSessionStore,
      replyOperation,
    });
  }
  if (operationSuperseded) {
    return {};
  }
  if (runOutcome.outcome.kind !== "settled") {
    const goalUsage = prepareRejectedGoalUsage({
      outcome: runOutcome.outcome,
      admittedGoalBudget,
      followupRun,
    });
    if (goalUsage) {
      await withAgentTurnCompletion(
        {
          agentId: followupRun.run.agentId,
          storePath,
          sessionKey,
          entry: activeSessionEntry,
          writer: runOutcome.outcome.sessionWriter,
          operation: replyOperation,
          activitySummaryCompletion: context.activitySummaryCompletion,
          publish(entry) {
            activeSessionEntry = entry;
            if (activeSessionStore && sessionKey) {
              activeSessionStore[sessionKey] = entry;
            }
          },
        },
        async (completion) => {
          completion?.patch(goalUsage);
        },
      );
    }
    if (
      runOutcome.outcome.kind === "rejected" &&
      !replyOperation.result &&
      resolveReplyOperationRunState(opts)?.replyCompletion?.outcome !== "pending"
    ) {
      replyOperation.fail("run_failed", new Error("reply operation exited with final payload"));
    }
    return returnWithQueuedFollowupDrain(
      runOutcome.outcome.kind === "rejected"
        ? markPostCompactionModelFailurePayload(
            runOutcome.outcome.postCompactionModelFailure,
            runOutcome.outcome.payload,
          )
        : {},
    );
  }

  const execution = runOutcome.outcome;
  const result = await finalizeReplyAgentRun({
    ...context,
    opts: executionOpts,
    activeSessionEntry,
    admittedGoalBudget,
    preflightCompactionApplied,
    runFollowupTurn,
    execution,
    runId: runOutcome.runId,
    runStartedAt,
  });
  const { postCompactionModelFailure } = execution;
  if (Array.isArray(result)) {
    return result.map((payload) =>
      markPostCompactionModelFailurePayload(postCompactionModelFailure, payload),
    );
  }
  return result
    ? markPostCompactionModelFailurePayload(postCompactionModelFailure, result)
    : result;
}
