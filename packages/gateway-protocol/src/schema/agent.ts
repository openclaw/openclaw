import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { InputProvenanceSchema, NonEmptyString, SessionLabelString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION = "task_completion";
const AGENT_INTERNAL_EVENT_SOURCES = [
  "subagent",
  "cron",
  "image_generation",
  "video_generation",
  "music_generation",
] as const;
const AGENT_INTERNAL_EVENT_STATUSES = ["ok", "timeout", "error", "unknown"] as const;
const CONVERSATION_REF_PATTERN = "^conv_[a-f0-9]{32}$";

const AgentGeneratedAttachmentSchema = closedObject({
  type: Type.Optional(Type.String({ enum: ["image", "audio", "video", "file"] })),
  path: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
  mediaUrl: Type.Optional(Type.String()),
  filePath: Type.Optional(Type.String()),
  mimeType: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  sizeBytes: Type.Optional(Type.Number()),
  durationMs: Type.Optional(Type.Number()),
  width: Type.Optional(Type.Number()),
  height: Type.Optional(Type.Number()),
});

const AgentInternalEventSchema = closedObject({
  type: Type.Literal(AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION),
  source: Type.String({ enum: [...AGENT_INTERNAL_EVENT_SOURCES] }),
  childSessionKey: Type.String(),
  childSessionId: Type.Optional(Type.String()),
  announceType: Type.String(),
  taskLabel: Type.String(),
  status: Type.String({ enum: [...AGENT_INTERNAL_EVENT_STATUSES] }),
  statusLabel: Type.String(),
  result: Type.String(),
  noVisibleResult: Type.Optional(Type.Boolean()),
  modelRouteChange: Type.Optional(Type.String()),
  attachments: Type.Optional(Type.Array(AgentGeneratedAttachmentSchema)),
  mediaUrls: Type.Optional(Type.Array(Type.String())),
  statsLine: Type.Optional(Type.String()),
  replyInstruction: Type.String(),
});

export const AgentEventSchema = closedObject({
  runId: NonEmptyString,
  seq: Type.Integer({ minimum: 0 }),
  stream: NonEmptyString,
  ts: Type.Integer({ minimum: 0 }),
  spawnedBy: Type.Optional(NonEmptyString),
  isHeartbeat: Type.Optional(Type.Boolean()),
  data: Type.Record(Type.String(), Type.Unknown()),
  preamble: Type.Optional(
    closedObject({
      retainedText: Type.Optional(Type.String()),
    }),
  ),
});

const MessageActionReplyModeSchema = stringLiteralUnion(["off", "first", "all", "batched"]);

const MessageActionToolContextSchema = closedObject({
  currentChannelId: Type.Optional(Type.String()),
  currentMessagingTarget: Type.Optional(Type.String()),
  currentGraphChannelId: Type.Optional(Type.String()),
  currentChannelProvider: Type.Optional(Type.String()),
  currentThreadTs: Type.Optional(Type.String()),
  currentMessageId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  replyToMode: Type.Optional(MessageActionReplyModeSchema),
  hasRepliedRef: Type.Optional(
    closedObject({
      value: Type.Boolean(),
    }),
  ),
  sameChannelThreadRequired: Type.Optional(Type.Boolean()),
  skipCrossContextDecoration: Type.Optional(Type.Boolean()),
});

const MessageActionReplyFactsSchema = Type.Union([
  closedObject({ replyToId: NonEmptyString, source: Type.Literal("explicit") }),
  closedObject({
    replyToId: NonEmptyString,
    source: Type.Literal("implicit"),
    mode: stringLiteralUnion(["first", "all"]),
  }),
]);

export const MessageActionParamsSchema = closedObject({
  channel: NonEmptyString,
  action: NonEmptyString,
  params: Type.Record(Type.String(), Type.Unknown()),
  reply: Type.Optional(MessageActionReplyFactsSchema),
  accountId: Type.Optional(Type.String()),
  requesterAccountId: Type.Optional(Type.String()),
  requesterSenderId: Type.Optional(Type.String()),
  senderIsOwner: Type.Optional(Type.Boolean()),
  sessionKey: Type.Optional(Type.String()),
  sessionId: Type.Optional(Type.String()),
  inboundTurnKind: Type.Optional(Type.String({ enum: ["user_request", "room_event"] })),
  agentId: Type.Optional(Type.String()),
  toolContext: Type.Optional(MessageActionToolContextSchema),
  conversationReadOrigin: Type.Optional(Type.Literal("direct-operator")),
  idempotencyKey: NonEmptyString,
});

export const SendParamsSchema = closedObject({
  to: NonEmptyString,
  message: Type.Optional(Type.String()),
  mediaUrl: Type.Optional(Type.String()),
  mediaUrls: Type.Optional(Type.Array(Type.String())),
  buffer: Type.Optional(Type.String()),
  filename: Type.Optional(Type.String()),
  contentType: Type.Optional(Type.String()),
  asVoice: Type.Optional(Type.Boolean()),
  gifPlayback: Type.Optional(Type.Boolean()),
  channel: Type.Optional(Type.String()),
  accountId: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
  replyToId: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.String()),
  forceDocument: Type.Optional(Type.Boolean()),
  silent: Type.Optional(Type.Boolean()),
  parseMode: Type.Optional(Type.Literal("HTML")),
  sessionKey: Type.Optional(Type.String()),
  idempotencyKey: NonEmptyString,
});

