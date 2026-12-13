import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAssistantMessagePhase } from "../../shared/chat-message-content.js";
import { normalizeAcceptedSessionSpawnResult } from "../accepted-session-spawn.js";
import {
  finalizeToolTerminalPresentation,
  peekAdjustedParamsForToolCall,
} from "../agent-tools.before-tool-call.js";
import { createAgentToolResultMiddlewareApplier } from "../harness/tool-result-middleware.js";
import type { MemoryScribeWork } from "../knowledge-memory-scribe.js";
import type { AgentToolResult } from "../runtime/index.js";
import type { ToolResultEvent } from "../sessions/extensions/types.js";
import type { ExtensionFactory, SessionManager } from "../sessions/index.js";
import { isToolResultError } from "../tool-result-error.js";
import { resolveProviderRefusal } from "./run/provider-refusal.js";
import { recordEmbeddedToolReceipt } from "./tool-send-receipts.js";

/** Tool-result bookkeeping; session compaction itself is owned by the session, not an extension. */
export function buildEmbeddedExtensionFactories(params: {
  sessionManager: SessionManager;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  memoryScribe?: MemoryScribeWork;
}): ExtensionFactory[] {
  const factories: ExtensionFactory[] = [];
  const { agentId, sessionKey, runId, sessionManager } = params;
  // Snapshot the prepared session once; tool results must never rediscover
  // mutable session identity after a later turn has started.
  const sessionId = params.sessionId ?? sessionManager.getSessionId?.();
  const applyToolResultMiddleware = createAgentToolResultMiddlewareApplier({
    runtime: "openclaw",
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(runId ? { runId } : {}),
  });
  factories.push((agent) => {
    const { memoryScribe } = params;
    if (memoryScribe) {
      agent.on("message_end", ({ message }) => {
        if (
          message.role !== "assistant" ||
          message.stopReason !== "stop" ||
          asOptionalRecord(message)?.endTurn === false ||
          resolveAssistantMessagePhase(message) === "commentary" ||
          resolveProviderRefusal(message)
        ) {
          return undefined;
        }
        const reportBlock = message.content.findLast((part) => part.type === "text");
        const report = memoryScribe.formatReport(
          message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        );
        if (reportBlock?.type !== "text" || report === undefined) {
          return undefined;
        }
        // One canonical report: don't leave draft counts alongside confirmed progress.
        const content: typeof message.content = [];
        for (const part of message.content) {
          if (part === reportBlock) {
            content.push({ ...reportBlock, text: report });
          } else if (part.type !== "text") {
            content.push(part);
          }
        }
        return { message: { ...message, content } };
      });
    }
    agent.on("tool_result", async (rawEvent: unknown, ctx) => {
      const event = (asOptionalRecord(rawEvent) ?? {}) as Partial<ToolResultEvent> & {
        threadId?: string;
        turnId?: string;
      };
      if (!event.toolName) {
        return undefined;
      }
      const eventToolCallId =
        typeof event.toolCallId === "string" && event.toolCallId.trim()
          ? event.toolCallId
          : undefined;
      const toolCallId = eventToolCallId ?? `openclaw-${randomUUID()}`;
      const current: AgentToolResult<unknown> = {
        content: Array.isArray(event.content) ? event.content : [],
        details: event.details,
      };
      if (eventToolCallId) {
        // Delivery evidence stays private so middleware may fully replace result details.
        recordEmbeddedToolReceipt(
          sessionManager,
          eventToolCallId,
          current.details,
          event.toolName === "message",
        );
      }
      const inputHadErrorStatus = isToolResultError(current);
      const adjustedInput = eventToolCallId
        ? peekAdjustedParamsForToolCall(eventToolCallId, runId)
        : undefined;
      const update = await applyToolResultMiddleware({
        threadId: event.threadId,
        turnId: event.turnId,
        toolCallId,
        toolName: event.toolName,
        args:
          asOptionalRecord(adjustedInput == null ? event.input : structuredClone(adjustedInput)) ??
          {},
        cwd: ctx.cwd,
        isError: event.isError,
        result: current,
      });
      const result = update ?? current;
      const isAcceptedSessionSpawn =
        event.toolName === "sessions_spawn" && normalizeAcceptedSessionSpawnResult(result) !== null;
      const hasError = event.isError === true || inputHadErrorStatus || isToolResultError(result);
      const isError = !isAcceptedSessionSpawn && hasError;
      if (eventToolCallId) {
        finalizeToolTerminalPresentation({
          toolCallId: eventToolCallId,
          runId,
          result,
          isError,
        });
      }
      // No middleware ran, so classification alone must not rewrite the tool's outcome.
      if (update === undefined && isError === event.isError) {
        return undefined;
      }
      return {
        content: result.content,
        details: result.details,
        ...(result.terminate !== undefined ? { terminate: result.terminate } : {}),
        ...(hasError ? { isError } : {}),
      };
    });
  });
  return factories;
}
