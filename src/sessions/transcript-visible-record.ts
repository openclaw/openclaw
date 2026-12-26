import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIntermediateAssistantTranscriptMessage } from "../agents/embedded-agent-runner/message-visibility.js";
import { extractStoredAssistantText } from "../agents/tools/chat-history-text.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import type { SessionTranscriptEventMatch } from "../config/sessions/session-history-read.types.js";
import { resolveRawAssistantAnswerParts } from "../shared/assistant-answer-text.js";
import {
  isSilentAssistantTranscriptMessage,
  readTerminalSourceReplyDeliveryMirror,
} from "../shared/chat-message-content.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "../shared/model-fallback-notice.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { readNestedToolActivity } from "./nested-tool-activity.js";
import { isMirroredAssistantTranscriptMessage } from "./transcript-delivery-mirror.js";
import {
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "./transcript-events.js";

export function isAssistantResultEventForRun(event: unknown, runId: string): boolean {
  if (
    !isRecord(event) ||
    !isRecord(event.message) ||
    readSessionTranscriptRunId(event.message) !== runId ||
    resolveTerminalAssistantTranscriptRunId(event.message, runId) === undefined ||
    event.message.endTurn === false ||
    isIntermediateAssistantTranscriptMessage(event.message)
  ) {
    return false;
  }
  const mirror = event.message.openclawDeliveryMirror;
  if (
    isRecord(mirror) &&
    (mirror.kind === MODEL_FALLBACK_NOTICE_KIND ||
      (mirror.kind === "message-tool-source-reply" && mirror.final !== true))
  ) {
    return false;
  }
  return true;
}

export function isVisibleAssistantResultEventForRun(event: unknown, runId: string): boolean {
  if (!isAssistantResultEventForRun(event, runId) || !isRecord(event)) {
    return false;
  }
  const text = extractStoredAssistantText(event.message);
  return Boolean(text?.trim()) && !isSilentAssistantTranscriptMessage(event.message);
}

export function isEligibleRawContinuationBracketEventForRun(
  event: unknown,
  runId: string,
): boolean {
  if (!isAssistantResultEventForRun(event, runId) || !isRecord(event)) {
    return false;
  }
  if (isMirroredAssistantTranscriptMessage(event.message)) {
    return false;
  }
  const message = event.message;
  if (!isRecord(message)) {
    return false;
  }
  const parts = resolveRawAssistantAnswerParts({
    content: typeof message.text === "string" ? message.text : message.content,
    stopReason: message.stopReason,
    phase: message.phase,
  });
  return parts.some((part) => stripContinuationSignal(part).signal?.kind === "delegate");
}

export function createVisibleAssistantResultEventMatcher(
  runId: string,
  options?: { excludeMirrors?: boolean },
): (event: unknown) => boolean {
  let silentFinalSeen = false;
  return (event) => {
    if (!isAssistantResultEventForRun(event, runId) || !isRecord(event)) {
      return false;
    }
    if (options?.excludeMirrors && isMirroredAssistantTranscriptMessage(event.message)) {
      return false;
    }
    if (
      (isRecord(event.message) && event.message.display === true) ||
      readTerminalSourceReplyDeliveryMirror(event.message)
    ) {
      return isVisibleAssistantResultEventForRun(event, runId);
    }
    if (silentFinalSeen) {
      return false;
    }
    if (isSilentAssistantTranscriptMessage(event.message)) {
      silentFinalSeen = true;
      return false;
    }
    return isVisibleAssistantResultEventForRun(event, runId);
  };
}

export type { SessionTranscriptEventMatch } from "../config/sessions/session-history-read.types.js";

export function readInlineWidgetReceipt(message: unknown): Record<string, unknown> | undefined {
  const record = asOptionalRecord(message);
  if (!record) {
    return undefined;
  }
  const activity = readNestedToolActivity(record);
  const tool = activity?.details ?? (record.role === "toolResult" ? record : undefined);
  const details = asOptionalRecord(activity ? activity.details.result.details : record.details);
  return tool?.toolName === "show_widget" &&
    tool.isError !== true &&
    details?.kind === "canvas" &&
    typeof asOptionalRecord(details.view)?.id === "string" &&
    asOptionalRecord(details.presentation)?.target === "assistant_message"
    ? details
    : undefined;
}

/** These matches must come from the chat's current branch, so they need a current index. */
export function matchesCurrentBranchOnly(match: SessionTranscriptEventMatch): boolean {
  return match.kind === "canvas-widget" || match.kind === "acp-request";
}

export function matchesTranscriptEvent(
  event: unknown,
  match: SessionTranscriptEventMatch,
  projection?: "navigation",
): boolean {
  if (match.kind === "custom-entry") {
    const record = asOptionalRecord(event);
    return record?.type === "custom" && record.customType === match.customType;
  }
  if (match.kind === "latest") {
    return true;
  }
  if (match.kind === "visible-final" && projection !== "navigation") {
    return isVisibleAssistantResultEventForRun(event, match.runId);
  }
  if (match.kind === "earliest-raw-bracket" && projection !== "navigation") {
    return isEligibleRawContinuationBracketEventForRun(event, match.runId);
  }
  const message = asOptionalRecord(asOptionalRecord(event)?.message);
  if (match.kind === "canvas-widget") {
    if (asOptionalRecord(event)?.type !== "message" || !message) {
      return false;
    }
    if (projection === "navigation") {
      return message.role === "toolResult" || message.role === "custom";
    }
    const receipt = readInlineWidgetReceipt(message);
    return Boolean(receipt && asOptionalRecord(receipt.view)?.id === match.docId);
  }
  if (match.kind === "acp-request") {
    const { requestId } = match;
    const { id } = asOptionalRecord(event) ?? {};
    const key = message?.idempotencyKey;
    return requestId === undefined
      ? typeof key === "string" && key.includes(":acp:")
      : key === `${requestId}:acp:assistant` ||
          (message?.role === "user" &&
            (id === requestId || requestId.startsWith(`${String(id)}:acp:`)));
  }
  if (match.kind === "memory-import") {
    return (
      message?.role === "user" &&
      (projection === "navigation" ||
        Array.isArray(asOptionalRecord(message["__openclaw"])?.knowledgeMemorySources))
    );
  }
  if (match.kind === "idempotency") {
    return (
      message?.idempotencyKey === match.key &&
      (!match.assistant || message.role === "assistant") &&
      (match.runId === undefined || readSessionTranscriptRunId(message) === match.runId) &&
      (projection === "navigation" ||
        !match.deliveryMirror ||
        isOpenClawDeliveryMirrorAssistantMessage(message))
    );
  }
  return message?.role === "assistant" && readSessionTranscriptRunId(message) === match.runId;
}