export const ConversationListParamsSchema = closedObject({
  agentId: NonEmptyString,
  channel: Type.Optional(NonEmptyString),
  threads: Type.Optional(
    closedObject({
      accountId: NonEmptyString,
      parent: Type.String({ minLength: 1, maxLength: 512 }),
      pageToken: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      notice: Type.Optional(stringLiteralUnion(["show", "acknowledge"])),
      import: Type.Optional(
        closedObject({
          entries: Type.Array(
            closedObject({
              id: Type.String({ minLength: 1, maxLength: 512 }),
              name: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
            }),
            { minItems: 1, maxItems: 100 },
          ),
          apply: Type.Boolean(),
        }),
      ),
    }),
  ),
  query: Type.Optional(NonEmptyString),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export const ConversationListItemSchema = closedObject({
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  channel: NonEmptyString,
  accountId: NonEmptyString,
  kind: stringLiteralUnion(["direct", "group", "channel"]),
  target: NonEmptyString,
  threadId: Type.Optional(NonEmptyString),
  thread: Type.Optional(
    closedObject({
      source: stringLiteralUnion([
        "configured",
        "binding",
        "session",
        "registry",
        "observed",
        "imported",
      ]),
      observedAt: Type.Optional(Type.Integer({ minimum: 0 })),
      closed: Type.Optional(Type.Boolean()),
      hidden: Type.Optional(Type.Boolean()),
    }),
  ),
  label: Type.Optional(NonEmptyString),
  firstSeenAt: Type.Integer({ minimum: 0 }),
  lastSeenAt: Type.Integer({ minimum: 0 }),
});

export const ConversationListResultSchema = closedObject({
  conversations: Type.Array(ConversationListItemSchema),
  threads: Type.Optional(
    closedObject({
      parent: NonEmptyString,
      partial: Type.Boolean(),
      hasMore: Type.Boolean(),
      nextPageToken: Type.Optional(NonEmptyString),
      notice: Type.Optional(NonEmptyString),
      import: Type.Optional(
        closedObject({
          targets: Type.Array(NonEmptyString, { maxItems: 100 }),
          duplicates: Type.Integer({ minimum: 0, maximum: 100 }),
          alreadyKnown: Type.Integer({ minimum: 0, maximum: 100 }),
          applied: Type.Boolean(),
        }),
      ),
    }),
  ),
});

export const ConversationSendParamsSchema = closedObject({
  agentId: NonEmptyString,
  sourceSessionKey: Type.Optional(NonEmptyString),
  operationId: NonEmptyString,
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  message: NonEmptyString,
});

export const ConversationSendResultSchema = closedObject({
  status: stringLiteralUnion(["sent", "queued", "suppressed", "unknown"]),
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  channel: NonEmptyString,
  messageId: Type.Optional(NonEmptyString),
  queueId: Type.Optional(NonEmptyString),
});

export const ConversationTurnParamsSchema = closedObject({
  agentId: NonEmptyString,
  sourceSessionKey: Type.Optional(NonEmptyString),
  turnId: NonEmptyString,
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  message: NonEmptyString,
  timeoutMs: Type.Integer({ minimum: 1, maximum: 300_000 }),
});

export const ConversationTurnCancelParamsSchema = closedObject({
  agentId: NonEmptyString,
  turnId: NonEmptyString,
});

export const ConversationTurnCancelResultSchema = closedObject({
  cancelled: Type.Boolean(),
});

export const ConversationTurnReplySchema = closedObject({
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  messageId: NonEmptyString,
  replyToId: Type.Optional(NonEmptyString),
  threadId: Type.Optional(NonEmptyString),
  text: Type.String(),
  timestamp: Type.Integer({ minimum: 0 }),
  transcriptArtifactId: Type.Optional(NonEmptyString),
  transcriptMessageId: Type.Optional(NonEmptyString),
});

const ConversationTurnBaseResultSchema = {
  conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
  channel: NonEmptyString,
  messageId: NonEmptyString,
  correlationPersisted: Type.Boolean(),
};

export const ConversationTurnResultSchema = Type.Union([
  closedObject({
    ...ConversationTurnBaseResultSchema,
    status: Type.Literal("replied"),
    reply: ConversationTurnReplySchema,
  }),
  closedObject({
    ...ConversationTurnBaseResultSchema,
    status: Type.Literal("timeout"),
  }),
  closedObject({
    conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN }),
    channel: NonEmptyString,
    messageId: Type.Optional(NonEmptyString),
    correlationPersisted: Type.Boolean(),
    status: ConversationSendResultSchema.properties.status,
    error: NonEmptyString,
  }),
]);

