import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexServerNotification, JsonObject, JsonValue } from "./protocol.js";
import { isJsonObject } from "./protocol.js";

export const NATIVE_SUBAGENT_NOTIFICATION_METHODS = new Set([
  "thread/started",
  "thread/closed",
  "thread/status/changed",
  "turn/started",
  "turn/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/started",
  "item/completed",
  "rawResponseItem/completed",
]);
const CODEX_SUBAGENT_NOTIFICATION_START = "<subagent_notification>";
const CODEX_SUBAGENT_NOTIFICATION_END = "</subagent_notification>";

type CodexNativeSubagentCompletionDetails = {
  status: "succeeded" | "failed" | "cancelled";
  statusLabel: string;
  result: string;
};

export type CodexNativeSubagentCompletion = CodexNativeSubagentCompletionDetails & {
  childThreadId: string;
};

type CodexNativeSubagentNotificationCompletion = CodexNativeSubagentCompletionDetails & {
  agentPath: string;
};

export type CodexNativeSubagentNotification = {
  threadId?: string;
  completions: CodexNativeSubagentNotificationCompletion[];
  receipts: Array<{ id: string; agentPath: string; result?: string; statusResult?: string }>;
};

function extractCodexNativeSubagentCompletions(
  item: JsonObject,
): CodexNativeSubagentNotificationCompletion[] {
  if (item.role !== "user") {
    return [];
  }
  const content = item.content;
  const metadata = item.internal_chat_message_metadata_passthrough;
  const kinds = isJsonObject(metadata) ? metadata.content_item_kinds : undefined;
  if (
    item.type !== "message" ||
    !Array.isArray(content) ||
    !Array.isArray(kinds) ||
    content.length !== kinds.length
  ) {
    return [];
  }
  return content.flatMap((entry, index) => {
    if (
      kinds[index] !== "multi_agent.subagent_notification" ||
      !isJsonObject(entry) ||
      entry.type !== "input_text"
    ) {
      return [];
    }
    const text = readString(entry, "text")?.trim();
    if (
      !text?.startsWith(CODEX_SUBAGENT_NOTIFICATION_START) ||
      !text.endsWith(CODEX_SUBAGENT_NOTIFICATION_END)
    ) {
      return [];
    }
    let payload: JsonValue;
    try {
      payload = JSON.parse(
        text
          .slice(CODEX_SUBAGENT_NOTIFICATION_START.length, -CODEX_SUBAGENT_NOTIFICATION_END.length)
          .trim(),
      );
    } catch {
      return [];
    }
    if (!isJsonObject(payload)) {
      return [];
    }
    const agentPath = readString(payload, "agent_path")?.trim();
    const completion = readCompletionStatus(payload.status);
    return agentPath && completion ? [{ agentPath, ...completion }] : [];
  });
}

export function readCodexNativeFinalAnswer(item: JsonObject) {
  const author = readString(item, "author");
  const recipient = readString(item, "recipient");
  const content = item.content;
  if (
    item.type !== "agent_message" ||
    !author ||
    !recipient ||
    !Array.isArray(content) ||
    content.length !== 1
  ) {
    return undefined;
  }
  const part = content[0];
  const text =
    isJsonObject(part) && part.type === "input_text" ? readString(part, "text") : undefined;
  const prefix = `Message Type: FINAL_ANSWER\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`;
  return text?.startsWith(prefix) ? { author, result: text.slice(prefix.length) } : undefined;
}

export function readCodexNativeSubagentNotification(
  notification: CodexServerNotification,
): CodexNativeSubagentNotification {
  const params = isJsonObject(notification.params) ? notification.params : undefined;
  const item = isJsonObject(params?.item) ? params.item : undefined;
  const completions =
    item && notification.method === "rawResponseItem/completed"
      ? extractCodexNativeSubagentCompletions(item)
      : [];
  const receipts: CodexNativeSubagentNotification["receipts"] = [];
  const addReceipt = (agentPath: string, result?: string, statusResult?: string) => {
    receipts.push({
      id: `${notification.method}:${readString(item, "id") ?? JSON.stringify(item)}:${agentPath}`,
      agentPath,
      result,
      ...(statusResult !== undefined ? { statusResult } : {}),
    });
  };
  if (
    notification.method === "item/completed" &&
    item?.type === "collabAgentToolCall" &&
    item.tool === "wait" &&
    (item.status === "completed" || item.status === "failed") &&
    item.senderThreadId === params?.threadId &&
    Array.isArray(item.receiverThreadIds) &&
    isJsonObject(item.agentsStates)
  ) {
    const receivers = new Set(item.receiverThreadIds);
    for (const [threadId, state] of Object.entries(item.agentsStates)) {
      if (
        receivers.has(threadId) &&
        isJsonObject(state) &&
        ["completed", "errored", "shutdown", "notFound"].includes(readString(state, "status") ?? "")
      ) {
        const message = readString(state, "message");
        const status = state.status;
        const nativeStatus =
          status === "completed"
            ? { completed: null }
            : status === "notFound"
              ? "not_found"
              : status;
        const statusResult =
          message === undefined ? readCompletionStatus(nativeStatus)?.result : undefined;
        addReceipt(threadId, message, statusResult);
      }
    }
  } else if (
    notification.method === "rawResponseItem/completed" &&
    item?.type === "agent_message"
  ) {
    const answer = readCodexNativeFinalAnswer(item);
    if (answer) {
      addReceipt(answer.author, answer.result);
    }
  } else {
    for (const completion of completions) {
      addReceipt(completion.agentPath, completion.result);
    }
  }
  return { threadId: readString(params, "threadId")?.trim(), completions, receipts };
}

function readCompletionStatus(
  status: JsonValue | undefined,
): CodexNativeSubagentCompletionDetails | undefined {
  if (status === "shutdown" || status === "not_found") {
    return {
      status: status === "shutdown" ? "cancelled" : "failed",
      statusLabel: status,
      result: "(no output)",
    };
  }
  if (!isJsonObject(status)) {
    return undefined;
  }
  const completed = status.completed;
  if (completed === null || typeof completed === "string") {
    const result = completed?.trim();
    return {
      status: "succeeded",
      statusLabel: result ? "completed" : "completed_without_final_message",
      result: result || "Subagent completed without a final assistant message.",
    };
  }
  const error = readString(status, "errored");
  return error === undefined
    ? undefined
    : { status: "failed", statusLabel: "errored", result: error.trim() || "(no output)" };
}

export function isNoFinalCompletion(completion: CodexNativeSubagentCompletion): boolean {
  return (
    completion.status === "succeeded" &&
    completion.statusLabel === "completed_without_final_message"
  );
}
