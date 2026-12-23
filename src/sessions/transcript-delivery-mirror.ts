import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readTerminalSourceReplyDeliveryMirror } from "../shared/chat-message-content.js";

export function isMirroredAssistantTranscriptMessage(message: unknown): boolean {
  if (!isRecord(message)) {
    return false;
  }
  return (
    message.display === true ||
    message.model === "delivery-mirror" ||
    isRecord(message.openclawDeliveryMirror) ||
    Boolean(readTerminalSourceReplyDeliveryMirror(message))
  );
}
