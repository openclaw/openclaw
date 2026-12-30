import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeChatSendMessageInput } from "../../../../src/gateway/chat-input-sanitize.js";

export function isNonSteerableTextSlashCommand(item: {
  text: string;
  widgetPrompt?: true;
  intent?: unknown;
}): boolean {
  if (item.widgetPrompt || item.intent) {
    return false;
  }
  const sanitized = sanitizeChatSendMessageInput(item.text);
  return sanitized.ok && sanitized.message.trim().startsWith("/");
}

export function hasServerTextSlashCommandMarker(message: unknown): boolean {
  return (
    asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.serverTextSlashCommand === true
  );
}
