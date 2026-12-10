import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { readDispatchCall } from "../../packages/agent-core/src/dispatch-call.js";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { resolveToCwd } from "./sessions/tools/path-utils.js";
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

const diagnosticPath =
  /(?:^|[/\\._-])(?:logs?|logfile|logging|syslog|stderr|crash|errors?|diagnostics?)(?:$|[/\\._-])/iu;

function savedCheckpoint(tool: string, path: unknown, result: unknown, cwd: string): boolean {
  const isCheckpointPath = (value: unknown) =>
    typeof value === "string" &&
    value.trim().length > 0 &&
    !diagnosticPath.test(resolveToCwd(value.trim(), cwd));
  if (tool === "write" || tool === "edit") {
    return isCheckpointPath(path) && readToolResultDetails(result)?.changed === true;
  }
  const summary = tool === "apply_patch" && asRecord(readToolResultDetails(result)?.summary);
  return Boolean(
    summary &&
    [summary.added, summary.modified].some(
      (paths) => Array.isArray(paths) && paths.some(isCheckpointPath),
    ),
  );
}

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

function launchedAfter(retry: SearchPoll, prior: SearchPoll): boolean {
  return (
    retry.process !== prior.process &&
    (retry.startedAt > prior.startedAt ||
      (retry.startedAt === prior.startedAt && retry.startOrder > prior.startOrder))
  );
}

/** Build one attempt-scoped facts-in/state-out terminal observer for every harness. */
export function createToolTerminalObserver(
  runId: string,
  cronCwd?: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  const timedOutReads = new Map<string, { failure: ToolErrorSummary; poll: SearchPoll }>();
  const latestRetries = new Map<string, SearchPoll>();
  // The catalog tool a failed dispatch ran; unset when the catalog resolved no target.
  let failedDispatchTarget: string | undefined;
  const unresolvedReads = new Map<string, ToolErrorSummary>();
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
    const invocationName = stripOpenClawMcpToolPrefix(
      normalizeLowercaseStringOrEmpty(observation.toolName),
    );
    const isDispatch = isToolCallDispatcherName(invocationName);
    const dispatchedTool = isDispatch ? asRecord(details?.tool) : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const coreTargetName =
      dispatchedTool?.source === "openclaw" &&
      dispatchedTool.sourceName === "core" &&
      typeof dispatchedTool.name === "string"
        ? dispatchedTool.name
        : undefined;
    const executedToolName = normalizeToolPolicyName(
      isDispatch ? (coreTargetName ?? "") : invocationName,
    );
    const poll =
      cronCwd && executionStarted && executedToolName === "process"
        ? readSearchPoll(observation.result, observation.toolCallId)
        : undefined;
    if (poll?.kind === "completed" && observation.outcome === "success") {
      const previous = latestRetries.get(poll.key);
      if (!previous || launchedAfter(poll, previous)) {
        latestRetries.set(poll.key, poll);
      }
    }
    const dispatchCall = isDispatch && cronCwd ? readDispatchCall(executedArguments) : undefined;
    const fileArgs =
      dispatchCall && "input" in dispatchCall ? asRecord(dispatchCall.input) : executedArguments;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const filePath = fileArgs?.path ?? fileArgs?.file_path;
    const readTarget =
      cronCwd && executedToolName === "read" && typeof filePath === "string" && filePath
        ? resolveToCwd(filePath, cronCwd)
        : undefined;
    if (
      readTarget &&
      executionStarted &&
      observation.outcome === "success" &&
      !preservesFailure &&
      readToolResultDetails(targetResult)?.status !== "not_found"
    ) {
      unresolvedReads.delete(readTarget);
    }
    const isKnowledgeRemember = isDispatch
      ? details?.sideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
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
      } else if (readTarget && !failure.unknownTool) {
        unresolvedReads.set(readTarget, failure);
      } else if (!mutatingAction && !failure.middlewareError && poll && poll.kind !== "completed") {
        const prior = timedOutReads.get(poll.process);
        if (!prior || (prior.poll.kind === "timeout" && poll.kind === "partial")) {
          timedOutReads.set(poll.process, { failure, poll });
        }
      } else {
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
    const checkpoint =
      timedOutReads.size > 0 &&
      cronCwd &&
      !preservesFailure &&
      executionStarted &&
      observation.outcome === "success" &&
      savedCheckpoint(executedToolName, filePath, targetResult, cronCwd);
    let partialRead: ToolErrorSummary | undefined;
    for (const [process, read] of timedOutReads) {
      const retry = latestRetries.get(read.poll.key);
      if (retry && launchedAfter(retry, read.poll)) {
        timedOutReads.delete(process);
        continue;
      }
      if (checkpoint && read.poll.kind === "partial" && !read.failure.checkpointedRead) {
        read.failure = { ...read.failure, checkpointedRead: true };
      }
      if (!partialRead || !read.failure.checkpointedRead) {
        partialRead = read.failure;
      }
    }
    const unresolved =
      unresolvedPublications.values().next().value ??
      unresolvedReads.values().next().value ??
      lastToolError ??
      partialRead;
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
