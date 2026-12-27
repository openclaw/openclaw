import { hasPendingOrdinaryExecResult } from "../../agents/bash-process-registry.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import {
  isRequiredReplyExpectation,
  isSyntheticSourceReplyTurn,
} from "../../agents/reply-completion.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { matchesSessionTranscriptAddress } from "../../config/sessions/transcript-store-identity.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  captureCurrentExecRequestOwners,
  matchesExecRequestTurn,
  setExecRequestOwnersUnansweredUserReply,
  withExecRequestTurn,
} from "../../infra/exec-request-context.js";
import { recordMessageToolRunOutcome } from "../../infra/message-tool-run-outcome-store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import { hasSteeredReplyInput } from "../../sessions/session-controller.original-reply.js";
import { getRpcSourceForSignal } from "../../sessions/session-controller.rpc-sources.js";
import { getReplyOperationSessionTarget } from "../../sessions/session-controller.session-reader.js";
import type { VisibleWorkSession } from "../get-reply-options.types.js";
import { prepareReplyTurnRunSource } from "./agent-runner-admission.js";
import { resolveAgentTurnExecutionStatus } from "./agent-runner-execution-status.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import type { InteractionExecution } from "./session-event-handoff.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { resolveFollowupReplyExpectation } from "./source-reply-delivery-mode.js";
import { withVisibleWorkSessionReporter } from "./visible-work-sessions.js";

const messageToolOutcomeLog = createSubsystemLogger("auto-reply/message-tool-outcome");

async function reportSettledVisibleWorkSessions(
  params: AgentTurnParams,
  result: AgentTurnExecutionResult,
): Promise<void> {
  if (result.outcome.kind !== "settled" || !params.opts?.onVisibleWorkSessions) {
    return;
  }
  const sessions = new Map<string, VisibleWorkSession>();
  for (const spawn of result.outcome.result.acceptedSessionSpawns ?? []) {
    if (spawn.sessionUrl && !sessions.has(spawn.childSessionKey)) {
      sessions.set(spawn.childSessionKey, {
        sessionKey: spawn.childSessionKey,
        url: spawn.sessionUrl,
        ...(spawn.publicRead === true ? { publicRead: true } : {}),
        ...(spawn.label ? { label: spawn.label } : {}),
      });
    }
  }
  if (sessions.size > 0) {
    await params.opts.onVisibleWorkSessions([...sessions.values()]);
  }
}

function toAgentRunTerminalOutcome(
  executionStatus: ReturnType<typeof resolveAgentTurnExecutionStatus>,
): "completed" | "aborted" | "failed" {
  return executionStatus === "ok"
    ? "completed"
    : executionStatus === "cancelled"
      ? "aborted"
      : "failed";
}

async function recordAgentTurnExecutionOutcome(
  params: AgentTurnParams,
  result: AgentTurnExecutionResult | undefined,
  options?: { threw?: boolean },
): Promise<void> {
  const executionStatus = resolveAgentTurnExecutionStatus(result?.outcome);
  if (
    !(
      result?.outcome.kind === "rejected" &&
      resolveReplyOperationRunState(params.opts)?.replyCompletion?.outcome === "pending"
    )
  ) {
    const reportedOutcome = toAgentRunTerminalOutcome(executionStatus);
    params.opts?.onAgentRunTerminalOutcome?.(
      options?.threw && reportedOutcome === "completed" ? "failed" : reportedOutcome,
    );
  }
  const sourceReplyDeliveryMode =
    params.followupRun.run.sourceReplyDeliveryMode ?? params.opts?.sourceReplyDeliveryMode;
  if (sourceReplyDeliveryMode !== "message_tool_only") {
    return;
  }
  const sessionKey = params.sessionKey ?? params.followupRun.run.sessionKey;
  if (!sessionKey) {
    messageToolOutcomeLog.warn("message-tool-only run outcome missing session key", {
      runId: result?.runId ?? params.opts?.runId,
      agentId: params.followupRun.run.agentId,
    });
    return;
  }
  const outcome = result?.outcome;
  const resolved =
    outcome?.kind === "settled" || outcome?.kind === "rejected" ? outcome.resolved : undefined;
  const runStatus: "completed" | "errored" | "aborted" =
    executionStatus === "ok" ? "completed" : executionStatus === "failed" ? "errored" : "aborted";
  const toolDelivered =
    outcome?.kind === "settled" && hasCompletedSourceReplyDeliveryEvidence(outcome.result);
  if (toolDelivered && executionStatus === "ok" && params.replyOperation) {
    handoffCompletedSourceReply(params.replyOperation, params.followupRun);
  }
  const values = {
    runId: result?.runId ?? params.opts?.runId ?? "unknown",
    sessionKey,
    agentId: params.followupRun.run.agentId,
    provider: resolved?.provider ?? params.followupRun.run.provider,
    model: resolved?.model ?? params.followupRun.run.model,
    outcome: toolDelivered ? ("tool_delivered" as const) : ("mute" as const),
    runStatus,
    occurredAt: Date.now(),
    storePath: params.storePath,
  };
  try {
    if (await recordMessageToolRunOutcome(values)) {
      messageToolOutcomeLog.info("recorded message-tool-only run outcome", values);
    }
  } catch (error) {
    messageToolOutcomeLog.warn("failed to record message-tool-only run outcome", {
      ...values,
      error: formatErrorMessage(error),
    });
  }
}

