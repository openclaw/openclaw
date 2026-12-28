import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { stripInternalMetadataForDisplay } from "../auto-reply/reply/display-text-sanitize.js";
import { extractInboundSenderLabel } from "../auto-reply/reply/strip-inbound-meta.js";
import { stripUserEnvelopeForDisplay } from "../auto-reply/reply/user-envelope-display.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  hasLiteralAssistantMentionText,
} from "../shared/assistant-display-content.js";
import { mapChatDisplayMessages } from "./display-map.js";
import { projectChatWorkContextForDisplay } from "./work-context.js";

function extractMessageSenderLabel(entry: Record<string, unknown>): string | null {
  if (typeof entry.senderLabel === "string" && entry.senderLabel.trim()) {
    return entry.senderLabel.trim();
  }
  if (typeof entry.content === "string") {
    return extractInboundSenderLabel(entry.content);
  }
  if (Array.isArray(entry.content)) {
    for (const item of entry.content) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const text = (item as { text?: unknown }).text;
      if (typeof text !== "string") {
        continue;
      }
      const senderLabel = extractInboundSenderLabel(text);
      if (senderLabel) {
        return senderLabel;
      }
    }
  }
  if (typeof entry.text === "string") {
    return extractInboundSenderLabel(entry.text);
  }
  return null;
}

function stripEnvelopeFromContentWithRole(content: unknown[], role: string): unknown[] {
  const stripUserEnvelope = role === "user";
  return mapChatDisplayMessages(content, (item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const entry = item as Record<string, unknown>;
    const isRoleTextBlock =
      entry.type === "text" ||
      (role === "user" && entry.type === "input_text") ||
      (role === "assistant" && (entry.type === "input_text" || entry.type === "output_text"));
    if (!isRoleTextBlock || typeof entry.text !== "string") {
      return item;
    }
    const stripped = stripUserEnvelope
      ? stripUserEnvelopeForDisplay(entry.text)
      : stripInternalMetadataForDisplay(entry.text);
    return stripped === entry.text ? item : { ...entry, text: stripped };
  });
}

export function stripEnvelopeFromMessage(message: unknown): unknown {
  if (!message || typeof message !== "object") {
    return message;
  }
  const projected = projectChatWorkContextForDisplay(message);
  const entry = projected as Record<string, unknown>;
  if (hasLiteralAssistantMentionText(entry)) {
    return projected;
  }
  const role = typeof entry.role === "string" ? normalizeLowercaseStringOrEmpty(entry.role) : "";
  const stripUserEnvelope = role === "user";

  let next: Record<string, unknown> | undefined;
  const senderLabel = stripUserEnvelope ? extractMessageSenderLabel(entry) : null;
  if (senderLabel && entry.senderLabel !== senderLabel) {
    next = { ...entry, senderLabel };
  }

  const field =
    typeof entry.content === "string" || Array.isArray(entry.content) ? "content" : "text";
  const content = entry[field];
  if (typeof content === "string" || (field === "content" && Array.isArray(content))) {
    const stripped = Array.isArray(content)
      ? stripEnvelopeFromContentWithRole(content, role)
      : stripUserEnvelope
        ? stripUserEnvelopeForDisplay(content)
        : stripInternalMetadataForDisplay(content);
    if (stripped !== content) {
      next ??= { ...entry };
      next[field] = stripped;
    }
  }

  const displayContent = entry[ASSISTANT_DISPLAY_CONTENT_FIELD];
  if (role === "assistant" && Array.isArray(displayContent)) {
    const stripped = stripEnvelopeFromContentWithRole(displayContent, role);
    if (stripped !== displayContent) {
      next ??= { ...entry };
      next[ASSISTANT_DISPLAY_CONTENT_FIELD] = stripped;
    }
  }
  return next ?? projected;
}

export function stripEnvelopeFromMessages(messages: unknown[]): unknown[] {
  return mapChatDisplayMessages(messages, stripEnvelopeFromMessage);
}
