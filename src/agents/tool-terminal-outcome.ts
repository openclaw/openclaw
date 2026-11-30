import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { isToolCallDispatcherName, unwrapToolCallForDisplay } from "./tool-display-call.js";
import { buildToolEffectReceipt, settleToolEffectReceipt } from "./tool-effect-receipt.js";
import type { ToolErrorSummary } from "./tool-error-summary.js";
import { buildToolMutationState } from "./tool-mutation.js";
import { readToolResultDetails } from "./tool-result-error.js";

function readTimeoutDiagnostic(result: unknown): ToolErrorSummary["terminalDiagnostic"] {
  const details = readToolResultDetails(result);
  const timeoutMs = details?.timeoutMs;
  if (
    details?.timedOut !== true ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return undefined;
  }
  return {
    kind: "timeout",
    timeoutMs,
    ...(details.partial === true && Array.isArray(details.results) && details.results.length > 0
      ? { partialResults: details.results.length }
      : {}),
  };
}

/** Build one attempt-scoped facts-in/state-out terminal observer for every harness. */
export function createToolTerminalObserver(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  // The catalog tool a failed dispatch ran; unset when the catalog resolved no target.
  let failedDispatchTarget: string | undefined;

  return (observation) => {
    const trackedExecutionStarted = observation.toolCallId
      ? consumeTrackedToolExecutionStarted(observation.toolCallId, runId)
      : undefined;
    const trackedArguments = observation.toolCallId
      ? peekAdjustedParamsForToolCall(observation.toolCallId, runId)
      : undefined;
    const executionPrevented = observation.toolCallId
      ? peekPreExecutionBlockedToolCall(observation.toolCallId, runId)
      : false;
    const executedArguments = asRecord(trackedArguments) ?? asRecord(observation.arguments);
    const entered =
      (trackedExecutionStarted ?? observation.executionStarted ?? true) && !executionPrevented;
    const mutation = observation.ownerMutation
      ? buildToolMutationState(observation.toolName, executedArguments, {
          ownerKey: observation.ownerMutation.ownerKey,
        })
      : (observation.nativeMutation ??
        buildToolMutationState(observation.toolName, executedArguments));
    const effectReceipt = settleToolEffectReceipt(
      observation.result,
      observation.toolCallId
        ? {
            runId,
            toolName: observation.toolName,
            toolCallId: observation.toolCallId,
            arguments: executedArguments,
            successfulRead:
              entered &&
              observation.outcome === "success" &&
              // A mixed tool defaults to mutating. Only a receipt for its exact call overrides that default.
              !observation.nativeMutation?.mutatingAction &&
              (observation.ownerMutation !== undefined || !mutation.mutatingAction),
          }
        : undefined,
    );
    const executionStarted = entered && effectReceipt?.state !== "not_started";
    const replaySafe =
      effectReceipt?.state === "read_completed" ||
      (effectReceipt?.state !== "uncertain" && (observation.replaySafe ?? mutation.replaySafe));
    const details = readToolResultDetails(observation.result);
    // Steering skips and handled message omissions neither fail nor recover earlier work.
    const preservesFailure =
      (!executionStarted && details?.status === "skipped" && details.deniedReason === "steering") ||
      (observation.outcome !== "failure" &&
        observation.toolName === "message" &&
        projectPluginMessageDeliveryFact(observation.result)?.status === "suppressed");
    // The dispatcher reports the catalog tool its argument reader resolved, so recovery keys
    // on the target the dispatcher ran, not on its own reading of the arguments.
    const isDispatch = isToolCallDispatcherName(observation.toolName);
    const dispatchedToolId = isDispatch ? asRecord(details?.tool)?.id : undefined;
    if (!preservesFailure && observation.outcome === "failure") {
      const mutatingAction = executionStarted && mutation.mutatingAction;
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (executionStarted ? readTimeoutDiagnostic(observation.result) : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
      lastToolError = {
        toolName: observation.toolName,
        ...(dispatchedToolName && dispatchedToolName !== observation.toolName
          ? { dispatchedToolName }
          : {}),
        ...(observation.meta ? { meta: observation.meta } : {}),
        ...observation.failure,
        ...(terminalDiagnostic ? { terminalDiagnostic } : {}),
        executionStarted,
        mutatingAction,
      };
    } else if (
      !preservesFailure &&
      lastToolError &&
      // A call to a missing tool did nothing and has no name a retry could reuse, so the
      // next successful executed call recovers it. A dispatch recovers by its catalog target;
      // one the catalog did not resolve has no target to retry, so any later dispatch
      // recovers it. Otherwise only the same tool recovers.
      (lastToolError.unknownTool
        ? executionStarted
        : isToolCallDispatcherName(lastToolError.toolName)
          ? isDispatch &&
            (failedDispatchTarget === undefined || dispatchedToolId === failedDispatchTarget)
          : normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
            normalizeLowercaseStringOrEmpty(observation.toolName))
    ) {
      lastToolError = undefined;
    }

    return {
      ...(lastToolError ? { lastToolError } : {}),
      executionStarted,
      ...(executedArguments ? { executedArguments } : {}),
      sideEffectEvidence: executionStarted && !replaySafe,
      effectReceipt:
        effectReceipt ??
        buildToolEffectReceipt({
          executionStarted,
          mutatingAction: mutation.mutatingAction,
          replaySafe,
          outcome: observation.outcome,
        }),
    };
  };
}
