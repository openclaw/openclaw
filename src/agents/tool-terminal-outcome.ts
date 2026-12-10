import path from "node:path";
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

const logDir =
  /(?:^|[._-])(?:logs?|logfile|logging|syslog|stderr|crash|errors?|diagnostics?)(?:$|[._-])/iu;
function isLogFile(name: string): boolean {
  return (
    /\.log(?:[._-]|$)|(?:^|[._-])(?:logs?|logfile|logging|syslog|stderr|crash)(?=$|\.|[._-]\d)/iu.test(
      name,
    ) ||
    /(?:^|[._-])(?:logs?|syslog|stderr|crash|errors?|diagnostics?)[._-](?:capture|dump|trace|output)(?:$|[._-])/iu.test(
      name,
    ) ||
    /^(?:errors?|diagnostics?)(?:[._-](?:\d[\dTZ:+-]*|txt|err|out|jsonl|ndjson|gz|bz2|xz|zst))*$/iu.test(
      name,
    )
  );
}

function savedCheckpoint(tool: string, file: unknown, result: unknown, cwd: string): boolean {
  const isCheckpointPath = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) {
      return false;
    }
    const relative = path.relative(cwd, resolveToCwd(value.trim(), cwd));
    const parts = relative.split(/[/\\]/u);
    let root = cwd;
    while (parts[0] === "..") {
      root = path.dirname(root);
      parts.shift();
    }
    const name = parts.pop();
    return Boolean(
      name &&
      !isLogFile(name) &&
      ![path.basename(cwd), path.basename(root), ...parts].some((dir) => logDir.test(dir)),
    );
  };
  if (tool === "write" || tool === "edit") {
    return isCheckpointPath(file) && readToolResultDetails(result)?.changed === true;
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
  type SearchResult = { poll: SearchPoll; failure?: ToolErrorSummary; retry?: boolean };
  const searches = new Map<string, SearchResult[]>();
  const ordinarySearches: { record: SearchResult; dispatchId?: string; recovered: boolean }[] = [];
  const recordSearch = (poll: SearchPoll, failure?: ToolErrorSummary) => {
    let history = searches.get(poll.key);
    if (!history) {
      history = [];
      searches.set(poll.key, history);
    }
    const existing = history.find((record) => record.poll.process === poll.process);
    if (existing) {
      if (existing.poll.kind === "timeout" && poll.kind === "partial") {
        existing.poll = poll;
        existing.failure = failure;
      }
      return existing;
    }
    const record = { poll, failure };
    const next = history.findIndex((later) => launchedAfter(later.poll, poll));
    history.splice(next < 0 ? history.length : next, 0, record);
    return record;
  };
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
    const sameInvocation = (name: string | undefined, target?: string) =>
      isToolCallDispatcherName(name)
        ? isDispatch && (target === undefined || dispatchedToolId === target)
        : normalizeLowercaseStringOrEmpty(name) ===
          normalizeLowercaseStringOrEmpty(observation.toolName);
    if (executionStarted && !preservesFailure && observation.outcome === "success") {
      for (const candidate of ordinarySearches) {
        if (sameInvocation(candidate.record.failure?.toolName, candidate.dispatchId)) {
          candidate.recovered = true;
        }
      }
    }
    if (observation.outcome === "success") {
      if (poll?.kind === "completed") {
        recordSearch(poll);
      } else if (poll?.kind === "failed") {
        recordSearch(poll, {
          toolName: executedToolName,
          executionStarted: true,
          mutatingAction: false,
          error: "Search exited with a nonzero status",
        });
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
        const record = recordSearch(poll, failure);
        if (poll.kind === "failed") {
          ordinarySearches.push({
            record,
            dispatchId: typeof dispatchedToolId === "string" ? dispatchedToolId : undefined,
            recovered: false,
          });
        }
      } else {
        ordinarySearches.length = 0;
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
          ? sameInvocation(lastToolError.toolName, failedDispatchTarget)
          : lastToolError.executionStarted &&
              !lastToolError.mutatingAction &&
              isReplaySafeToolCall(lastToolError.toolName, {})
            ? executionStarted
            : sameInvocation(lastToolError.toolName))
    ) {
      lastToolError = undefined;
    }
    const checkpoint =
      searches.size > 0 &&
      cronCwd &&
      !preservesFailure &&
      executionStarted &&
      observation.outcome === "success" &&
      savedCheckpoint(executedToolName, filePath, targetResult, cronCwd);
    let partialRead: ToolErrorSummary | undefined;
    for (const history of searches.values()) {
      let retryThrough = -Infinity;
      let pending: ToolErrorSummary | undefined;
      for (const record of history) {
        const { poll: launch, failure } = record;
        if (!failure) {
          retryThrough = Math.min(retryThrough, launch.observedThrough);
          pending = undefined;
          continue;
        }
        if (launch.kind === "failed") {
          record.retry = launch.startOrder <= retryThrough;
          if (!record.retry) {
            continue;
          }
        }
        retryThrough = Infinity;
        if (checkpoint && launch.kind === "partial" && !failure.checkpointedRead) {
          record.failure = { ...failure, checkpointedRead: true };
        }
        if (!pending || !record.failure?.checkpointedRead) {
          pending = record.failure;
        }
      }
      if (pending && (!partialRead || !pending.checkpointedRead)) {
        partialRead = pending;
      }
    }
    const ordinary = ordinarySearches.findLast((candidate) => !candidate.record.retry);
    const fallback = ordinary
      ? !ordinary.recovered
        ? ordinary.record.failure
        : undefined
      : lastToolError;
    const unresolved =
      unresolvedPublications.values().next().value ??
      unresolvedReads.values().next().value ??
      fallback ??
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
