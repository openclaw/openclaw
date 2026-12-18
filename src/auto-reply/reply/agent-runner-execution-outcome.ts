import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import { isRequiredReplyExpectation } from "../../agents/reply-completion.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withExecRequestTurn } from "../../infra/exec-request-context.js";
import { recordMessageToolRunOutcome } from "../../infra/message-tool-run-outcome-store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { isExecCompletionInputProvenance } from "../../sessions/input-provenance.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import { hasSteeredReplyInput } from "../../sessions/session-controller.original-reply.js";
import { getRpcSourceForSignal } from "../../sessions/session-controller.rpc-sources.js";
import type { VisibleWorkSession } from "../get-reply-options.types.js";
import { prepareReplyTurnRunSource } from "./agent-runner-admission.js";
import { resolveAgentTurnExecutionStatus } from "./agent-runner-execution-status.js";
import type { AgentTurnExecutionResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import { handoffCompletedSourceReply } from "./queue/drain.js";
import {
  resolveReplyOperationRunState,
  resolveReplySessionEventDelivery,
} from "./reply-operation-run-state.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { withVisibleWorkSessionReporter } from "./visible-work-sessions.js";

const messageToolOutcomeLog = createSubsystemLogger("auto-reply/message-tool-outcome");
const execWakeLog = createSubsystemLogger("auto-reply/exec-wake");

function captureFailedSourceReplyOwed(params: AgentTurnParams) {
  const operation = params.replyOperation;
  const { controllerInput: input, replyOperationRunStates, run } = params.followupRun;
  const state = replyOperationRunStates?.length === 1 ? replyOperationRunStates[0] : undefined;
  if (
    !operation ||
    !state ||
    !input?.protocolRunId ||
    input.custody.rpcAccepted !== true ||
    getRpcSourceForSignal(input.protocolRunId, input.abortSignal)?.adapter.kind !== "chat-send" ||
    run.internalEventExecution ||
    (run.inputProvenance && run.inputProvenance.kind !== "external_user") ||
    (run.sourceReplyDeliveryMode ?? params.opts?.sourceReplyDeliveryMode) === "message_tool_only" ||
    !isRequiredReplyExpectation(run.terminalReplyExpectation)
  ) {
    return undefined;
  }
  return () => {
    const owed =
      input.phase === "consumed" &&
      !input.abortSignal.aborted &&
      !operation.abortSignal.aborted &&
      !hasSteeredReplyInput(operation) &&
      operation.result?.kind === "failed" &&
      operation.result.code === "run_failed" &&
      !operation.sourceReplyDelivered &&
      state.agentTurnOwner === operation &&
      isRequiredReplyExpectation(state.replyCompletion?.expectation) &&
      state.replyCompletion?.outcome === "missing";
    if (!owed && execWakeLog.isEnabled("debug")) {
      const result = operation.result;
      execWakeLog.debug("exec-wake required-result source not owed", {
        consumed: input.phase === "consumed",
        inputAborted: input.abortSignal.aborted,
        operationAborted: operation.abortSignal.aborted,
        steered: hasSteeredReplyInput(operation),
        resultKind: result?.kind ?? null,
        resultCode: result?.kind === "failed" || result?.kind === "aborted" ? result.code : null,
        sourceDelivered: operation.sourceReplyDelivered,
        ownerMatch: state.agentTurnOwner === operation,
        replyExpectation: state.replyCompletion?.expectation ?? null,
        replyOutcome: state.replyCompletion?.outcome ?? null,
      });
    }
    return owed;
  };
}

async function recordAgentTurnExecutionOutcome(
  params: AgentTurnParams,
  result: AgentTurnExecutionResult | undefined,
): Promise<void> {
  if (result?.outcome.kind === "settled" && params.opts?.onVisibleWorkSessions) {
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
  const executionStatus = resolveAgentTurnExecutionStatus(result?.outcome);
  if (
    !(
      result?.outcome.kind === "rejected" &&
      resolveReplyOperationRunState(params.opts)?.replyCompletion?.outcome === "pending"
    )
  ) {
    params.opts?.onAgentRunTerminalOutcome?.(
      executionStatus === "ok"
        ? "completed"
        : executionStatus === "cancelled"
          ? "aborted"
          : "failed",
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

export async function runAgentTurnWithOutcome(
  params: AgentTurnParams,
  runId: string,
  run: () => Promise<AgentTurnExecutionResult>,
): Promise<AgentTurnExecutionResult> {
  const runSettings = params.followupRun.run;
  const eventExecution = runSettings.internalEventExecution;
  const source = prepareReplyTurnRunSource(params, runId);
  let sourceContinuation: ReturnType<typeof prepareSourceReplyContinuation>;
  let completeLateExec: (() => Promise<void>) | undefined;
  let terminalRecorded = false;
  try {
    if (eventExecution) {
      eventExecution.assertCurrent?.();
      await eventExecution.beforeStart?.();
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
      if (isExecCompletionInputProvenance(runSettings.inputProvenance)) {
        const deliveryEnabled =
          resolveReplySessionEventDelivery(params.opts, runSettings) !== false;
        const deliveryMode = deliveryEnabled
          ? (runSettings.sourceReplyDeliveryMode ?? params.opts?.sourceReplyDeliveryMode)
          : undefined;
        const eligible = deliveryEnabled && deliveryMode !== "message_tool_only";
        const owed = eligible ? eventExecution.failedExecSourceReplyOwed?.() : undefined;
        if (owed) {
          runSettings.terminalReplyExpectation = "result-required";
        }
        if (execWakeLog.isEnabled("debug")) {
          execWakeLog.debug("exec-wake required-result decision", {
            source: "exec",
            deliveryEnabled,
            messageToolOnly: deliveryMode === "message_tool_only",
            eligible,
            readerPresent: eventExecution.failedExecSourceReplyOwed !== undefined,
            readerPositive: owed ?? null,
            applied: owed === true,
          });
        }
      }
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
        failedSourceReplyOwed: captureFailedSourceReplyOwed(params),
      },
      () =>
        withVisibleWorkSessionReporter(
          {
            requesterSessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
            report: params.opts?.onVisibleWorkSessions,
          },
          run,
        ),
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
    await recordAgentTurnExecutionOutcome(params, result);
    terminalRecorded = true;
    await recordSessionEventTerminalOutcome(eventExecution, runId, result, params.replyOperation);
    return result;
  } catch (error) {
    eventExecution?.onFailed?.(error);
    if (!terminalRecorded) {
      await recordAgentTurnExecutionOutcome(params, undefined);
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
