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
import type { RunModelWorkState } from "./embedded-agent-runner/run/retry-budget.js";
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
import {
  observeCronExecRecovery,
  resolveCronExecDenial,
  type ToolErrorSummary,
} from "./tool-error-summary.js";
import { buildToolMutationState, isReplaySafeToolCall } from "./tool-mutation.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";
import { readToolResultDetails } from "./tool-result-error.js";
import { TOOL_DESCRIBE_RAW_TOOL_NAME, TOOL_SEARCH_RAW_TOOL_NAME } from "./tool-search-protocol.js";

const knowledgeRememberOwner = buildPluginToolMetadataKey("knowledge", "knowledge_remember");

function isToolDiscovery(toolName: string): boolean {
  const name = normalizeToolPolicyName(stripOpenClawMcpToolPrefix(toolName));
  return name === TOOL_SEARCH_RAW_TOOL_NAME || name === TOOL_DESCRIBE_RAW_TOOL_NAME;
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

const RECOVERABLE_SKILL_TOOLS = new Set(["skills_read", "skills_search"]);

function isRecoverableSkillToolName(toolName: string): boolean {
  return RECOVERABLE_SKILL_TOOLS.has(normalizeLowercaseStringOrEmpty(toolName));
}

export function createToolTerminalObserver(
  runId: string,
  cronWork?: RunModelWorkState,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  let failedDispatchTarget: string | undefined;
  let pendingCatalogMiss: ToolErrorSummary | undefined;
  let recoverableSkillError: ToolErrorSummary | undefined;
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
    const executionStartedConfirmed =
      (trackedExecutionStarted ?? observation.executionStarted) === true &&
      !executionPrevented &&
      effectReceipt?.state !== "not_started";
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
    const dispatchedCoreToolName = isDispatch
      ? resolveDispatchedCoreToolName(dispatchedTool)
      : undefined;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const isMessageTarget = isDispatch
      ? dispatchedCoreToolName === "message"
      : observation.toolName === "message";
    const preservesFailure =
      (!executionStarted && details?.status === "skipped" && details.deniedReason === "steering") ||
      (observation.outcome !== "failure" &&
        isMessageTarget &&
        projectPluginMessageDeliveryFact(targetResult)?.status === "suppressed");
    const isKnowledgeRemember = isDispatch
      ? dispatchedSideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const targetEffectReceipt = isDispatch ? readToolEffectReceipt(targetResult) : undefined;
    const targetExecutionStartedConfirmed = isDispatch
      ? executionStartedConfirmed &&
        trackedDispatchedTarget?.executionStartedConfirmed === true &&
        targetEffectReceipt?.state !== "not_started"
      : executionStartedConfirmed;
    const targetExecutionStarted = isDispatch
      ? executionStarted &&
        (trackedDispatchedTarget?.executionStarted ?? true) &&
        targetEffectReceipt?.state !== "not_started"
      : executionStarted;
    const receipt = isKnowledgeRemember
      ? asRecord(readToolResultDetails(targetResult)?.receipt)
      : undefined;
    const requestId = typeof receipt?.requestId === "string" ? receipt.requestId : undefined;
    if (!preservesFailure && observation.outcome === "success" && executionStarted) {
      if (cronWork) {
        observeCronExecRecovery(cronWork, observation.toolName, details);
      }
      if (requestId && (receipt?.state === undefined || receipt.state === "published")) {
        unresolvedPublications.delete(requestId);
      }
      if (pendingCatalogMiss && !isToolDiscovery(observation.toolName)) {
        pendingCatalogMiss = undefined;
      }
    }
    if (!preservesFailure && observation.outcome === "failure") {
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
        targetExecutionStarted && (mutation.mutatingAction || dispatchedTargetMutating);
      const dispatchedSkillRecoverable =
        trackedDispatchedTarget?.coreTool === true &&
        !dispatchedSideEffectPluginId &&
        isRecoverableSkillToolName(trackedDispatchedTarget.name);
      const skillLookupRecoverable =
        targetExecutionStartedConfirmed &&
        !mutatingAction &&
        (isDispatch
          ? dispatchedSkillRecoverable
          : observation.coreTool === true && isRecoverableSkillToolName(observation.toolName));
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (targetExecutionStarted ? readTimeoutDiagnostic(observation.result) : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      const conflicted =
        targetExecutionStarted && receipt?.state === "conflict" ? requestId : undefined;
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
        executionStarted: targetExecutionStarted,
        mutatingAction,
      };
      if (cronWork) {
        const denial = resolveCronExecDenial(failure);
        if (denial) {
          cronWork.pendingCronExecDenial = denial;
          cronWork.cronExecRecoveryReceipts = undefined;
        }
      }
      if (conflicted) {
        unresolvedPublications.set(conflicted, failure);
      } else if (isDispatch && isMissingCatalogTarget(observation.result)) {
        pendingCatalogMiss = failure;
      } else if (skillLookupRecoverable) {
        recoverableSkillError = failure;
      } else {
        lastToolError = failure;
        failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
      }
    } else if (!preservesFailure) {
      if (recoverableSkillError && targetExecutionStarted) {
        recoverableSkillError = undefined;
      }
      if (
        lastToolError &&
        (lastToolError.unknownTool
          ? executionStarted
          : isToolCallDispatcherName(lastToolError.toolName)
            ? isDispatch &&
              (failedDispatchTarget === undefined || dispatchedToolId === failedDispatchTarget)
            : lastToolError.executionStarted &&
                !lastToolError.mutatingAction &&
                isReplaySafeToolCall(lastToolError.toolName, {})
              ? executionStarted
              : normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
                normalizeLowercaseStringOrEmpty(observation.toolName))
      ) {
        lastToolError = undefined;
        failedDispatchTarget = undefined;
      }
    }

    const unresolved =
      unresolvedPublications.values().next().value ??
      lastToolError ??
      pendingCatalogMiss ??
      recoverableSkillError;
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
