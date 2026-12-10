import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { readDispatchCall } from "../../packages/agent-core/src/dispatch-call.js";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeDispatchedTargetForToolCall,
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { resolveCoreToolFacts } from "./tool-catalog.js";
import { isToolCallDispatcherName, unwrapToolCallForDisplay } from "./tool-display-call.js";
import {
  buildToolEffectReceipt,
  consumeToolReadReceipt,
  readToolEffectReceipt,
} from "./tool-effect-receipt.js";
import type { ToolErrorSummary } from "./tool-error-summary.js";
import { buildToolMutationState, isReplaySafeToolCall } from "./tool-mutation.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";
import { readToolResultDetails } from "./tool-result-error.js";

const knowledgeRememberOwner = buildPluginToolMetadataKey("knowledge", "knowledge_remember");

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

function resolveDispatchedCoreToolName(
  dispatchedTool: Record<string, unknown> | undefined,
): string | undefined {
  if (!dispatchedTool) {
    return undefined;
  }
  const source = typeof dispatchedTool.source === "string" ? dispatchedTool.source : undefined;
  if (source !== undefined && source !== "openclaw") {
    return undefined;
  }
  const id = typeof dispatchedTool.id === "string" ? dispatchedTool.id.trim() : "";
  if (id) {
    return id.startsWith("openclaw:core:")
      ? id.slice("openclaw:core:".length) || undefined
      : undefined;
  }
  if (
    source === "openclaw" &&
    typeof dispatchedTool.name === "string" &&
    dispatchedTool.name.trim()
  ) {
    return dispatchedTool.name.trim();
  }
  return undefined;
}

function isBlindReplayCoreTool(toolName: string): boolean {
  return resolveCoreToolFacts(normalizeLowercaseStringOrEmpty(toolName))?.replay === "blind";
}

function isCatalogReadOnlyFailureRecoverable(toolName: string, args: unknown): boolean {
  return isReplaySafeToolCall(toolName, args) || isBlindReplayCoreTool(toolName);
}

