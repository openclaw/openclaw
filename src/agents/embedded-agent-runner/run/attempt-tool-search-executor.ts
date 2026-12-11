import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copyInternalToolResultState,
  getInternalToolExecutionPreparer,
} from "../../../../packages/agent-core/src/internal-hooks.js";
import { shellCallResultKey } from "../../../config/sessions/transcript-shell-receipt.js";
import { runWithOwnedSessionTranscriptWrite } from "../../../config/sessions/transcript-write-context.js";
import {
  createNestedToolActivity,
  isNestedToolActivityResultOmitted,
} from "../../../sessions/nested-tool-activity.js";
import { notifyToolActivity } from "../../../shared/tool-activity-heartbeat.js";
import { raceWithAbortSignal } from "../../agent-tools.abort.js";
import { recordStructuredReplayTrustForToolCall } from "../../agent-tools.before-tool-call.js";
import { isCodeModeControlTool } from "../../code-mode-control-tools.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import type { AgentSession } from "../../sessions/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { readToolEffectReceipt } from "../../tool-effect-receipt.js";
import { isToolResultError, readToolResultDetails } from "../../tool-result-error.js";
import { completedCatalogReadResults } from "../../tool-search-read-receipts.js";
import { retainToolSearchImplementation } from "../../tool-search-scheduling.js";
import type { ToolSearchCatalogToolExecutor } from "../../tool-search.js";
import { isToolUsageWrapper } from "../../tool-usage.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { recordEmbeddedToolReceipt } from "../tool-send-receipts.js";
import type { AttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

/** A projection may withhold evidence of a failure or an unfinished operation, never supply it. */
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
    // A tool-specific or unknown status isn't proof that the work finished.
    (status === undefined || status === "ok" || status === "success" || status === "completed")
  );
}

/** One owner for nested execution, acceptance, and durable display activity. */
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
    if (toolParams.source === "openclaw" && toolParams.sourceName === "core") {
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
        toolCallId: toolParams.toolCallId,
        parentToolCallId: toolParams.parentToolCallId,
        args: lifecycleArgs,
        replaySafe: toolParams.replaySafe ?? params.isReplaySafeTool(toolParams.tool),
        hideFromChannelProgress:
          "hideFromChannelProgress" in toolParams.tool &&
          toolParams.tool.hideFromChannelProgress === true,
        onTerminal: async (terminal) => {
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
            ? shellCallResultKey(terminal.result, attempt.runId, toolParams.toolCallId)
            : undefined;
          const message = {
            ...nested,
            idempotencyKey: receipt ?? `${activityScope}:${toolParams.toolCallId}`,
          };
          const accepted = await runWithOwnedSessionTranscriptWrite(
            { sessionTarget: manager.getSessionTarget(), sessionKey: attempt.sessionKey },
            () =>
              withSessionManagerAppend(manager, async () => {
                // Revalidate the exact attempt after awaited acceptance and writer admission.
                if (!params.isCurrent()) {
                  return false;
                }
                if (isRecord(terminal.result)) {
                  copyInternalToolResultState(terminal.result, message);
                }
                const target = manager.getSessionTarget();
                const sessionId = manager.getSessionId();
                const entryId = await manager.appendMessageAsync(message);
                // Committed activity still belongs to settlement after presentation loses authority.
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
        // Acceptance belongs inside execution: observers must never see a rejected success.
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
                  onImplementationStart();
                  try {
                    // SAFETY: toClientToolDefinitions pre-binds client dispatch to the native execution contract.
                    return await (toolParams.tool as AnyAgentTool).execute(
                      toolParams.toolCallId,
                      input,
                      signal,
                      toolParams.onUpdate,
                    );
                  } catch (error) {
                    toolParams.onToolError?.(error);
                    throw error;
                  }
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
              })().then((result) => {
                signal.throwIfAborted();
                // Nested tools bypass the session's tool_result middleware hook.
                // Preserve committed delivery before output acceptance can reject it.
                recordEmbeddedToolReceipt(
                  manager,
                  toolParams.toolCallId,
                  result.details,
                  toolParams.source === "openclaw" &&
                    toolParams.sourceName === "core" &&
                    toolParams.toolName === "message",
                );
                // Middleware can replace or mutate this raw envelope during acceptance.
                rawReadCompleted = toolParams.replaySafe === true && isCompletedReadResult(result);
                return toolParams.acceptResultBeforeProjection(result);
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
