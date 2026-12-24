import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  prepareDispatchArguments,
  readDispatchCall,
} from "../../packages/agent-core/src/dispatch-call.js";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import {
  isToolCallDispatcherName,
  stripOpenClawMcpToolPrefix,
  unwrapToolCallForDisplay,
} from "./tool-display-call.js";
import {
  buildToolEffectReceipt,
  consumeToolReadReceipt,
  isMissingCatalogTarget,
  readToolEffectReceipt,
} from "./tool-effect-receipt.js";
import type { ToolErrorSummary } from "./tool-error-summary.js";
import { buildToolMutationState, isReplaySafeToolCall } from "./tool-mutation.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";
import { readToolResultDetails } from "./tool-result-error.js";
import { TOOL_DESCRIBE_RAW_TOOL_NAME, TOOL_SEARCH_RAW_TOOL_NAME } from "./tool-search-protocol.js";

const knowledgeRememberOwner = buildPluginToolMetadataKey("knowledge", "knowledge_remember");

function isToolDiscovery(toolName: string): boolean {
  const name = normalizeToolPolicyName(stripOpenClawMcpToolPrefix(toolName));
  return name === TOOL_SEARCH_RAW_TOOL_NAME || name === TOOL_DESCRIBE_RAW_TOOL_NAME;
}

function normalizeDispatchedToolName(toolName: string): string {
  return unwrapToolCallForDisplay({ name: "dispatch_action", args: { id: toolName } }).name;
}

function isBuiltInMessageTool(toolName: string, dispatchedTool?: Record<string, unknown>): boolean {
  if (normalizeLowercaseStringOrEmpty(toolName) !== "message") {
    return false;
  }
  if (!dispatchedTool) {
    return true;
  }
  return (
    normalizeLowercaseStringOrEmpty(
      typeof dispatchedTool.source === "string" ? dispatchedTool.source : "",
    ) === "openclaw" &&
    normalizeLowercaseStringOrEmpty(
      typeof dispatchedTool.sourceName === "string" ? dispatchedTool.sourceName : "",
    ) === "core"
  );
}

type NestedTargetFailure = {
  toolName: string;
  replaySafe: boolean;
  executionStarted: boolean;
  mutatingAction: boolean;
};

function readDispatchTarget(
  args: unknown,
): { id: string; input: Record<string, unknown> | undefined } | undefined {
  const call = readDispatchCall(prepareDispatchArguments(args));
  return "error" in call ? undefined : { id: call.id, input: asRecord(call.input) };
}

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

