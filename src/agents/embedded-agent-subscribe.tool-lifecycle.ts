import { z } from "zod";
import { SessionTranscriptWriterClaimReboundError } from "../config/sessions/session-transcript-writer-claim-error.js";
import { isAbortError } from "../infra/abort-signal.js";
import { diagnosticLogger as diag } from "../logging/diagnostic-runtime.js";
import { isIncognitoDiagnosticSession } from "../logging/diagnostic-session-state.js";
import { prepareToolExecutionEnd } from "./embedded-agent-subscribe.handlers.tools.completion.js";
import { handleToolExecutionStart } from "./embedded-agent-subscribe.handlers.tools.start.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import { recordEmbeddedToolTrajectoryEvent } from "./embedded-agent-subscribe.trajectory.js";
import { buildToolLifecycleErrorResult, prepareToolResult } from "./embedded-agent-tool-results.js";
import { hasModelFallbackStop } from "./failover-error.js";
import type { AgentEvent } from "./runtime/index.js";
import {
  consumeToolExecutionNotStarted as consumeTrustedToolNoStartError,
  markToolExecutionNotStarted,
  type ToolEffectReceipt,
} from "./tool-effect-receipt.js";

type ToolTerminal = {
  result: unknown;
  readSanitizedResult: () => unknown;
  isError: boolean;
  executedArguments: unknown;
  effectReceipt: ToolEffectReceipt;
};

type EmbeddedToolLifecycleParams<T> = {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  toolUsageId?: string;
  args: unknown;
  replaySafe?: boolean;
  hideFromChannelProgress?: boolean;
  execute: (onImplementationStart: () => void) => Promise<T>;
  /** Accept display activity before publication; false discards stale presentation only. */
  onTerminal?: (terminal: ToolTerminal) => void | false | Promise<void | false>;
};

export function createEmbeddedToolLifecycleRunner(
  ctx: EmbeddedAgentSubscribeContext,
): <T>(toolParams: EmbeddedToolLifecycleParams<T>) => Promise<T> {
  return async <T>(toolParams: EmbeddedToolLifecycleParams<T>): Promise<T> => {
    ctx.flushAssistantStream();
    const startEvent = {
      type: "tool_execution_start",
      toolName: toolParams.toolName,
      toolCallId: toolParams.toolCallId,
      parentToolCallId: toolParams.parentToolCallId,
      args: toolParams.args,
      replaySafe: toolParams.replaySafe,
      hideFromChannelProgress: toolParams.hideFromChannelProgress,
      lifecycleProvenance: "nested",
    } as const;
    recordEmbeddedToolTrajectoryEvent(ctx, startEvent, undefined);
    await handleToolExecutionStart(ctx, startEvent);
    let executionStarted = false;
    const finishToolLifecycle = async (isError: boolean, result: unknown): Promise<void> => {
      const wasExecuted = executionStarted;
      ctx.flushAssistantStream();
      const endEvent: Extract<AgentEvent, { type: "tool_execution_end" }> = {
        type: "tool_execution_end",
        toolName: toolParams.toolName,
        toolCallId: toolParams.toolCallId,
        isError,
        executionStarted: wasExecuted,
        result,
        hideFromChannelProgress: toolParams.hideFromChannelProgress,
      };
      const readSanitizedResult = prepareToolResult(result);
      recordEmbeddedToolTrajectoryEvent(ctx, endEvent, readSanitizedResult);
      // Once the tool returned, its outcome is fixed: a failure while recording it is logged,
      // never reported to the model as the tool's failure.
      const record = async <R>(phase: string, run: () => R | Promise<R>) => {
        try {
          return await run();
        } catch (error) {
          // Stop and a lost session still end the call. So does any error marked as a model
          // fallback stop ("do not retry on another model"). That mark is wider than "committed";
          // it is not a committed-error check. A committed-but-unadopted append carries it, and
          // anything marked keeps today's behavior, the safe direction.
          if (
            isAbortError(error) ||
            error instanceof SessionTranscriptWriterClaimReboundError ||
            hasModelFallbackStop(error)
          ) {
            throw error;
          }
          const { sessionId, sessionKey } = ctx.params;
          if (!isIncognitoDiagnosticSession({ sessionId, sessionKey })) {
            const issues =
              error instanceof z.ZodError
                ? ` issues=${error.issues.map((issue) => `${issue.path.join(".")}:${issue.code}`).join(",")}`
                : "";
            diag.error(
              `tool_recording_failed: phase=${phase} tool=${toolParams.toolName} toolCallId=${toolParams.toolCallId} error=${error instanceof Error ? error.name : typeof error}${issues}`,
            );
          }
          return undefined;
        }
      };
      // Preparation builds the only end-event producer, so its failure keeps today's behavior.
      const terminal = await prepareToolExecutionEnd(
        ctx,
        endEvent,
        readSanitizedResult,
        // Nested callers must never inherit the identity of a same-name direct tool.
        toolParams.toolUsageId ?? null,
      );
      // A failed activity row still publishes the terminal event, so the card does not stay running.
      const accepted = await record("activity", () =>
        toolParams.onTerminal?.({
          result,
          readSanitizedResult,
          isError: terminal.isError,
          executedArguments: terminal.executedArguments ?? toolParams.args,
          effectReceipt: terminal.effectReceipt,
        }),
      );
      if (accepted !== false) {
        await record("presentation", () => terminal.publishPresentation());
      }
    };
    let completedResult: T;
    try {
      completedResult = await toolParams.execute(() => {
        executionStarted = true;
      });
    } catch (error) {
      const trustedNoStart = consumeTrustedToolNoStartError(error);
      const result = buildToolLifecycleErrorResult(error);
      if (trustedNoStart) {
        markToolExecutionNotStarted(result);
      }
      // The tool's own error wins over any recording error, including Stop or a lost session.
      await finishToolLifecycle(true, result).catch(() => undefined);
      throw error;
    }
    await finishToolLifecycle(false, completedResult);
    return completedResult;
  };
}
