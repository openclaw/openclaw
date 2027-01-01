import { getRuntimeConfigSnapshot } from "../../config/config.js";
import { truncateDiagnosticContent } from "../../infra/diagnostic-content.js";
import {
  diagnosticErrorCategory,
  diagnosticErrorFailureKind,
  diagnosticErrorMessage,
} from "../../infra/diagnostic-error-metadata.js";
import {
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticHarnessRunErrorEvent,
} from "../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  freezeDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { hasDiagnosticTracePropagationConsumer } from "../../infra/diagnostic-trace-propagation.js";
import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.identity.js";
import { resolveDiagnosticModelResponse } from "../diagnostic-model-response.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent-runner.js";
import { isSignalTimeoutReason, isTimeoutError } from "../failover-error.js";
import { subscribeAgentCommentaryDiagnostics } from "../harness/commentary-diagnostics.js";
import { emitHarnessRunStarted } from "../harness/run-diagnostics.js";
import type { RunCliAgentParams } from "./types.js";

type ClaudeCliRunPhase = DiagnosticHarnessRunErrorEvent["phase"];

export type ClaudeCliRunDiagnosticLifecycle = {
  setPhase: (phase: ClaudeCliRunPhase) => void;
  setExecutionContext: (context: Pick<RunCliAgentParams, "agentId" | "config">) => void;
  publishCapturedContent: (content: { userPrompt?: string; finalResponse?: string }) => void;
  publishResultContent: (result: EmbeddedAgentRunResult) => void;
};

type ClaudeCliRunDiagnosticParams = Pick<
  RunCliAgentParams,
  | "abortSignal"
  | "agentId"
  | "inputProvenance"
  | "replyOperation"
  | "messageChannel"
  | "messageProvider"
  | "model"
  | "modelProvider"
  | "runId"
  | "sessionId"
  | "sessionKey"
  | "trigger"
  | "isolatedCompletionPurpose"
>;

function createHarnessTrace(params: ClaudeCliRunDiagnosticParams) {
  const { replyOperation, inputProvenance } = params;
  if (
    (params.isolatedCompletionPurpose ?? params.trigger) === "user" &&
    replyOperation &&
    !inputProvenance?.sourceTool &&
    !isHostGeneratedInputProvenance(inputProvenance) &&
    hasDiagnosticTracePropagationConsumer()
  ) {
    const claim = getSessionControllerEntryForOperation(replyOperation).mailbox?.claim;
    const input = claim?.operation === replyOperation ? claim.inputs.at(-1) : undefined;
    if (input) {
      return input.diagnosticTrace
        ? createChildDiagnosticTraceContext(input.diagnosticTrace)
        : createDiagnosticTraceContext();
    }
  }
  return createDiagnosticTraceContextFromActiveScope();
}

function diagnosticBase(params: ClaudeCliRunDiagnosticParams, trace: DiagnosticTraceContext) {
  const channel = params.messageChannel ?? params.messageProvider;
  const trigger = params.isolatedCompletionPurpose ?? params.trigger;
  return {
    runId: params.runId,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionId: params.sessionId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    provider: params.modelProvider ?? "anthropic",
    ...(params.model ? { model: params.model } : {}),
    ...(trigger ? { trigger } : {}),
    ...(channel ? { channel } : {}),
    trace,
  };
}

