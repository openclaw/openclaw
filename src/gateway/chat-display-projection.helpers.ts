import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { appendReplyMediaFailures, type ReplyMediaFailure } from "../auto-reply/reply-payload.js";
import { isToolCallContentType, isToolResultContentType } from "../chat/tool-content.js";
import {
  asRoleContentMessage,
  extractAssistantTextForSilentCheck,
  hasAssistantNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isDisplayHeartbeatAcknowledgement,
  isProjectedForwardedMessage,
} from "../config/sessions/session-history-visibility.js";
import { isRelativeAssistantMediaReference, splitMediaOutput } from "../media/parse-output.js";
import {
  isCompletionReportInputProvenance,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType as isAssistantTextContentType,
} from "../shared/chat-message-content.js";
import {
  readSubagentCompletions,
  subagentCompletionMessage,
} from "../shared/subagent-completion.js";
import {
  isContractToolCallBlock,
  isContractToolResultBlock,
} from "../shared/tool-block-contract.js";

export {
  asRoleContentMessage,
  extractAssistantTextForSilentCheck,
  hasAssistantNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isProjectedForwardedMessage,
  isDisplayHeartbeatAcknowledgement,
  isAssistantTextContentType,
};
export {
  extractProjectedText,
  isHiddenChatMessage,
  isSubagentAnnounceInterSessionUserMessage,
} from "../config/sessions/session-history-hidden-message.js";
export type { RoleContentMessage } from "../config/sessions/session-history-visibility.js";

export const DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS = 8_000;

export function projectReplyMediaFailureText(
  message: Record<string, unknown>,
): Record<string, unknown> {
  if (message.role !== "assistant") {
    return message;
  }
  const failures: ReplyMediaFailure[] = [];
  for (const value of Array.isArray(message.content) ? message.content : []) {
    const block = readRecord(value);
    const attachment =
      block?.type === "attachment_error" ? readRecord(block.attachment) : undefined;
    const kind = attachment?.kind;
    if (
      attachment?.code === "file-too-large" &&
      (kind === "image" || kind === "audio" || kind === "video" || kind === "document")
    ) {
      failures.push({
        code: "file-too-large",
        kind,
        label: `${kind === "document" ? "file" : kind} attachment`,
      });
    }
  }
  if (failures.length === 0) {
    return message;
  }
  const caption = extractAssistantPhaseText({ content: message.content, phase: message.phase });
  return {
    ...message,
    text: [appendReplyMediaFailures(undefined, failures), caption].filter(Boolean).join("\n"),
  };
}

export function stripPrivateToolCallContextForDisplay(entry: Record<string, unknown>): boolean {
  if (entry.type !== "toolCall" || entry.name !== "sessions_yield") {
    return false;
  }
  let changed = false;
  for (const field of ["arguments", "input"]) {
    const toolInput = readRecord(entry[field]);
    if (!toolInput || !("message" in toolInput)) {
      continue;
    }
    const { message: _, ...publicInput } = toolInput;
    entry[field] = publicInput;
    changed = true;
  }
  return changed;
}

export function takeAssistantManagedMediaUrlsForDisplay(
  entry: Record<string, unknown>,
  role: string,
): { changed: boolean; urls: string[] } {
  const delivery = role === "assistant" ? readRecord(entry.openclawDelivery) : undefined;
  const urls = Array.isArray(delivery?.mediaUrls)
    ? delivery.mediaUrls.filter((url): url is string => typeof url === "string")
    : [];
  if (!delivery || !Object.hasOwn(delivery, "mediaUrls")) {
    return { changed: false, urls };
  }
  const projectedDelivery = { ...delivery };
  delete projectedDelivery.mediaUrls;
  if (Object.keys(projectedDelivery).length > 0) {
    entry.openclawDelivery = projectedDelivery;
  } else {
    delete entry.openclawDelivery;
  }
  return { changed: true, urls };
}

export function stripAssistantMediaDirectivesForDisplay(
  text: string,
  managedMediaUrls: readonly string[],
): string {
  if (managedMediaUrls.length === 0 || !/(?:^|[\r\n])\s*MEDIA:/iu.test(text)) {
    return text;
  }
  const managed = new Set(managedMediaUrls.map((url) => url.trim()).filter(Boolean));
  const parsed = splitMediaOutput(text, {
    extractAudioDirectives: false,
  });
  if (
    !parsed.mediaUrls?.some(
      (url) => isRelativeAssistantMediaReference(url) && managed.has(url.trim()),
    )
  ) {
    return text;
  }
  return (parsed.segments ?? [])
    .filter(
      (segment) =>
        segment.type !== "media" ||
        !isRelativeAssistantMediaReference(segment.url) ||
        !managed.has(segment.url.trim()),
    )
    .map((segment) => (segment.type === "media" ? `MEDIA:${segment.url}` : segment.text))
    .join("\n");
}

