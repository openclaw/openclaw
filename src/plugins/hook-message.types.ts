import type { MessageHookMediaFact } from "../hooks/message-hook-media.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { MessagePresentation } from "../interactive/payload.js";
import type { PluginConversationBinding } from "./conversation-binding.types.js";
import type { AsyncPluginHook } from "./hook-handler.types.js";

export type PluginHookBeforeChannelIngressEvent = { event: unknown };

export type PluginHookBeforeChannelIngressResult = { event?: unknown };

export type PluginHookBeforeChannelIngressContext = {
  channelId: string;
  accountId?: string;
  signal: AbortSignal;
};

export type PluginHookMediaFact = MessageHookMediaFact;

export type PluginHookLocation = {
  latitude: number;
  longitude: number;
  accuracy?: number;
  name?: string;
  address?: string;
  source?: "pin" | "place" | "live";
  isLive?: boolean;
  livePeriodSeconds?: number;
  caption?: string;
};

export type PluginHookProviderUpdate = {
  id: string;
  kind: string;
  messageId?: string;
  messageTimestamp?: number;
  editedTimestamp?: number;
};

export type PluginHookInboundMessageMetadata = Record<string, unknown> & {
  /** @deprecated Use the first `event.media` fact with a defined `path`. */
  mediaPath?: string;
  /** @deprecated Use the first `event.media` fact's `url ?? path`. */
  mediaUrl?: string;
  /** @deprecated Use the first `event.media` fact's `contentType ?? kind`. */
  mediaType?: string;
  /** @deprecated Collect defined `path` values from `event.media` in order. */
  mediaPaths?: string[];
  /** @deprecated Collect each defined `url ?? path` from `event.media` in order. */
  mediaUrls?: string[];
  /** @deprecated Collect each defined `contentType ?? kind` from `event.media` in order. */
  mediaTypes?: string[];
  /** @deprecated Use the first `event.originalMedia` fact with a defined `path`. */
  originalMediaPath?: string;
  /** @deprecated Use the first `event.originalMedia` fact's `url ?? path`. */
  originalMediaUrl?: string;
  /** @deprecated Use the first `event.originalMedia` fact's `contentType ?? kind`. */
  originalMediaType?: string;
  /** @deprecated Collect defined `path` values from `event.originalMedia` in order. */
  originalMediaPaths?: string[];
  /** @deprecated Collect each defined `url ?? path` from `event.originalMedia` in order. */
  originalMediaUrls?: string[];
  /** @deprecated Collect each defined `contentType ?? kind` from `event.originalMedia` in order. */
  originalMediaTypes?: string[];
  /** @deprecated Use `event.mediaStagingPending`. */
  mediaStagingPending?: boolean;
};

export type PluginHookMessageContext = {
  channelId: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
  runId?: string;
  messageId?: string;
  senderId?: string;
  replyToId?: string;
  replyToIdFull?: string;
  replyToBody?: string;
  replyToSender?: string;
  replyToIsQuote?: boolean;
  trace?: DiagnosticTraceContext;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  callDepth?: number;
};

export type PluginHookInboundClaimContext = PluginHookMessageContext & {
  agentId?: string;
  parentConversationId?: string;
  senderId?: string;
  messageId?: string;
  pluginBinding?: PluginConversationBinding;
};

export type PluginHookInboundClaimEvent = PluginHookInboundMessageFacts & {
  body?: string;
  bodyForAgent?: string;
  transcript?: string;
  channel: string;
  accountId?: string;
  conversationId?: string;
  parentConversationId?: string;
  senderName?: string;
  senderUsername?: string;
  isGroup: boolean;
  commandAuthorized?: boolean;
  senderIsOwner?: boolean;
  wasMentioned?: boolean;
};

type PluginHookInboundMessageFacts = {
  content: string;
  timestamp?: number;
  threadId?: string | number;
  messageId?: string;
  senderId?: string;
  replyToId?: string;
  replyToIdFull?: string;
  replyToBody?: string;
  replyToSender?: string;
  replyToIsQuote?: boolean;
  sessionKey?: string;
  runId?: string;
  trace?: DiagnosticTraceContext;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  location?: PluginHookLocation;
  providerUpdate?: PluginHookProviderUpdate;
  media?: PluginHookMediaFact[];
  originalMedia?: PluginHookMediaFact[];
  mediaStagingPending?: boolean;
  metadata?: PluginHookInboundMessageMetadata;
};

export type PluginHookMessageReceivedEvent = PluginHookInboundMessageFacts & {
  from: string;
};

export type PluginHookMessageSendingEvent = {
  to: string;
  content: string;
  /**
   * This recipient's card (title, blocks, buttons), when it has one. Each handler gets its own copy.
   * Set only for delivery through shared outbound preparation; a channel that sends a reply itself
   * can omit it even when the message has buttons. The host's "From ..." origin block is left out.
   */
  presentation?: MessagePresentation;
  replyToId?: string | number;
  threadId?: string | number;
  metadata?: Record<string, unknown>;
};

type PluginHookMessageSendingResult = {
  content?: string;
  /**
   * Replaces `event.presentation` for this recipient. Ignored when the event had none.
   * A card with no title and no blocks removes the card; omit the field to keep it.
   * Text that is only the card's fallback changes with the card unless `content` is also returned.
   */
  presentation?: MessagePresentation;
  cancel?: boolean;
  cancelReason?: string;
  metadata?: Record<string, unknown>;
};

export type PluginHookMessageSentEvent = {
  to: string;
  content: string;
  success: boolean;
  messageId?: string;
  sessionKey?: string;
  runId?: string;
  trace?: DiagnosticTraceContext;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  error?: string;
};

export type PluginMessageHookHandlerMap = {
  before_channel_ingress: AsyncPluginHook<
    PluginHookBeforeChannelIngressEvent,
    PluginHookBeforeChannelIngressContext,
    PluginHookBeforeChannelIngressResult
  >;
  message_received: AsyncPluginHook<PluginHookMessageReceivedEvent, PluginHookMessageContext>;
  message_sending: AsyncPluginHook<
    PluginHookMessageSendingEvent,
    PluginHookMessageContext,
    PluginHookMessageSendingResult
  >;
  message_sent: AsyncPluginHook<PluginHookMessageSentEvent, PluginHookMessageContext>;
};