export const PollParamsSchema = closedObject({
  to: NonEmptyString,
  question: NonEmptyString,
  options: Type.Array(NonEmptyString, { minItems: 2, maxItems: 12 }),
  maxSelections: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
  durationSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 604_800 })),
  durationHours: Type.Optional(Type.Integer({ minimum: 1 })),
  silent: Type.Optional(Type.Boolean()),
  isAnonymous: Type.Optional(Type.Boolean()),
  threadId: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
  accountId: Type.Optional(Type.String()),
  idempotencyKey: NonEmptyString,
});

export const AgentParamsSchema = closedObject({
  message: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  provider: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  replyTo: Type.Optional(Type.String()),
  sessionId: Type.Optional(Type.String()),
  sessionKey: Type.Optional(Type.String()),
  createSessionIfMissing: Type.Optional(Type.Boolean()),
  expectedExistingSessionId: Type.Optional(NonEmptyString),
  expectedExistingSessionLifecycleRevision: Type.Optional(
    Type.Union([NonEmptyString, Type.Null()]),
  ),
  thinking: Type.Optional(Type.String()),
  deliver: Type.Optional(Type.Boolean()),
  attachments: Type.Optional(Type.Array(Type.Unknown())),
  channel: Type.Optional(Type.String()),
  replyChannel: Type.Optional(Type.String()),
  accountId: Type.Optional(Type.String()),
  replyAccountId: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.String()),
  groupId: Type.Optional(Type.String()),
  groupChannel: Type.Optional(Type.String()),
  groupSpace: Type.Optional(Type.String()),
  timeout: Type.Optional(Type.Integer({ minimum: 0 })),
  bestEffortDeliver: Type.Optional(Type.Boolean()),
  lane: Type.Optional(Type.String()),
  cwd: Type.Optional(NonEmptyString),
  cleanupBundleMcpOnRunEnd: Type.Optional(Type.Boolean()),
  modelRun: Type.Optional(Type.Boolean()),
  promptMode: Type.Optional(stringLiteralUnion(["full", "minimal", "none"])),
  extraSystemPrompt: Type.Optional(Type.String()),
  bootstrapContextMode: Type.Optional(stringLiteralUnion(["full", "lightweight"])),
  bootstrapContextRunKind: Type.Optional(stringLiteralUnion(["default", "heartbeat", "cron"])),
  acpTurnSource: Type.Optional(Type.Literal("manual_spawn")),
  internalRuntimeHandoffId: Type.Optional(NonEmptyString),
  execApprovalFollowupExpectedSessionId: Type.Optional(NonEmptyString),
  internalEvents: Type.Optional(Type.Array(AgentInternalEventSchema)),
  inputProvenance: Type.Optional(InputProvenanceSchema),
  suppressPromptPersistence: Type.Optional(Type.Boolean()),
  sessionEffects: Type.Optional(stringLiteralUnion(["visible", "internal"])),
  sourceReplyDeliveryMode: Type.Optional(stringLiteralUnion(["automatic", "message_tool_only"])),
  disableMessageTool: Type.Optional(Type.Boolean()),
  swarmCollector: Type.Optional(Type.Boolean()),
  swarmOutputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  voiceWakeTrigger: Type.Optional(Type.String()),
  idempotencyKey: NonEmptyString,
  label: Type.Optional(SessionLabelString),
});