export function resolveEffectiveChatHistoryMaxChars(maxChars?: number): number {
  if (typeof maxChars === "number") {
    return maxChars;
  }
  return DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS;
}

export function isChatHistoryToolActivityBlock(block: unknown): boolean {
  const type = readRecord(block)?.type;
  return (
    isToolCallContentType(type) ||
    isToolResultContentType(type) ||
    isContractToolCallBlock(block) ||
    isContractToolResultBlock(block)
  );
}

export function markChatHistoryDisplayTruncated(
  metadata: unknown,
  truncatedField?: "details" | "activity",
) {
  const previous = readRecord(metadata);
  const next: Record<string, unknown> = {
    ...previous,
    truncated: true,
    reason: typeof previous?.reason === "string" ? previous.reason : "display-cap",
  };
  if (truncatedField === undefined) {
    delete next.truncatedField;
  } else if (previous?.truncated !== true || previous.truncatedField === "details") {
    next.truncatedField = truncatedField;
  }
  return next;
}

export function truncateChatHistoryText(
  text: string,
  maxChars: number = DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  preserveExactPrefix = false,
  toolResultMaxChars?: number,
): { text: string; truncated: boolean } {
  let limit = maxChars;
  if (toolResultMaxChars !== undefined && toolResultMaxChars < Math.min(text.length, maxChars)) {
    const preview = truncateUtf16Safe(text, maxChars);
    if (!/^\s*[[{]/u.test(preview) || safeParseJson(preview) === undefined) {
      limit = toolResultMaxChars;
    }
  }
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const prefix = truncateUtf16Safe(text, limit);
  return {
    text: preserveExactPrefix || !prefix.trim() ? prefix : `${prefix}\n...(truncated)...`,
    truncated: true,
  };
}

export function hasAssistantDisplayableNonTextContent(message: unknown): boolean {
  return hasAssistantNonTextContent(message, false);
}

export function shouldPreserveAssistantControlReplyText(message: Record<string, unknown>): boolean {
  if (isProjectedForwardedMessage(message)) {
    return true;
  }
  return hasAssistantDisplayableNonTextContent(message);
}

export function isCronRunMessage(message: Record<string, unknown>): boolean {
  const provenance = normalizeInputProvenance(message.provenance);
  return (
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === "cron" &&
    Boolean(provenance.jobId && provenance.runId && provenance.sourceSessionKey)
  );
}

export function isForwardedUserMessage(message: Record<string, unknown>): boolean {
  return message.role === "user" && hasForwardedMessageProvenance(message);
}

const TOOL_MESSAGE_ENVELOPE_FIELDS = [
  "toolCallId",
  "tool_call_id",
  "toolUseId",
  "tool_use_id",
  "toolName",
  "tool_name",
] as const;

export function userMessageStartsDisplayTurn(message: Record<string, unknown>): boolean {
  if (TOOL_MESSAGE_ENVELOPE_FIELDS.some((field) => typeof message[field] === "string")) {
    return false;
  }
  return !Array.isArray(message.content)
    ? true
    : !message.content.some((block) => {
        const type = readRecord(block)?.type;
        return isToolCallContentType(type) || isToolResultContentType(type);
      });
}

function hasForwardedMessageProvenance(message: Record<string, unknown>): boolean {
  const provenance = normalizeInputProvenance(message.provenance);
  return (
    (provenance?.kind === "inter_session" && provenance.sourceTool === "sessions_send") ||
    isCronRunMessage(message)
  );
}

export function projectCompletionReportInput(
  message: Record<string, unknown>,
  boundary: boolean | string,
) {
  if (!isCompletionReportInputProvenance(message.provenance)) {
    return message;
  }
  const recorded = readRecord(message["__openclaw"])?.subagentCompletions;
  const completions = readSubagentCompletions(recorded);
  if (
    !completions.length &&
    !(boundary === "subagent" && Array.isArray(recorded) && recorded.length)
  ) {
    return message;
  }
  const receipt = subagentCompletionMessage(message, completions);
  return boundary ? attachProjectedTurnBoundary(receipt, boundary) : receipt;
}

export function attachProjectedTurnBoundary(
  message: Record<string, unknown>,
  boundary: true | string,
): Record<string, unknown> {
  const metadata = readRecord(message["__openclaw"]);
  return {
    ...message,
    __openclaw: {
      ...metadata,
      ...(boundary === "subagent" ? {} : { turnBoundary: true }),
      ...(boundary === true ? {} : { continuation: { source: boundary } }),
    },
  };
}