async function recordSessionEventTerminalOutcome(
  event: SessionEventExecution | undefined,
  runId: string,
  result: AgentTurnExecutionResult | undefined,
  replyOperation: AgentTurnParams["replyOperation"],
): Promise<void> {
  const replyResult = replyOperation?.result;
  const failureCause = replyResult?.kind === "failed" ? replyResult.cause : undefined;
  await event?.onTerminal(
    runId,
    result?.outcome.kind === "aborted"
      ? "aborted"
      : result?.outcome.kind === "settled" && result.outcome.status === "ok"
        ? "completed"
        : "failed",
    result?.outcome.kind === "settled"
      ? { ...result.outcome.result, resolved: result.outcome.resolved, failureCause }
      : result?.outcome.kind === "rejected"
        ? { payloads: [result.outcome.payload], resolved: result.outcome.resolved, failureCause }
        : failureCause !== undefined
          ? { failureCause }
          : undefined,
  );
}

function shouldCaptureCompletedLateExecResult(outcome: AgentTurnExecutionResult["outcome"]) {
  return (
    outcome.kind === "settled" &&
    outcome.status === "ok" &&
    !outcome.result.meta?.yielded &&
    !outcome.result.meta?.continuationPending &&
    !outcome.result.unfinishedPlanSaved &&
    outcome.result.meta?.terminalReply?.disposition === "visible"
  );
}

function isInteractiveVisibleUserTurn(params: AgentTurnParams): boolean {
  const { followupRun } = params;
  const { run } = followupRun;
  if (
    run.silentExpected === true ||
    run.scheduledAutomation !== undefined ||
    run.internalEventExecution !== undefined ||
    followupRun.currentInboundEventKind === "room_event" ||
    isSyntheticSourceReplyTurn({
      inputProvenance: run.inputProvenance,
      scheduledAutomation: false,
    })
  ) {
    return false;
  }
  return isRequiredReplyExpectation(
    resolveFollowupReplyExpectation({
      queued: followupRun,
      config: run.config,
      operation: params.replyOperation,
    }),
  );
}

