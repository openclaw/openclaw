import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { readFileCheckpoint } from "./file-checkpoint-receipt.js";
import { readSearchPoll, type SearchPoll } from "./shell-call-receipt.js";
import {
  isToolCallDispatcherName,
  stripOpenClawMcpToolPrefix,
  unwrapToolCallForDisplay,
} from "./tool-display-call.js";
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

type SearchRecord = { poll: SearchPoll; failure?: ToolErrorSummary; handled: boolean };

function launchedAfter(a: SearchPoll, b: SearchPoll) {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.startOrder > b.startOrder);
}

/** Build one attempt-scoped facts-in/state-out terminal observer for every harness. */
export function createToolTerminalObserver(
  runId: string,
  isCron = false,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  const searches = new Map<string, SearchRecord[]>();
  const recordSearch = (poll: SearchPoll, failure?: ToolErrorSummary) => {
    const history = searches.get(poll.key) ?? [];
    let index = 0,
      hasUnresolvedTimeout = false;
    for (const record of history) {
      if (record.poll.process === poll.process || launchedAfter(record.poll, poll)) {
        break;
      }
      if (record.poll.kind !== "failed") {
        hasUnresolvedTimeout = record.poll.kind !== "completed";
      }
      index++;
    }
    const existing = history[index];
    const handled = hasUnresolvedTimeout || poll.kind === "partial" || poll.kind === "timeout";
    if (existing?.poll.process !== poll.process) {
      history.splice(index, 0, { poll, failure, handled });
      searches.set(poll.key, history);
    } else {
      existing.handled ||= handled;
      if (!existing.handled || (existing.poll.kind === "timeout" && poll.kind === "partial")) {
        existing.poll = poll;
        existing.failure = failure;
      }
      return existing.handled;
    }
    return handled;
  };
  // The catalog tool a failed dispatch ran; unset when the catalog resolved no target.
  let failedDispatchTarget: string | undefined;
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
    const dispatchedTool = isDispatch ? asRecord(details?.tool) : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const isKnowledgeRemember = isDispatch
      ? details?.sideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const name = normalizeToolPolicyName(
      isDispatch
        ? dispatchedTool?.source === "openclaw" &&
          dispatchedTool.sourceName === "core" &&
          typeof dispatchedTool.name === "string"
          ? dispatchedTool.name
          : ""
        : stripOpenClawMcpToolPrefix(normalizeLowercaseStringOrEmpty(observation.toolName)),
    );
    const poll =
      isCron && executionStarted && name === "process"
        ? readSearchPoll(observation.result, observation.toolCallId)
        : undefined;
    if (poll && observation.outcome === "success") {
      if (poll.kind === "completed") {
        recordSearch(poll);
      } else if (poll.kind === "failed") {
        recordSearch(poll, {
          toolName: name,
          executionStarted: true,
          mutatingAction: false,
          error: "Search exited with a nonzero status",
        });
      }
    }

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
      const mutatingAction = executionStarted && mutation.mutatingAction;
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
      } else if (
        !(
          poll &&
          !mutatingAction &&
          !failure.middlewareError &&
          poll.kind !== "completed" &&
          recordSearch(poll, failure)
        ) &&
        !(poll?.kind === "failed" && lastToolError?.mutatingAction)
      ) {
        lastToolError = failure;
        failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
      }
    } else if (
      !preservesFailure &&
      lastToolError &&
      // A call to a missing tool did nothing and has no name a retry could reuse, so the
      // next successful executed call recovers it. A dispatch recovers by its catalog target;
      // one the catalog did not resolve has no target to retry, so any later dispatch
      // recovers it. A call to a tool the catalog declares replay-safe (read, web_fetch, ...)
      // that ran and failed changed nothing, so any later successful executed call recovers
      // it. Otherwise only the same tool recovers: a failed mutation, a call blocked before it
      // ran, or a tool with no catalog read-only fact (browser, exec).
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

    const checkpointFor =
      isCron &&
      executionStarted &&
      observation.outcome === "success" &&
      (name === "write" || name === "edit" || name === "apply_patch")
        ? readFileCheckpoint(observation.result, observation.toolCallId)
        : undefined;
    let searchError: ToolErrorSummary | undefined;
    for (const history of searches.values()) {
      let pending: ToolErrorSummary | undefined;
      for (const record of history) {
        const { poll: search, failure } = record;
        if (!failure) {
          pending = undefined;
          continue;
        }
        if (search.kind === "failed") {
          if (!pending) {
            continue;
          }
          record.handled = true;
          if (lastToolError === failure) {
            lastToolError = undefined;
          }
        }
        if (
          search.kind === "partial" &&
          checkpointFor === search.process &&
          !failure.checkpointedRead
        ) {
          record.failure = { ...failure, checkpointedRead: true };
        }
        if (!pending || !record.failure?.checkpointedRead) {
          pending = record.failure;
        }
      }
      if (pending && (!searchError || !pending.checkpointedRead)) {
        searchError = pending;
      }
    }
    const unresolved = unresolvedPublications.values().next().value ?? lastToolError ?? searchError;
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
