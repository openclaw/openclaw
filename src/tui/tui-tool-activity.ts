import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  AgentActivityItemSchema,
  type AgentActivityItem,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import type { ChatLog, ChatLogOperations } from "./components/chat-log.js";
import { formatPrimitiveString } from "./tui-formatters.js";
import type { AgentEvent } from "./tui-types.js";

// Live item telemetry is open; the history descriptor uses the same fields but is closed.
const liveActivitySchema = Type.Object(AgentActivityItemSchema.properties, {
  additionalProperties: true,
});

export function renderTuiActivityItem(params: {
  chatLog: Pick<ChatLogOperations, "startTool">;
  event: Pick<AgentEvent, "data" | "runId">;
  verboseLevel: string | undefined;
}): boolean {
  const item = params.event.data;
  if (
    !Value.Check(liveActivitySchema, item) ||
    (params.verboseLevel ?? "off") === "off" ||
    item.kind === "preamble" ||
    item.suppressChannelProgress
  ) {
    return false;
  }
  params.chatLog.startTool(
    item.toolCallId ?? item.itemId,
    item.name ?? item.title,
    undefined,
    params.event.runId,
    item,
  );
  return true;
}

/** Renders one live tool event; returns whether the view changed. */
export function renderTuiToolEvent(params: {
  chatLog: Pick<ChatLogOperations, "startTool" | "updateToolResult" | "addSystem">;
  event: Pick<AgentEvent, "data" | "runId">;
  verboseLevel: string | undefined;
}): boolean {
  const { chatLog } = params;
  const data = params.event.data ?? {};
  // The sign-in address is for the human only: show it at every verbose level.
  const connect = data.phase === "result" ? addTuiSignInLine(chatLog, data.result) : undefined;
  const verbose = params.verboseLevel ?? "off";
  const allowToolOutput = verbose === "full";
  const phase = formatPrimitiveString(data.phase, "");
  const toolCallId = formatPrimitiveString(data.toolCallId, "");
  if (verbose === "off" || !toolCallId) {
    return connect !== undefined;
  }
  if (phase === "start") {
    chatLog.startTool(
      toolCallId,
      formatPrimitiveString(data.name, "tool"),
      data.args,
      params.event.runId,
    );
  } else if (phase === "update") {
    if (!allowToolOutput) {
      return connect !== undefined;
    }
    chatLog.updateToolResult(toolCallId, data.partialResult, { partial: true });
  } else if (phase === "result") {
    chatLog.updateToolResult(toolCallId, allowToolOutput ? data.result : { content: [] }, {
      isError: Boolean(data.isError),
    });
  }
  return true;
}

/** A sign-in line for a result that carries one; the address never reaches model text. */
function addTuiSignInLine(chatLog: Pick<ChatLogOperations, "addSystem">, result: unknown) {
  const connect = readMcpConnectAction(result);
  if (connect) {
    chatLog.addSystem(`Sign in to ${connect.serverName}: ${connect.authorizationUrl}`);
  }
  return connect;
}

/** History keeps tool results for verbose views, and sign-in results at every level. */
export function includeTuiHistoryMessage(message: unknown, verboseLevel: string | undefined) {
  const record = asOptionalObjectRecord(message);
  return (
    record !== undefined &&
    (record.role !== "toolResult" ||
      (verboseLevel ?? "off") !== "off" ||
      readMcpConnectAction(record) !== undefined)
  );
}

export function renderTuiHistoryToolResult(params: {
  chatLog: Pick<ChatLog, "startTool" | "addSystem">;
  message: Record<string, unknown>;
  items: AgentActivityItem[] | undefined;
  verboseLevel: string | undefined;
}): void {
  const { chatLog, message, items, verboseLevel } = params;
  addTuiSignInLine(chatLog, message);
  if ((verboseLevel ?? "off") === "off") {
    return;
  }
  const toolCallId = formatPrimitiveString(message.toolCallId, "");
  const toolName = formatPrimitiveString(message.toolName, "tool");
  const activity =
    items?.find((item) => item.toolCallId === toolCallId) ?? (items ? null : undefined);
  const component =
    activity === undefined
      ? chatLog.startTool(toolCallId, toolName, {})
      : chatLog.startTool(toolCallId, toolName, {}, undefined, activity);
  component.setResult(
    verboseLevel === "full"
      ? {
          content: Array.isArray(message.content) ? message.content : [],
          details: asOptionalObjectRecord(message.details),
        }
      : { content: [] },
    { isError: Boolean(message.isError) },
  );
}