export function suppressPendingExecFailureNotice(params: AgentTurnParams, runId: string): boolean {
  const operation = params.replyOperation;
  const { controllerInput: input, run } = params.followupRun;
  const sessionKey = params.sessionKey ?? run.sessionKey;
  const completion = resolveReplyOperationRunState(params.opts)?.replyCompletion;
  const source = input ? getRpcSourceForSignal(runId, input.abortSignal) : undefined;
  if (
    !operation ||
    !input ||
    !sessionKey ||
    isSubagentSessionKey(sessionKey) ||
    !isInteractiveVisibleUserTurn(params) ||
    input.custody.rpcAccepted !== true ||
    source?.input !== input ||
    source?.adapter.kind !== "chat-send" ||
    input.sourceAdapter?.turnKind === "btw" ||
    input.abortSignal.aborted ||
    operation.abortSignal.aborted ||
    operation.admissionRetired ||
    operation.terminalProducerBlocked ||
    operation.sourceReplyDelivered ||
    hasSteeredReplyInput(operation) ||
    completion?.outcome === "delivered" ||
    completion?.outcome === "blocked" ||
    completion?.outcome === "silent" ||
    (run.sourceReplyDeliveryMode ?? params.opts?.sourceReplyDeliveryMode) === "message_tool_only"
  ) {
    return false;
  }
  const owners = captureCurrentExecRequestOwners();
  const owner = owners?.length === 1 ? owners[0] : undefined;
  const target = getReplyOperationSessionTarget(operation);
  if (
    !owner ||
    !target ||
    !matchesExecRequestTurn(owner.identity, { runId, sessionId: operation.sessionId }) ||
    !matchesSessionTranscriptAddress(owner.identity, {
      agentId: run.agentId,
      sessionKey,
      sessionId: operation.sessionId,
      storePath: target.storePath,
    }) ||
    !hasPendingOrdinaryExecResult(owner)
  ) {
    return false;
  }
  setExecRequestOwnersUnansweredUserReply(owners, true);
  params.opts?.onPendingContinuation?.();
  return true;
}

function hasSettledInTurnVisibleDelivery(
  params: AgentTurnParams,
  result: AgentTurnExecutionResult,
): boolean {
  if (result.outcome.kind !== "settled") {
    return false;
  }
  const { result: runResult, hasDirectlySentBlockReply } = result.outcome;
  if (runResult.didSendDeterministicApprovalPrompt === true) {
    return true;
  }
  if (runResult.sourceReplyDeliveryState === "pending") {
    return false;
  }
  if (result.outcome.status === "failed" && runResult.meta.suppressErrorNotice === true) {
    return hasCompletedSourceReplyDeliveryEvidence(runResult);
  }
  return (
    hasDirectlySentBlockReply === true ||
    params.blockReplyPipeline?.didStream() === true ||
    hasCompletedSourceReplyDeliveryEvidence(runResult)
  );
}

