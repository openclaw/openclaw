import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copyInternalToolResultState,
  getInternalToolExecutionPreparer,
} from "../../../../packages/agent-core/src/internal-hooks.js";
import { shellCallResultKey } from "../../../config/sessions/transcript-shell-receipt.js";
import { runWithOwnedSessionTranscriptWrite } from "../../../config/sessions/transcript-write-context.js";
import { getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import {
  createNestedToolActivity,
  isNestedToolActivityResultOmitted,
} from "../../../sessions/nested-tool-activity.js";
import { notifyToolActivity } from "../../../shared/tool-activity-heartbeat.js";
import { raceWithAbortSignal } from "../../agent-tools.abort.js";
import { recordStructuredReplayTrustForToolCall } from "../../agent-tools.before-tool-call.js";
import { getChannelAgentToolMeta } from "../../channel-tool-metadata.js";
import { isCodeModeControlTool } from "../../code-mode-control-tools.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import type { AgentSession } from "../../sessions/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { readToolEffectReceipt, readToolExecutionRefusal } from "../../tool-effect-receipt.js";
import { isToolResultError, readToolResultDetails } from "../../tool-result-error.js";
import { completedCatalogReadResults } from "../../tool-search-read-receipts.js";
import { retainToolSearchImplementation } from "../../tool-search-scheduling.js";
import type { ToolSearchCatalogToolExecutor } from "../../tool-search.js";
import { isToolUsageWrapper } from "../../tool-usage.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { recordEmbeddedToolReceipt } from "../tool-send-receipts.js";
import type { AttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

function isCompletedReadResult(result: unknown): result is object {
  if (!isRecord(result) || !Array.isArray(result.content) || !("details" in result)) {
    return false;
  }
  const details = readToolResultDetails(result);
  const status = details?.status;
  return (
    (result.isError === undefined || result.isError === false) &&
    !readToolEffectReceipt(result) &&
    !isToolResultError(result) &&
    details?.async !== true &&
    (status === undefined || status === "ok" || status === "success" || status === "completed")
  );
}

type ObservedShellOutcome = {
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly failureKind: "shell-not-executable" | "shell-command-not-found" | undefined;
  readonly isError: boolean;
};

function readObservedShellOutcome(result: unknown): ObservedShellOutcome | undefined {
  const details = readToolResultDetails(result);
  if (
    !isRecord(result) ||
    !details ||
    readToolEffectReceipt(result) ||
    typeof details.exitCode !== "number" ||
    !Number.isFinite(details.exitCode) ||
    (details.exitReason && details.exitReason !== "exit") ||
    details.exitSignal ||
    details.timedOut ||
    details.noOutputTimedOut ||
    details.reason ||
    details.error ||
    details.middlewareError ||
    details.cleanupUncertain ||
    details.finalizationFailed ||
    details.async === true
  ) {
    return undefined;
  }
  const { status, exitCode, failureKind } = details;
  const isError = isToolResultError(result);
  if (result.isError !== undefined && result.isError !== isError) {
    return undefined;
  }
  if (status === "completed" && failureKind === undefined && !isError) {
    return { status, exitCode, failureKind, isError };
  }
  if (
    status === "failed" &&
    isError &&
    details.ok !== true &&
    details.success !== true &&
    ((exitCode !== 0 && failureKind === undefined) ||
      (exitCode === 126 && failureKind === "shell-not-executable") ||
      (exitCode === 127 && failureKind === "shell-command-not-found"))
  ) {
    return { status, exitCode, failureKind, isError };
  }
  return undefined;
}

function matchesObservedShellOutcome(result: unknown, observed: ObservedShellOutcome): boolean {
  const current = readObservedShellOutcome(result);
  return (
    current !== undefined &&
    current.status === observed.status &&
    current.exitCode === observed.exitCode &&
    current.failureKind === observed.failureKind &&
    current.isError === observed.isError
  );
}

export function createSubscribedToolSearchExecutor(params: {
  attempt: Pick<EmbeddedRunAttemptInternalParams, "runId" | "sessionKey">;
  runSignal: AbortSignal;
  sessionManager: AgentSession["sessionManager"];
  subscription: Pick<ReturnType<typeof subscribeEmbeddedAgentSession>, "runToolLifecycle">;
  isCurrent: () => boolean;
  isReplaySafeTool: (tool: Parameters<ToolSearchCatalogToolExecutor>[0]["tool"]) => boolean;
  nestedToolActivityState: AttemptNestedToolActivityState;
}): ToolSearchCatalogToolExecutor {
  const { attempt, subscription } = params;
  const { scopeId: activityScope } = params.nestedToolActivityState;
  let nestedStartOrder = 0;
  return async (toolParams) => {
    const runSignal = params.runSignal;
    const signal = AbortSignal.any([toolParams.signal ?? runSignal, runSignal]);
    let rawReadCompleted = false;
    let acceptedShellObservation:
      | { result: unknown; key: string; outcome: ObservedShellOutcome }
      | undefined;
    let input = toolParams.input;
    let preparationFailure: { error: unknown } | undefined;
    try {
      if (toolParams.tool.prepareArguments) {
        input = toolParams.tool.prepareArguments(toolParams.input);
      }
    } catch (error) {
      preparationFailure = { error };
    }
    const lifecycleArgs = preparationFailure ? toolParams.input : input;
    const yieldRunSignal = toolParams.toolName === "sessions_yield" ? runSignal : undefined;
    const startedAt = Date.now();
    const startOrder = nestedStartOrder++;
    const manager = params.sessionManager;
    const afterEntryId = manager.getAppendParentId();
    const isNativeCoreTool =
      toolParams.coreTool ??
      (toolParams.source === "openclaw" &&
        toolParams.sourceName === "core" &&
        !getPluginToolMeta(toolParams.tool as never) &&
        !getChannelAgentToolMeta(toolParams.tool as never));
    if (isNativeCoreTool) {
      recordStructuredReplayTrustForToolCall(
        toolParams.toolCallId,
        // SAFETY: The catalog owner classified this registered instance as a native core tool.
        toolParams.tool as AnyAgentTool,
        attempt.runId,
      );
    }
    return await raceWithAbortSignal(
      subscription.runToolLifecycle({
        toolName: toolParams.toolName,
        toolUsageId:
          (toolParams.source === "openclaw" || toolParams.source === "mcp") &&
          !isCodeModeControlTool(toolParams.tool) &&
          !isToolUsageWrapper(toolParams.toolName)
            ? toolParams.toolId
            : undefined,
        coreTool: isNativeCoreTool,
        toolCallId: toolParams.toolCallId,
        parentToolCallId: toolParams.parentToolCallId,
        args: lifecycleArgs,
        replaySafe: toolParams.replaySafe ?? params.isReplaySafeTool(toolParams.tool),
        hideFromChannelProgress:
          "hideFromChannelProgress" in toolParams.tool &&
          toolParams.tool.hideFromChannelProgress === true,
        onTerminal: async (terminal) => {
          const executionStarted =
            terminal.executionStarted !== false && terminal.effectReceipt.state !== "not_started";
          toolParams.onSettledExecution?.({
            executionStarted,
            executedArguments: terminal.executedArguments,
          });
          const nested = createNestedToolActivity({
            runId: attempt.runId,
            scopeId: activityScope,
            afterEntryId,
            startOrder,
            parentToolCallId: toolParams.parentToolCallId,
            toolCallId: toolParams.toolCallId,
            toolName: toolParams.toolName,
            input: terminal.executedArguments,
            result: terminal.readSanitizedResult(),
            isError: terminal.isError,
            startedAt,
            timestamp: Date.now(),
          });
          const receipt = !isNestedToolActivityResultOmitted(nested)
            ? (shellCallResultKey(terminal.result, attempt.runId, toolParams.toolCallId) ??
              (acceptedShellObservation &&
              terminal.result === acceptedShellObservation.result &&
              terminal.isError === acceptedShellObservation.outcome.isError &&
              matchesObservedShellOutcome(terminal.result, acceptedShellObservation.outcome)
                ? acceptedShellObservation.key
                : undefined))
            : undefined;
          const message = {
            ...nested,
            idempotencyKey: receipt ?? `${activityScope}:${toolParams.toolCallId}`,
          };
          const accepted = await runWithOwnedSessionTranscriptWrite(
            { sessionTarget: manager.getSessionTarget(), sessionKey: attempt.sessionKey },
            () =>
              withSessionManagerAppend(manager, async () => {
                if (!params.isCurrent()) {
                  return false;
                }
                if (isRecord(terminal.result)) {
                  copyInternalToolResultState(terminal.result, message);
                }
                const target = manager.getSessionTarget();
                const sessionId = manager.getSessionId();
                const entryId = await manager.appendMessageAsync(message);
                const activity = params.nestedToolActivityState;
                if (!terminal.isError) {
                  activity.successfulToolNames.add(toolParams.toolName);
                }
                if (entryId) {
                  activity.accepted ??= {
                    firstEntryId: entryId,
                    lastEntryId: entryId,
                    sessionId,
                    target,
                  };
                  activity.accepted.lastEntryId = entryId;
                }
                return params.isCurrent();
              }),
          );
          if (!accepted) {
            return false;
          }
          if (
            rawReadCompleted &&
            !terminal.isError &&
            terminal.effectReceipt.state === "read_completed" &&
            isCompletedReadResult(terminal.result)
          ) {
            completedCatalogReadResults.set(toolParams, terminal.result);
          }
          notifyToolActivity(attempt.runId);
          return undefined;
        },
        execute: async (onImplementationStart) =>
          await raceWithAbortSignal(
            retainToolSearchImplementation(
              (async () => {
                if (preparationFailure) {
                  throw preparationFailure.error;
                }
                signal.throwIfAborted();
                const preparer = getInternalToolExecutionPreparer(toolParams.tool);
                if (!preparer) {
                  if (readToolExecutionRefusal(toolParams.tool.execute)?.pureGate !== true) {
                    onImplementationStart();
                  }
                  // SAFETY: toClientToolDefinitions pre-binds client dispatch to the native execution contract.
                  return await (toolParams.tool as AnyAgentTool).execute(
                    toolParams.toolCallId,
                    input,
                    signal,
                    toolParams.onUpdate,
                  );
                }
                const prepared = await preparer({
                  toolCallId: toolParams.toolCallId,
                  args: input,
                  signal,
                  onUpdate: toolParams.onUpdate,
                });
                try {
                  if (prepared.kind === "immediate") {
                    if (prepared.outcome.kind === "error") {
                      throw prepared.outcome.error;
                    }
                    return prepared.outcome.result;
                  }
                  return await prepared.execute(onImplementationStart);
                } finally {
                  prepared.dispose();
                }
              })().then(async (result) => {
                signal.throwIfAborted();
                recordEmbeddedToolReceipt(
                  manager,
                  toolParams.toolCallId,
                  result.details,
                  toolParams.source === "openclaw" &&
                    toolParams.sourceName === "core" &&
                    toolParams.toolName === "message",
                );
                rawReadCompleted = toolParams.replaySafe === true && isCompletedReadResult(result);
                const shellKey = shellCallResultKey(result, attempt.runId, toolParams.toolCallId);
                const outcome = shellKey ? readObservedShellOutcome(result) : undefined;
                const accepted = await toolParams.acceptResultBeforeProjection(result);
                if (shellKey && outcome && matchesObservedShellOutcome(accepted, outcome)) {
                  acceptedShellObservation = { result: accepted, key: shellKey, outcome };
                }
                return accepted;
              }),
            ),
            signal,
            yieldRunSignal,
          ),
      }),
      signal,
      yieldRunSignal,
    );
  };
}
