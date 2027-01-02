import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "./embedded-agent-runner/execution-phase.js";
import type { RunModelWorkState } from "./embedded-agent-runner/run/retry-budget.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { buildProcessTerminalDiagnostic } from "./process-terminal-diagnostic.js";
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
import {
  buildToolMutationState,
  isReplaySafeToolCall,
  mayLeaveEffect,
  readWritesFile,
} from "./tool-mutation.js";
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

export function trackToolEffects(runId: string) {
  const openCalls = new Map<string, EmbeddedAgentExecutionPhaseInfo>();
  let changed = false;
  const openCallMayChange = (
    id: string,
    { tool = "", toolCallId }: EmbeddedAgentExecutionPhaseInfo,
  ) => {
    if (isToolCallDispatcherName(tool) || peekPreExecutionBlockedToolCall(id, runId)) {
      return false;
    }
    const args = peekAdjustedParamsForToolCall(id, runId) ?? (toolCallId ? undefined : {});
    return args === undefined || mayLeaveEffect(tool, args);
  };
  return {
    start(info: EmbeddedAgentExecutionPhaseInfo) {
      if (info.phase !== "tool_execution_started") {
        return;
      }
      const id = info.toolCallId || info.itemId;
      const resultUnmatchable = id ? openCalls.has(id) : openCallMayChange("", info);
      changed ||= resultUnmatchable;
      if (id) {
        openCalls.set(id, info);
      }
    },
    finish: (toolCallId: string, sideEffectEvidence: boolean) => {
      openCalls.delete(toolCallId);
      changed ||= sideEffectEvidence;
    },
    recordAttempt: (sideEffectEvidence: boolean) => {
      changed ||= sideEffectEvidence;
    },
    mayHaveChanged: () =>
      changed || [...openCalls].some(([id, info]) => openCallMayChange(id, info)),
  };
}

export function createToolTerminalObserver(
  runId: string,
  cronWork?: RunModelWorkState,
  onFinished?: (toolCallId: string, sideEffectEvidence: boolean) => void,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  let failedDispatchTarget: string | undefined;
  let pendingCatalogMiss: ToolErrorSummary | undefined;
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
    const certifiedRead = readCompleted || effectReceipt?.state === "read_completed";
    const replaySafe = certifiedRead || (observation.replaySafe ?? mutation.replaySafe);
    const details = readToolResultDetails(observation.result);
    const preservesFailure =
      (!executionStarted && details?.status === "skipped" && details.deniedReason === "steering") ||
      (observation.outcome !== "failure" &&
        observation.toolName === "message" &&
        projectPluginMessageDeliveryFact(observation.result)?.status === "suppressed");
    const isDispatch = isToolCallDispatcherName(observation.toolName);
    const dispatchedTool = isDispatch ? asRecord(details?.tool) : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const isKnowledgeRemember = isDispatch
      ? details?.sideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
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
      const mutatingAction = executionStarted && mutation.mutatingAction;
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (executionStarted
          ? (buildProcessTerminalDiagnostic(
              observation.toolName,
              executedArguments ?? {},
              observation.result,
            ) ?? readTimeoutDiagnostic(observation.result))
          : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      const conflicted = executionStarted && receipt?.state === "conflict" ? requestId : undefined;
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
      } else {
        lastToolError = failure;
        failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
      }
    } else if (
      !preservesFailure &&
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
    }

    const wroteFile = !certifiedRead && readWritesFile(observation.toolName, executedArguments);
    onFinished?.(observation.toolCallId ?? "", executionStarted && (!replaySafe || wroteFile));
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