export async function runClaudeCliAgentTurnWithDiagnostics(
  params: ClaudeCliRunDiagnosticParams,
  run: (lifecycle: ClaudeCliRunDiagnosticLifecycle) => Promise<EmbeddedAgentRunResult>,
): Promise<EmbeddedAgentRunResult> {
  const harnessTrace = freezeDiagnosticTraceContext(createHarnessTrace(params));
  const runTrace = freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(harnessTrace));
  const harnessBase = {
    ...diagnosticBase(params, harnessTrace),
    harnessId: "claude-cli",
  };
  const runBase = diagnosticBase(params, runTrace);
  const startedAt = Date.now();
  let phase: ClaudeCliRunPhase = "prepare";
  let unsubscribeCommentary: (() => void) | undefined;
  const contentCapturePolicy = resolveDiagnosticModelContentCapturePolicy(
    getRuntimeConfigSnapshot(),
  );
  let capturedContent: { userPrompt?: string; finalResponse?: string } | undefined;
  const completionPrivateData = (
    contentField: "messageContent" | "harnessContent",
    errorMessage?: string,
  ) => {
    const content =
      capturedContent && Object.keys(capturedContent).length > 0 ? capturedContent : undefined;
    return errorMessage || content
      ? {
          ...(errorMessage ? { errorMessage } : {}),
          ...(content ? { [contentField]: content } : {}),
        }
      : undefined;
  };
  const lifecycle: ClaudeCliRunDiagnosticLifecycle = {
    setPhase: (nextPhase) => {
      phase = nextPhase;
    },
    setExecutionContext: ({ agentId, config }) => {
      if (agentId) {
        harnessBase.agentId = agentId;
        runBase.agentId = agentId;
      }
      unsubscribeCommentary?.();
      unsubscribeCommentary = subscribeAgentCommentaryDiagnostics(config, harnessBase);
    },
    publishResultContent: (result) => {
      if (!contentCapturePolicy.outputMessages) {
        return;
      }
      lifecycle.publishCapturedContent({
        finalResponse: resolveDiagnosticModelResponse(result),
      });
    },
    publishCapturedContent: (content) => {
      capturedContent = {
        ...capturedContent,
        ...(content.userPrompt !== undefined && contentCapturePolicy.inputMessages
          ? { userPrompt: truncateDiagnosticContent(content.userPrompt) }
          : {}),
        ...(content.finalResponse !== undefined && contentCapturePolicy.outputMessages
          ? { finalResponse: truncateDiagnosticContent(content.finalResponse) }
          : {}),
      };
    },
  };

  emitHarnessRunStarted(harnessBase);
  emitTrustedDiagnosticEvent({
    type: "run.started",
    ...runBase,
  });

  try {
    const result = await runWithDiagnosticTraceContext(runTrace, () => run(lifecycle));
    const runOutcome =
      result.meta.livenessState === "blocked"
        ? "blocked"
        : result.meta.aborted === true
          ? "aborted"
          : result.meta.error
            ? "error"
            : "completed";
    const resultErrorMessage = result.meta.error?.message;
    const runErrorMessage = runOutcome === "error" ? resultErrorMessage : undefined;
    const harnessOutcome =
      result.meta.timeoutPhase !== undefined
        ? "timed_out"
        : runOutcome === "blocked"
          ? "error"
          : runOutcome;
    emitTrustedDiagnosticEventWithPrivateData(
      {
        type: "run.completed",
        ...runBase,
        durationMs: Date.now() - startedAt,
        outcome: runOutcome,
        ...(runOutcome === "blocked" ? { blockedBy: "before_agent_run" } : {}),
        ...(runOutcome === "error" && result.meta.error
          ? { errorCategory: result.meta.error.kind }
          : {}),
      },
      completionPrivateData("messageContent", runErrorMessage),
    );
    emitTrustedDiagnosticEventWithPrivateData(
      {
        type: "harness.run.completed",
        ...harnessBase,
        durationMs: Date.now() - startedAt,
        outcome: harnessOutcome,
        ...(harnessOutcome === "error"
          ? { errorCategory: runOutcome === "blocked" ? "hook_block" : result.meta.error?.kind }
          : {}),
        ...(result.meta.yielded !== undefined ? { yieldDetected: result.meta.yielded } : {}),
      },
      completionPrivateData(
        "harnessContent",
        runOutcome === "error" || runOutcome === "blocked" ? resultErrorMessage : undefined,
      ),
    );
    return result.diagnosticTrace ? result : { ...result, diagnosticTrace: harnessTrace };
  } catch (error) {
    const errorMessage = diagnosticErrorMessage(error);
    const failureKind = diagnosticErrorFailureKind(error);
    const harnessOutcome =
      failureKind === "timeout"
        ? "timed_out"
        : failureKind === "aborted" || params.abortSignal?.aborted
          ? params.abortSignal?.aborted && isSignalTimeoutReason(params.abortSignal.reason)
            ? "timed_out"
            : "aborted"
          : isTimeoutError(error)
            ? "timed_out"
            : "error";
    emitTrustedDiagnosticEventWithPrivateData(
      {
        type: "run.completed",
        ...runBase,
        durationMs: Date.now() - startedAt,
        outcome: harnessOutcome === "error" ? "error" : "aborted",
        ...(harnessOutcome === "error" ? { errorCategory: diagnosticErrorCategory(error) } : {}),
      },
      completionPrivateData("messageContent", errorMessage),
    );
    if (harnessOutcome === "error") {
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "harness.run.error",
          ...harnessBase,
          durationMs: Date.now() - startedAt,
          phase,
          errorCategory: diagnosticErrorCategory(error),
        },
        completionPrivateData("harnessContent", errorMessage),
      );
    } else {
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "harness.run.completed",
          ...harnessBase,
          durationMs: Date.now() - startedAt,
          outcome: harnessOutcome,
        },
        completionPrivateData("harnessContent"),
      );
    }
    throw error;
  } finally {
    unsubscribeCommentary?.();
  }
}