export const AgentIdentityParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(Type.String()),
});

export const AgentIdentityResultSchema = closedObject({
  agentId: NonEmptyString,
  name: Type.Optional(NonEmptyString),
  nameSource: Type.Optional(Type.String({ enum: ["config", "agent", "workspace", "default"] })),
  avatar: Type.Optional(NonEmptyString),
  avatarSource: Type.Optional(NonEmptyString),
  avatarStatus: Type.Optional(Type.String({ enum: ["none", "local", "remote", "data"] })),
  avatarReason: Type.Optional(NonEmptyString),
  emoji: Type.Optional(NonEmptyString),
});

export const AgentWaitParamsSchema = closedObject({
  runId: NonEmptyString,
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const WakeParamsSchema = Type.Object(
  {
    mode: stringLiteralUnion(["now", "next-heartbeat"]),
    text: NonEmptyString,
    sessionKey: Type.Optional(NonEmptyString),
    agentId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: true },
);

export type AgentEvent = Static<typeof AgentEventSchema>;
export type AgentIdentityParams = Static<typeof AgentIdentityParamsSchema>;
export type AgentIdentityResult = Static<typeof AgentIdentityResultSchema>;
export type ConversationListParams = Static<typeof ConversationListParamsSchema>;
export type ConversationListItem = Static<typeof ConversationListItemSchema>;
export type ConversationListResult = Static<typeof ConversationListResultSchema>;
export type ConversationSendParams = Static<typeof ConversationSendParamsSchema>;
export type ConversationSendResult = Static<typeof ConversationSendResultSchema>;
export type ConversationTurnParams = Static<typeof ConversationTurnParamsSchema>;
export type ConversationTurnCancelParams = Static<typeof ConversationTurnCancelParamsSchema>;
export type ConversationTurnCancelResult = Static<typeof ConversationTurnCancelResultSchema>;
export type ConversationTurnReply = Static<typeof ConversationTurnReplySchema>;
export type ConversationTurnResult = Static<typeof ConversationTurnResultSchema>;
export type MessageActionParams = Static<typeof MessageActionParamsSchema>;
export type PollParams = Static<typeof PollParamsSchema>;
export type AgentWaitParams = Static<typeof AgentWaitParamsSchema>;
export type WakeParams = Static<typeof WakeParamsSchema>;
