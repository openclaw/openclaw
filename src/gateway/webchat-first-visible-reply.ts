import { performance } from "node:perf_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import { createFirstVisibleReplyTimer } from "../infra/first-visible-reply.js";
import { isWebchatClient } from "../utils/message-channel.js";
import {
  extractAssistantTextForSilentCheck,
  hasAssistantDisplayableNonTextContent,
} from "./chat-display-projection.helpers.js";
import type { ChatRunRegistration } from "./server-chat-state.js";
import type { NormalizedChatSendRequest } from "./server-methods/chat-send-request.js";
import { isDirectGatewayUserClient } from "./server-methods/cron-creator-authority-admission.js";
import type { GatewayClient } from "./server-methods/types.js";

export function prepareWebchatFirstVisibleReply({
  client,
  request,
  systemGenerated,
}: {
  client: GatewayClient | null;
  request: Pick<
    NormalizedChatSendRequest,
    "chatSendReceivedAtMs" | "explicitOrigin" | "systemInputProvenance"
  >;
  systemGenerated: boolean;
}): ChatRunRegistration["onChatFrameSent"] {
  const connId = client?.connId;
  if (
    !connId ||
    !isWebchatClient(client.connect.client) ||
    !isDirectGatewayUserClient(client) ||
    systemGenerated ||
    request.explicitOrigin ||
    request.systemInputProvenance
  ) {
    return undefined;
  }
  const record = createFirstVisibleReplyTimer(
    "webchat",
    performance.timeOrigin + request.chatSendReceivedAtMs,
  );
  let observed = false;
  return (recipient, payload) => {
    if (observed || recipient !== connId) {
      return;
    }
    const frame = asOptionalRecord(payload);
    if (frame?.state !== "delta" && frame?.state !== "final") {
      return;
    }
    const message = asOptionalRecord(frame.message);
    if (message?.role !== "assistant" || message.display === false) {
      return;
    }
    const text = extractAssistantTextForSilentCheck(message)?.trim();
    if ((!text || isSilentReplyText(text)) && !hasAssistantDisplayableNonTextContent(message)) {
      return;
    }
    observed = true;
    record();
  };
}
