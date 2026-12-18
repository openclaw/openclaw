import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
} from "../sessions/transcript-events.js";
import {
  extractAssistantTranscriptSourceText,
  isSilentAssistantTranscriptMessage,
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import {
  extractAssistantTextForSilentCheck,
  hasAssistantDisplayableNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isAssistantTextContentType,
  isChatHistoryToolActivityBlock,
} from "./chat-display-projection.helpers.js";
import { projectPluginInlineView } from "./chat-display-projection.inline-view.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import { attachOpenClawTranscriptMeta } from "./session-transcript-entry-message.js";

function turnRowKind(row: unknown): "visible" | "silent" | "activity" | undefined {
  const message = asOptionalRecord(row);
  if (!message) {
    return undefined;
  }
  if (
    message.stopReason === "error" ||
    message.stopReason === "aborted" ||
    message.openclawRunError ||
    message.customType === "run-failed-before-reply"
  ) {
    return "visible";
  }
  const blocks = Array.isArray(message.content) ? message.content : undefined;
  if (
    blocks?.some((value: unknown) => {
      const block = asOptionalRecord(value);
      if (
        block?.type !== "tool_result" ||
        block.name !== "mcp__openclaw__message" ||
        block.is_error !== false ||
        !Array.isArray(block.content)
      ) {
        return false;
      }
      const text = asOptionalRecord(block.content[0])?.text;
      const line = typeof text === "string" ? text.split("\n", 1)[0] : undefined;
      return (
        line === "Sent visible reply to the current source conversation via internal-ui." ||
        line ===
          "Recorded reply in the current chat history via internal-ui. This send did not deliver it to an external channel."
      );
    })
  ) {
    return "visible";
  }
  if (message.role === "toolResult" || message.role === "tool") {
    return projectPluginInlineView(message.details, message) ? "visible" : "activity";
  }
  if (message.role === "custom") {
    const nested = readNestedToolActivity(message)?.details;
    if (nested) {
      return projectPluginInlineView(nested.result.details, nested) ? "visible" : "activity";
    }
  }
  if (message.role !== "assistant") {
    return message.role === "user" &&
      blocks?.length &&
      blocks.every((block: unknown) => asOptionalRecord(block)?.type === "tool_result")
      ? "activity"
      : undefined;
  }
  if (
    message.display === true ||
    message.openclawDisplayContent ||
    hasTranscriptMediaFacts(message) ||
    readTerminalSourceReplyDeliveryMirror(message) ||
    isOpenClawDeliveryMirrorAssistantMessage(message)
  ) {
    return "visible";
  }
  if (message.stopReason === "toolUse" || resolveAssistantMessagePhase(message) === "commentary") {
    return "activity";
  }
  const finished = message.stopReason === "stop" || message.stopReason === "end_turn";
  if (finished && message.display !== false) {
    if (isSilentAssistantTranscriptMessage(message)) {
      return "silent";
    }
    if (extractAssistantTranscriptSourceText(message)?.trim()) {
      return "visible";
    }
    if (
      (message.stopReason === "end_turn" ||
        asOptionalRecord(message["__openclaw"])?.runTerminal === true) &&
      (typeof message.content === "string" || Array.isArray(message.content)) &&
      !hasAssistantDisplayableNonTextContent(message) &&
      !extractAssistantTextForSilentCheck(message)?.trim()
    ) {
      return "silent";
    }
  }
  if (
    blocks?.length &&
    blocks.some(
      (block: unknown) =>
        isChatHistoryToolActivityBlock(block) ||
        isAssistantInternalReasoningContentType(asOptionalRecord(block)?.type),
    ) &&
    blocks.every((block: unknown) => {
      const type = asOptionalRecord(block)?.type;
      return (
        isChatHistoryToolActivityBlock(block) ||
        isAssistantInternalReasoningContentType(type) ||
        isAssistantTextContentType(type)
      );
    })
  ) {
    return "activity";
  }
  if (
    message.display !== false &&
    (extractAssistantTextForSilentCheck(message)?.trim() ||
      hasAssistantDisplayableNonTextContent(message))
  ) {
    return "visible";
  }
  return undefined;
}

export function chatTurnRunId(message: unknown): string | undefined {
  return (
    readSessionTranscriptRunId(message) ??
    readSessionTranscriptFailureRunId(message) ??
    readNestedToolActivity(message)?.details.runId
  );
}

export class ChatTurnVisibility {
  private readonly outcomes = new Map<string, "silent" | "visible">();

  observe(key: string | undefined, message: unknown): void {
    if (!key || this.outcomes.get(key) === "visible") {
      return;
    }
    const kind = turnRowKind(message);
    if (kind === "silent" || kind === "visible") {
      this.outcomes.set(key, kind);
    }
  }

  observeRun(message: unknown): void {
    this.observe(chatTurnRunId(message), message);
  }

  observeNative(message: unknown): void {
    const key = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.turnExternalId;
    if (typeof key === "string") {
      this.observe(key, message);
    }
  }

  outcome(key: unknown): "silent" | "visible" | undefined {
    return typeof key === "string" ? this.outcomes.get(key) : undefined;
  }
}

export function isChatTurnActivity(message: unknown): boolean {
  const kind = turnRowKind(message);
  return kind === "activity";
}

export function isSilentChatTurnEnd(message: unknown): boolean {
  const stop = asOptionalRecord(message)?.stopReason;
  return (
    (stop === "stop" || stop === "end_turn") &&
    Boolean(readSessionTranscriptRunId(message)) &&
    turnRowKind(message) === "silent"
  );
}

export function markSilentTurnActivity(messages: unknown[]): unknown[] {
  if (messages.length < 2 || !messages.some(isSilentChatTurnEnd)) {
    return messages;
  }
  const turns = new ChatTurnVisibility();
  for (const message of messages) {
    turns.observeRun(message);
  }
  return mapChatDisplayMessages(messages, (message) =>
    turns.outcome(chatTurnRunId(message)) === "silent" && isChatTurnActivity(message)
      ? attachOpenClawTranscriptMeta(message, { silentTurnActivity: true })
      : message,
  );
}