export async function runAgentTurnWithOutcome(
  params: AgentTurnParams,
  runId: string,
  run: () => Promise<AgentTurnExecutionResult>,
): Promise<AgentTurnExecutionResult> {
  const prepared = params.followupRun.run;
  const eventExecution: (SessionEventExecution & InteractionExecution) | undefined =
    prepared.internalEventExecution;
  const source = prepareReplyTurnRunSource(params, runId);
  let sourceContinuation: ReturnType<typeof prepareSourceReplyContinuation>;
  let completeLateExec: (() => Promise<void>) | undefined;
  let executionResult: AgentTurnExecutionResult | undefined;
  let outcomeRecorded = false;
  let eventTerminalRecorded = false;
  try {
    if (eventExecution) {
      eventExecution.assertCurrent?.();
      await eventExecution.beforeStart?.();
      if (eventExecution.readInteractionSenderName) {
        const senderName = eventExecution.readInteractionSenderName();
        params.sessionCtx.SenderName = senderName;
        prepared.senderName = senderName;
        if (prepared.requesterOrigin && prepared.requesterOrigin.senderName !== senderName) {
          prepared.requesterOrigin = captureRequesterOrigin({
            requesterOrigin: { ...prepared.requesterOrigin, senderName },
          });
        }
      }
      if (eventExecution.execSourceRunId && params.sessionKey?.includes(":subagent:")) {
        const { bindLateExecCompletion } =
          await import("../../agents/subagents/registry/subagent-late-exec-completion.js");
        const agentId = params.followupRun.run.agentId;
        const storePath = params.storePath;
        if (agentId && storePath) {
          completeLateExec = await bindLateExecCompletion({
            sourceRunId: eventExecution.execSourceRunId,
            continuationRunId: runId,
            child: chatRef({ agentId, storePath, sessionKey: params.sessionKey }),
            assertCurrent: () => {
              params.replyOperation?.abortSignal.throwIfAborted();
              eventExecution.assertCurrent?.();
            },
          });
        }
      }
      params.replyOperation?.abortSignal.throwIfAborted();
      eventExecution.assertCurrent?.();
    }
    source.claim();
    sourceContinuation = prepareSourceReplyContinuation(params, runId);
    const adapter = params.followupRun.controllerInput?.sourceAdapter;
    const result = await withExecRequestTurn(
      {
        identity: {
          runId,
          sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
          sessionId: params.followupRun.run.sessionId,
          agentId: params.followupRun.run.agentId,
          storePath: params.followupRun.controllerInput
            ? getSessionControllerSourceIdentity(params.followupRun.controllerInput).storePath
            : params.storePath,
          ...(adapter?.requester?.connectionId !== undefined
            ? { ownerConnId: adapter.requester.connectionId }
            : {}),
          ...(adapter?.requester?.deviceId !== undefined
            ? { ownerDeviceId: adapter.requester.deviceId }
            : {}),
          ...(adapter?.initiatingPersonalOperator
            ? { initiatingPersonalOperator: adapter.initiatingPersonalOperator }
            : {}),
          ...(adapter?.controlUiVisible !== undefined
            ? { controlUiVisible: adapter.controlUiVisible }
            : {}),
          ...(adapter?.turnKind ? { turnKind: adapter.turnKind } : {}),
        },
        owners: eventExecution?.execRequestOwners,
        continues: Boolean(eventExecution?.execRequestOwners?.length),
        abortSignal: params.replyOperation?.abortSignal ?? params.opts?.abortSignal,
      },
      async () => {
        const turnResult = await withVisibleWorkSessionReporter(
          {
            requesterSessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
            report: params.opts?.onVisibleWorkSessions,
          },
          run,
        );
        executionResult = turnResult;
        params.onExecutionOutcome?.(
          toAgentRunTerminalOutcome(resolveAgentTurnExecutionStatus(turnResult.outcome)),
        );
        const owners = captureCurrentExecRequestOwners();
        if (hasSettledInTurnVisibleDelivery(params, turnResult)) {
          setExecRequestOwnersUnansweredUserReply(owners, false);
        } else if (turnResult.outcome.kind !== "aborted" && isInteractiveVisibleUserTurn(params)) {
          setExecRequestOwnersUnansweredUserReply(owners, true);
        }
        if (owners?.length) {
          params.opts?.onExecRequestOwnersCaptured?.(owners);
        }
        return turnResult;
      },
    );
    if (completeLateExec && shouldCaptureCompletedLateExecResult(result.outcome)) {
      await completeLateExec();
    }
    const automation = params.followupRun.run.scheduledAutomation;
    const invocation = automation
      ? getAgentRunContext(runId)?.cronRunsByJobId?.get(automation.job.id)
      : undefined;
    if (automation && invocation) {
      invocation.closed = true;
      if (result.outcome.kind === "settled") {
        result.outcome.automation = {
          result: invocation.result,
          includeReasoning:
            automation.job.payload.kind === "agentTurn" &&
            automation.job.payload.includeReasoning === true,
        };
      }
    }
    await sourceContinuation?.settle(result);
    await reportSettledVisibleWorkSessions(params, result);
    outcomeRecorded = true;
    await recordAgentTurnExecutionOutcome(params, result);
    eventTerminalRecorded = true;
    await recordSessionEventTerminalOutcome(eventExecution, runId, result, params.replyOperation);
    return result;
  } catch (error) {
    eventExecution?.onFailed?.(error);
    if (!outcomeRecorded) {
      outcomeRecorded = true;
      await recordAgentTurnExecutionOutcome(params, executionResult, { threw: true });
    }
    if (!eventTerminalRecorded) {
      eventTerminalRecorded = true;
      await recordSessionEventTerminalOutcome(
        eventExecution,
        runId,
        undefined,
        params.replyOperation,
      );
    }
    throw error;
  } finally {
    try {
      source.close();
    } finally {
      sourceContinuation?.close();
    }
  }
}
