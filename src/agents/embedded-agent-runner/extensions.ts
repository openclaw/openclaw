import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAssistantMessagePhase } from "../../shared/chat-message-content.js";
import { normalizeAcceptedSessionSpawnResult } from "../accepted-session-spawn.js";
import {
  finalizeToolTerminalPresentation,
  peekAdjustedParamsForToolCall,
} from "../agent-tools.before-tool-call.js";
import { createAgentToolResultMiddlewareApplier } from "../harness/tool-result-middleware.js";
import { settleReadAudioMarker } from "../read-audio.js";
import type { AgentToolResult } from "../runtime/index.js";
import type { ToolResultEvent } from "../sessions/extensions/types.js";
import type { ExtensionFactory, SessionManager } from "../sessions/index.js";
import { isToolResultError } from "../tool-result-error.js";
import { settleVideoInspection } from "../tools/video-view-tool.js";
import { resolveProviderRefusal } from "./run/provider-refusal.js";
import { recordEmbeddedToolReceipt } from "./tool-send-receipts.js";

export function buildEmbeddedExtensionFactories(params: {
  sessionManager: SessionManager;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  formatScribeReport?: (text: string) => string | undefined;
}): ExtensionFactory[] {
  const factories: ExtensionFactory[] = [];
  const { agentId, sessionKey, runId, sessionManager } = params;
  const capturedSessionId = params.sessionId ?? sessionManager.getSessionId?.();
  const applyToolResultMiddleware = createAgentToolResultMiddlewareApplier({
    runtime: "openclaw",
    ...(agentId ? { agentId } : {}),
    ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(runId ? { runId } : {}),
  });
  factories.push((agent) => {
    const { formatScribeReport } = params;
    if (formatScribeReport) {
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
        const report = formatScribeReport(
          message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        );
        if (reportBlock?.type !== "text" || report === undefined) {
          return undefined;
        }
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
        recordEmbeddedToolReceipt(
          sessionManager,
          eventToolCallId,
          current.details,
          event.toolName === "message",
        );
      }
      const summary = event.toolName === "video_view" ? current.content[0] : undefined;
      const sound = event.toolName === "video_view" ? current.content.at(-1) : undefined;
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
      if (summary) {
        settleVideoInspection(summary, isError ? [] : result.content);
      }
      if (sound?.type === "text") {
        settleReadAudioMarker(
          sound,
          !isError && result.content.includes(sound) ? sound : undefined,
        );
      }
      if (eventToolCallId) {
        finalizeToolTerminalPresentation({
          toolCallId: eventToolCallId,
          runId,
          result,
          isError,
        });
      }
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