/** Build one attempt-scoped facts-in/state-out terminal observer for every harness. */
export function createToolTerminalObserver(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  // The catalog tool a failed dispatch ran; unset when the catalog resolved no target.
  let failedDispatchTarget: string | undefined;
  let failedReadOnlyRecoverable = false;
  // Inspections and their own errors may settle while a publication is still blocked.
  const unresolvedPublications = new Map<string, ToolErrorSummary>();

  return (observation) => {
    const effectReceipt = readToolEffectReceipt(observation.result);
    const trackedExecutionStarted = observation.toolCallId
      ? consumeTrackedToolExecutionStarted(observation.toolCallId, runId)
      : undefined;
    const trackedArguments = observation.toolCallId
      ? peekAdjustedParamsForToolCall(observation.toolCallId, runId)
      : undefined;
    const executionPrevented = observation.toolCallId
      ? peekPreExecutionBlockedToolCall(observation.toolCallId, runId)
      : false;
    const executionStarted =
      (trackedExecutionStarted ?? observation.executionStarted ?? true) &&
      !executionPrevented &&
      effectReceipt?.state !== "not_started";
    const executedArguments = asRecord(trackedArguments) ?? asRecord(observation.arguments);
    const mutation = observation.ownerMutation
      ? buildToolMutationState(observation.toolName, executedArguments, {
          ownerKey: observation.ownerMutation.ownerKey,
        })
      : (observation.nativeMutation ??
        buildToolMutationState(observation.toolName, executedArguments));
    const readCompleted =
      observation.toolCallId !== undefined &&
      consumeToolReadReceipt(observation.result, {
        runId,
        toolName: observation.toolName,
        toolCallId: observation.toolCallId,
        arguments: executedArguments,
      }) &&
      executionStarted &&
      observation.outcome === "success" &&
      !mutation.mutatingAction;
    const replaySafe = readCompleted || (observation.replaySafe ?? mutation.replaySafe);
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
    const trackedDispatchedTarget =
      isDispatch && observation.toolCallId
        ? consumeDispatchedTargetForToolCall(observation.toolCallId, runId)
        : undefined;
    const dispatchedTool = isDispatch
      ? (asRecord(details?.tool) ?? trackedDispatchedTarget)
      : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const dispatchedSideEffectPluginId =
      details?.sideEffectPluginId ?? trackedDispatchedTarget?.sideEffectPluginId;
    const isKnowledgeRemember = isDispatch
      ? dispatchedSideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const receipt = isKnowledgeRemember
      ? asRecord(readToolResultDetails(targetResult)?.receipt)
      : undefined;
    const requestId = typeof receipt?.requestId === "string" ? receipt.requestId : undefined;
    if (
      !preservesFailure &&
      observation.outcome === "success" &&
      executionStarted &&
      requestId &&
      (receipt?.state === undefined || receipt.state === "published")
    ) {
      unresolvedPublications.delete(requestId);
    }
    if (!preservesFailure && observation.outcome === "failure") {
      const dispatchedCoreToolName = isDispatch
        ? resolveDispatchedCoreToolName(dispatchedTool)
        : undefined;
      const dispatchedCall =
        isDispatch && dispatchedCoreToolName && trackedDispatchedTarget === undefined
          ? readDispatchCall(executedArguments, (value) =>
              value === dispatchedToolId || value === dispatchedCoreToolName
                ? [typeof dispatchedToolId === "string" ? dispatchedToolId : dispatchedCoreToolName]
                : [],
            )
          : undefined;
      const hasDispatchedInput =
        trackedDispatchedTarget !== undefined ||
        Boolean(dispatchedCall && !("error" in dispatchedCall));
      const dispatchedInput =
        trackedDispatchedTarget !== undefined
          ? trackedDispatchedTarget.input
          : dispatchedCall && !("error" in dispatchedCall)
            ? dispatchedCall.input
            : undefined;
      const dispatchedTargetMutating =
        isDispatch && dispatchedCoreToolName
          ? Boolean(dispatchedSideEffectPluginId) ||
            (hasDispatchedInput &&
              buildToolMutationState(dispatchedCoreToolName, dispatchedInput).mutatingAction)
          : false;
      const mutatingAction =
        executionStarted && (mutation.mutatingAction || dispatchedTargetMutating);
      const dispatchedRecoverable =
        Boolean(dispatchedCoreToolName) &&
        !dispatchedSideEffectPluginId &&
        (hasDispatchedInput
          ? isCatalogReadOnlyFailureRecoverable(dispatchedCoreToolName!, dispatchedInput)
          : isBlindReplayCoreTool(dispatchedCoreToolName!));
      const readOnlyRecoverable =
        executionStarted &&
        !mutatingAction &&
        (isDispatch
          ? dispatchedRecoverable
          : isCatalogReadOnlyFailureRecoverable(observation.toolName, executedArguments ?? {}));
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (executionStarted ? readTimeoutDiagnostic(observation.result) : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      const conflicted = executionStarted && receipt?.state === "conflict" ? requestId : undefined;
      // A dispatch wraps the displayed target error. Keep the recovery message from its text.
      const conflictMessage =
        isDispatch && conflicted
          ? extractToolErrorMessage({ content: asRecord(targetResult)?.content })
          : undefined;
      const failure: ToolErrorSummary = {
        toolName: observation.toolName,
        ...(dispatchedToolName && dispatchedToolName !== observation.toolName
          ? { dispatchedToolName }
          : {}),
        ...(observation.meta ? { meta: observation.meta } : {}),
        ...observation.failure,
        ...(conflictMessage ? { error: conflictMessage } : {}),
        ...(conflicted
          ? {
              errorCode: "knowledge_publication_conflict",
              meta: conflicted,
              ...(isDispatch ? { dispatchedToolName: "knowledge_remember" } : {}),
            }
          : {}),
        ...(terminalDiagnostic ? { terminalDiagnostic } : {}),
        executionStarted,
        mutatingAction,
      };
      if (conflicted) {
        unresolvedPublications.set(conflicted, failure);
      } else {
        lastToolError = failure;
        failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
        failedReadOnlyRecoverable = readOnlyRecoverable;
      }
    } else if (
      !preservesFailure &&
      lastToolError &&
      (lastToolError.unknownTool
        ? executionStarted
        : failedReadOnlyRecoverable
          ? executionStarted
          : isToolCallDispatcherName(lastToolError.toolName)
            ? isDispatch &&
              (failedDispatchTarget === undefined || dispatchedToolId === failedDispatchTarget)
            : normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
              normalizeLowercaseStringOrEmpty(observation.toolName))
    ) {
      lastToolError = undefined;
      failedReadOnlyRecoverable = false;
    }

    const unresolved = unresolvedPublications.values().next().value ?? lastToolError;
    return {
      ...(unresolved ? { lastToolError: unresolved } : {}),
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