export function createToolTerminalObserver(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  let failedDispatchTarget: string | undefined;
  let lastToolErrorReplaySafe = false;
  let pendingCatalogMiss: ToolErrorSummary | undefined;
  const unresolvedPublications = new Map<string, ToolErrorSummary>();
  const nestedTargetFailures = new Map<string, NestedTargetFailure[]>();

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
    const isDispatch = isToolCallDispatcherName(observation.toolName);
    const dispatchedTool = isDispatch ? asRecord(details?.tool) : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const unwrappedDispatch = isDispatch
      ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments })
      : undefined;
    const dispatchTarget = isDispatch
      ? (readDispatchTarget(executedArguments) ?? readDispatchTarget(observation.arguments))
      : undefined;
    const settledToolName = isDispatch
      ? normalizeDispatchedToolName(
          typeof dispatchedTool?.name === "string"
            ? dispatchedTool.name
            : (dispatchTarget?.id ?? unwrappedDispatch?.name ?? observation.toolName),
        )
      : observation.toolName;
    const settledArguments = isDispatch
      ? (dispatchTarget?.input ?? asRecord(unwrappedDispatch?.args))
      : executedArguments;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const isBuiltInMessage = isBuiltInMessageTool(
      settledToolName,
      isDispatch ? (dispatchedTool ?? {}) : undefined,
    );
    const nestedFailuresForParent =
      observation.toolCallId && !observation.parentToolCallId
        ? nestedTargetFailures.get(observation.toolCallId)
        : undefined;
    if (observation.toolCallId && !observation.parentToolCallId) {
      nestedTargetFailures.delete(observation.toolCallId);
    }
    const nestedTargetFailure = isDispatch
      ? nestedFailuresForParent
          ?.toReversed()
          .find(
            (entry) =>
              normalizeLowercaseStringOrEmpty(entry.toolName) ===
              normalizeLowercaseStringOrEmpty(settledToolName),
          )
      : undefined;
    const preservesFailure =
      (!executionStarted && details?.status === "skipped" && details.deniedReason === "steering") ||
      (observation.outcome !== "failure" &&
        isBuiltInMessage &&
        projectPluginMessageDeliveryFact(targetResult)?.status === "suppressed");
    const isKnowledgeRemember = isDispatch
      ? details?.sideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const receipt = isKnowledgeRemember
      ? asRecord(readToolResultDetails(targetResult)?.receipt)
      : undefined;
    const requestId = typeof receipt?.requestId === "string" ? receipt.requestId : undefined;
    if (!preservesFailure && observation.outcome === "success" && executionStarted) {
      if (requestId && (receipt?.state === undefined || receipt.state === "published")) {
        unresolvedPublications.delete(requestId);
      }
      if (pendingCatalogMiss && !isToolDiscovery(observation.toolName)) {
        pendingCatalogMiss = undefined;
      }
    }
    if (!preservesFailure && observation.outcome === "failure") {
      const mutatingAction = executionStarted && mutation.mutatingAction;
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (executionStarted ? readTimeoutDiagnostic(observation.result) : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      const conflicted = executionStarted && receipt?.state === "conflict" ? requestId : undefined;
      const conflictMessage =
        isDispatch && conflicted
          ? extractToolErrorMessage({ content: asRecord(targetResult)?.content })
          : undefined;
      const effectiveExecutionStarted = nestedTargetFailure?.executionStarted ?? executionStarted;
      const effectiveMutatingAction = nestedTargetFailure?.mutatingAction ?? mutatingAction;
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
        executionStarted: effectiveExecutionStarted,
        mutatingAction: effectiveMutatingAction,
      };
      if (conflicted) {
        unresolvedPublications.set(conflicted, failure);
      } else if (isDispatch && isMissingCatalogTarget(observation.result)) {
        pendingCatalogMiss = failure;
      } else {
        const isMessageTool = isBuiltInMessage;
        const messageFileOutput = isMessageTool && settledArguments?.output === "file";
        const nextReplaySafe = isMessageTool
          ? !messageFileOutput && isReplaySafeToolCall(settledToolName, settledArguments)
          : isReplaySafeToolCall(observation.toolName, {});
        const keepsEarlierFailure =
          isMessageTool &&
          effectiveExecutionStarted &&
          nextReplaySafe &&
          lastToolError !== undefined &&
          (!lastToolErrorReplaySafe ||
            lastToolError.mutatingAction === true ||
            lastToolError.executionStarted === false);
        // A dispatched built-in message target already ran its own lifecycle
        // with post-hook arguments and outcome. Keep that failure instead of
        // reclassifying the wrapper request.
        const nestedMessageHandled =
          isDispatch && isMessageTool && nestedTargetFailure !== undefined;
        if (!keepsEarlierFailure && !nestedMessageHandled) {
          lastToolError = failure;
          failedDispatchTarget =
            typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
          lastToolErrorReplaySafe = nextReplaySafe;
        }
        if (observation.parentToolCallId) {
          const entries = nestedTargetFailures.get(observation.parentToolCallId) ?? [];
          entries.push({
            toolName: settledToolName,
            replaySafe: nextReplaySafe,
            executionStarted: effectiveExecutionStarted,
            mutatingAction: effectiveMutatingAction,
          });
          nestedTargetFailures.set(observation.parentToolCallId, entries);
        }
      }
    } else if (
      !preservesFailure &&
      lastToolError &&
      (lastToolError.unknownTool
        ? executionStarted
        : isToolCallDispatcherName(lastToolError.toolName)
          ? // A replay-safe read failure may clear after any later success.
            // Other dispatched failures keep target matching (#207541) so an
            // unrelated dispatch cannot clear them by sharing the wrapper name.
            (lastToolError.executionStarted &&
              !lastToolError.mutatingAction &&
              lastToolErrorReplaySafe &&
              executionStarted) ||
            (isDispatch &&
              (failedDispatchTarget === undefined || dispatchedToolId === failedDispatchTarget))
          : lastToolError.executionStarted &&
              !lastToolError.mutatingAction &&
              lastToolErrorReplaySafe
            ? executionStarted
            : normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
              normalizeLowercaseStringOrEmpty(observation.toolName))
    ) {
      lastToolError = undefined;
      lastToolErrorReplaySafe = false;
    }

    const unresolved =
      unresolvedPublications.values().next().value ?? lastToolError ?? pendingCatalogMiss;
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
