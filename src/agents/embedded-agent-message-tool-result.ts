import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getProgressPost } from "./embedded-agent-helpers/messaging-dedupe.js";
import { readEmbeddedMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import {
  isDeliveredMessageToolOnlySourceReplyResult,
  isDeliveredMessagingToolResult,
  resolveMessageToolSourceReplyFinal,
} from "./embedded-agent-message-tool-source-reply.js";
import {
  extractMessagingToolSendResult,
  extractMessagingToolSourceReplyPayload,
  isDeliveredMessagingToolSendToCurrentSource,
} from "./embedded-agent-messaging-extraction.js";
import { isMessagingToolSendAction } from "./embedded-agent-messaging.js";
import type { MessagingToolSend } from "./embedded-agent-messaging.types.js";
import { readToolResultDetails } from "./tool-result-error.js";

/** The turn's own route, as a runner knows it. */
type MessagingToolResultRoute = {
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  config?: OpenClawConfig;
  messageChannel?: string;
  messageProvider?: string;
  agentAccountId?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  sessionKey?: string;
  messageToolFinalByDefault?: boolean;
};

/**
 * How a messaging tool result counts for the turn: delivered or not, its confirmed target, and
 * whether it is the turn's reply. Shared by every runner that reads tool results, so they agree.
 */
export function classifyMessagingToolResult(params: {
  route: MessagingToolResultRoute;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  isError: boolean;
  target?: MessagingToolSend;
}) {
  const { route, toolName, args, result, isError } = params;
  const receipt = readEmbeddedMessageDeliveryFact(readToolResultDetails(result)?.messageDelivery);
  const delivered = receipt
    ? receipt.status === "settled" && (!isError || receipt.partialDelivery)
    : isDeliveredMessagingToolResult(params);
  if (!delivered) {
    return undefined;
  }
  const isMessagingSend = isMessagingToolSendAction(toolName, args);
  const sourceReplyPayload = isMessagingSend
    ? extractMessagingToolSourceReplyPayload(result)
    : undefined;
  const confirmedTarget = params.target && extractMessagingToolSendResult(params.target, result);
  const currentSourceReply = isDeliveredMessageToolOnlySourceReplyResult({
    sourceReplyDeliveryMode: route.sourceReplyDeliveryMode,
    toolName,
    args,
    result,
    isError,
    allowExplicitSourceRoute: isDeliveredMessagingToolSendToCurrentSource({
      send: confirmedTarget,
      config: route.config,
      currentProvider: route.messageChannel ?? route.messageProvider,
      currentAccountId: route.agentAccountId,
      currentChannelId: route.currentChannelId,
      currentThreadId: route.currentThreadTs,
      sessionKey: route.sessionKey,
      deliveredPayload: result,
    }),
    deliveryConfirmed: true,
  });
  const sourceReplyFinal =
    currentSourceReply || sourceReplyPayload
      ? resolveMessageToolSourceReplyFinal(args, route.messageToolFinalByDefault)
      : undefined;
  return {
    sourceReplyDelivered: receipt?.sourceReplyDelivered === true,
    partialDelivery: receipt?.partialDelivery === true,
    isMessagingSend,
    sourceReplyPayload,
    confirmedTarget,
    currentSourceReply,
    sourceReplyFinal,
    // A progress post (`final: false`) is delivered but is not the turn's reply. The receipt
    // carries the mark even when the send named no target.
    progress: (getProgressPost(receipt) ?? getProgressPost(confirmedTarget)) !== undefined,
  };
}
