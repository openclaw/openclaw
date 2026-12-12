import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { Static } from "typebox";
import { Type } from "typebox";
import { CHAT_APP_CONTEXT_LIMITS } from "../chat-app-context.js";
import { CHAT_WORK_CONTEXT_DETAIL_LIMITS, CHAT_WORK_CONTEXT_LIMITS } from "../chat-work-context.js";
import {
  CHAT_HISTORY_MAX_ENTRIES,
  CHAT_INPUT_RECEIPT_MAX_RUN_IDS,
  CHAT_INPUT_RUN_ID_MAX_CHARS,
  CHAT_MESSAGE_MAX_CHARS,
} from "./chat-history-constants.js";
import { closedObject } from "./closed-object.js";
import { HumanMentionsSchema } from "./human-mentions.js";
import { ChatSendSessionKeyString, InputProvenanceSchema, NonEmptyString } from "./primitives.js";
import { SessionGoalSchema } from "./sessions-goal.js";
import { SessionPermissionModeSchema, SessionToolOverridesSchema } from "./sessions-row.js";
// Gateway Protocol schema module defines protocol validation shapes.
import { stringLiteralUnion } from "./string-literal-union.js";

/** Cursor-based request for the gateway log tail endpoint. */
export const LogsTailParamsSchema = closedObject({
  cursor: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
});

/** Gateway log tail payload returned to dashboard clients. */
export const LogsTailResultSchema = closedObject({
  file: NonEmptyString,
  cursor: Type.Integer({ minimum: 0 }),
  size: Type.Integer({ minimum: 0 }),
  lines: Type.Array(Type.String()),
  truncated: Type.Optional(Type.Boolean()),
  reset: Type.Optional(Type.Boolean()),
  skippedBytes: Type.Optional(Type.Integer({ minimum: 0 })),
});

/** Session-scoped history request used by WebChat and native WebSocket clients. */
export const ChatHistoryParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  resumeToolEventsForRun: Type.Optional(
    Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }),
  ),
  cursor: Type.Optional(Type.String()),
  // Receipts are useful only with the exact retained fields, not the transcript cursor alone.
  knownState: Type.Optional(
    closedObject({
      pendingInputs: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      sessionInfo: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      commands: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    }),
  ),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: CHAT_HISTORY_MAX_ENTRIES })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1024 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  pendingBefore: Type.Optional(Type.Integer({ minimum: 1 })),
  inputRunIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }), {
      minItems: 1,
      maxItems: CHAT_INPUT_RECEIPT_MAX_RUN_IDS,
      uniqueItems: true,
    }),
  ),
  messageId: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
  maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 500_000 })),
  toolResultMaxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 500_000 })),
});

/** Resolve a short chat link and fetch its first page under the same discovery policy. */
export const ChatStartupParamsSchema = Type.Union([
  ChatHistoryParamsSchema,
  closedObject({
    shortId: NonEmptyString,
    slugHint: Type.Optional(NonEmptyString),
    agentId: NonEmptyString,
    limit: ChatHistoryParamsSchema.properties.limit,
    maxBytes: ChatHistoryParamsSchema.properties.maxBytes,
    toolResultMaxChars: ChatHistoryParamsSchema.properties.toolResultMaxChars,
  }),
]);

const ChatQueuedSteerResultSchema = closedObject({
  status: Type.Literal("queued"),
  reason: Type.Enum([
    "no_active_run",
    "target_ended",
    "delivery_unavailable",
    "unavailable",
    "incompatible",
    "busy",
  ]),
});

/** Accepted input awaiting a turn, separate from canonical model history. */
export const ChatPendingInputsPageSchema = closedObject({
  items: Type.Array(
    closedObject({
      id: NonEmptyString,
      runId: Type.Optional(Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS })),
      message: Type.Unknown(),
      acceptedAt: Type.Number(),
      state: Type.String({ enum: ["queued", "cancelled", "interrupted"] }),
      queued: Type.Optional(Type.Literal(true)),
      steerOutcome: Type.Optional(ChatQueuedSteerResultSchema),
      endCause: Type.Optional(
        Type.String({
          enum: [
            "user-stop",
            "delete",
            "reset",
            "revoked",
            "restart-unrecoverable",
            "overflow",
            "policy-refused",
            "failed",
          ],
        }),
      ),
      steerNow: Type.Optional(
        closedObject({
          status: Type.Enum(["available", "blocked"]),
          tools: Type.Array(NonEmptyString),
        }),
      ),
    }),
    { maxItems: 20 },
  ),
  total: Type.Integer({ minimum: 0 }),
  hasQueuedInput: Type.Optional(Type.Boolean()),
  queuedCount: Type.Optional(Type.Integer({ minimum: 0 })),
  nextBefore: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ChatPendingInputsPage = Static<typeof ChatPendingInputsPageSchema>;

/** Exact accepted-input custody, independent of display pagination and message identity. */
export const ChatInputReceiptsSchema = Type.Array(
  Type.Union([
    closedObject({
      runId: Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }),
      state: Type.Literal("pending"),
      queued: Type.Optional(Type.Literal(true)),
      cancelled: Type.Optional(Type.Literal(true)),
    }),
    closedObject({
      runId: Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }),
      state: Type.Literal("consumed"),
      consumedByEventId: NonEmptyString,
    }),
  ]),
  { maxItems: CHAT_INPUT_RECEIPT_MAX_RUN_IDS },
);
export type ChatInputReceipts = Static<typeof ChatInputReceiptsSchema>;

/** Consumed-only compatibility projection for existing v4 clients. */
export const ChatInputConsumptionsSchema = Type.Array(
  closedObject({
    runId: Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }),
    consumedByEventId: NonEmptyString,
  }),
  { maxItems: CHAT_INPUT_RECEIPT_MAX_RUN_IDS },
);
export type ChatInputConsumptions = Static<typeof ChatInputConsumptionsSchema>;

/** Legacy persisted activity receipts; retained so existing history still validates. */
export const AgentActivityDelegationSchema = closedObject({
  runId: Type.String({ minLength: 1, maxLength: 256 }),
  childSessionKey: Type.String({ minLength: 1, maxLength: 1024 }),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  groupId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  runtimeMs: Type.Optional(Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  status: stringLiteralUnion(["accepted", "done", "failed", "killed", "timeout"]),
});
export type AgentActivityDelegation = Static<typeof AgentActivityDelegationSchema>;
export const AgentActivityItemSchema = closedObject({
  delegation: Type.Optional(Type.Array(AgentActivityDelegationSchema, { maxItems: 32 })),
  itemId: NonEmptyString,
  phase: stringLiteralUnion(["start", "update", "end"]),
  kind: Type.String(),
  title: Type.String(),
  status: Type.Optional(
    stringLiteralUnion(["running", "completed", "failed", "blocked", "skipped"]),
  ),
  name: Type.Optional(Type.String()),
  meta: Type.Optional(Type.String()),
  commandBearing: Type.Optional(Type.Boolean()),
  toolCallId: Type.Optional(Type.String()),
  // The history page has no matching result; this is not a terminal receipt.
  unpairedCall: Type.Optional(Type.Boolean()),
  startedAt: Type.Optional(Type.Number()),
  endedAt: Type.Optional(Type.Number()),
  error: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  progressText: Type.Optional(Type.String()),
  suppressChannelProgress: Type.Optional(Type.Boolean()),
  hideFromChannelProgress: Type.Optional(Type.Boolean()),
  approvalId: Type.Optional(Type.String()),
  approvalSlug: Type.Optional(Type.String()),
});
export type AgentActivityItem = Static<typeof AgentActivityItemSchema>;
export const ChatHistoryActivitySchema = closedObject({
  messageId: NonEmptyString,
  items: Type.Array(AgentActivityItemSchema),
});
export type ChatHistoryActivity = Static<typeof ChatHistoryActivitySchema>;

/**
 * Bounded forward catch-up response. Clients replay `messages` as `session.message`
 * payloads. There is no continuation loop: more than 200 raw events or the byte
 * budget returns `reset`, and the client fetches a fresh tail page.
 */
export const ChatHistoryDeltaResultSchema = closedObject({
  kind: Type.Literal("delta"),
  messages: Type.Array(Type.Unknown()),
  activity: Type.Optional(Type.Array(ChatHistoryActivitySchema)),
  deltaCursor: Type.String(),
  sessionInfo: Type.Optional(Type.Unknown()),
  sessionInfoSnapshotAt: Type.Optional(Type.Number()),
  stateRevision: Type.Optional(ChatHistoryParamsSchema.properties.knownState),
  agentsList: Type.Optional(Type.Unknown()),
  inFlightRun: Type.Optional(Type.Unknown()),
  metadata: Type.Optional(Type.Unknown()),
  pendingInputs: Type.Optional(ChatPendingInputsPageSchema),
  inputReceipts: Type.Optional(ChatInputReceiptsSchema),
  inputConsumptions: Type.Optional(ChatInputConsumptionsSchema),
});

/** Normal cursor discontinuity; clients recover with a fresh tail request. */
export const ChatHistoryResetResultSchema = closedObject({
  kind: Type.Literal("reset"),
});

/** Closed cursor outcome union. */
export const ChatHistoryCursorResultSchema = Type.Union([
  ChatHistoryDeltaResultSchema,
  ChatHistoryResetResultSchema,
]);

/** Lightweight metadata; session scope preserves the persisted auth-profile selection. */
export const ChatMetadataParamsSchema = Object.assign(
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    includeModels: Type.Optional(
      Type.Boolean({
        description:
          "Include model and account selection metadata (default true). Set false when reading models.list separately.",
      }),
    ),
    ifRevision: Type.Optional(
      Type.String({
        minLength: 1,
        description: "For includeModels:false, omit unchanged commands.",
      }),
    ),
    authProfileId: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 256,
        description:
          "Preview your own saved model account for a new chat without changing defaults. Cannot be combined with sessionKey.",
      }),
    ),
    sessionKey: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Read the authorized session's persisted auth-profile selection instead of neutral agent metadata.",
      }),
    ),
  }),
  { not: { required: ["sessionKey", "authProfileId"] } },
);

/** Transient composer prediction anchored to a completed session run. */
export const ChatPredictParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  runId: NonEmptyString,
});

/** Transient composer text only; null means there is no suggestion. */
export const ChatPredictResultSchema = closedObject({
  text: Type.Union([Type.String({ maxLength: 500 }), Type.Null()]),
});

/** Read, copy, or remove only the authenticated author’s revoked, unconsumed inputs. */
export const ChatPendingInputsOwnParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  inputId: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  before: Type.Optional(Type.Integer({ minimum: 1 })),
  inputIds: Type.Optional(
    Type.Array(NonEmptyString, { minItems: 1, maxItems: 100, uniqueItems: true }),
  ),
});

/** Dismiss displayed pending inputs that ended interrupted or cancelled. */
export const ChatPendingInputsDismissParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: NonEmptyString,
  inputIds: Type.Array(NonEmptyString, { minItems: 1, maxItems: 100, uniqueItems: true }),
});

export const ChatPendingInputsDismissResultSchema = closedObject({
  dismissedIds: Type.Array(NonEmptyString, { maxItems: 100 }),
  runIds: Type.Array(Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }), {
    maxItems: 100,
  }),
  missingIds: Type.Array(NonEmptyString, { maxItems: 100 }),
});

export type ChatPredictParams = Static<typeof ChatPredictParamsSchema>;

export const ChatSteerNowParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: NonEmptyString,
  runId: Type.String({ minLength: 1, maxLength: CHAT_INPUT_RUN_ID_MAX_CHARS }),
  retryQueued: Type.Optional(Type.Literal(true)),
});

export const ChatSteerNowResultSchema = closedObject({
  status: Type.Enum(["interrupted", "idle", "blocked", "settled", "unavailable"]),
  tools: Type.Array(NonEmptyString),
});

export const ChatSteerResultSchema = Type.Union([
  closedObject({ status: Type.Enum(["accepted", "settled"]) }),
  ChatQueuedSteerResultSchema,
]);

export type ChatSteerResult = Static<typeof ChatSteerResultSchema>;
export type ChatSteerNowParams = Static<typeof ChatSteerNowParamsSchema>;
export type ChatSteerNowResult = Static<typeof ChatSteerNowResultSchema>;
export type ChatPendingInputsDismissParams = Static<typeof ChatPendingInputsDismissParamsSchema>;
export type ChatPendingInputsDismissResult = Static<typeof ChatPendingInputsDismissResultSchema>;
export type ChatPredictResult = Static<typeof ChatPredictResultSchema>;

/** Batched purpose-title request for tool calls rendered in the Control UI. */
export const ChatToolTitlesParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  items: Type.Array(
    closedObject({
      id: Type.String({ minLength: 1, maxLength: 64 }),
      name: Type.String({ minLength: 1, maxLength: 200 }),
      input: Type.String({ minLength: 1, maxLength: 4_000 }),
    }),
    { minItems: 1, maxItems: 24 },
  ),
});

/**
 * Titles keyed by the caller-provided item id; missing ids mean no title.
 * `disabled: true` tells clients the gateway has tool titles switched off so
 * they stop requesting for the rest of the session.
 */
export const ChatToolTitlesResultSchema = closedObject({
  titles: Type.Record(Type.String(), Type.String()),
  disabled: Type.Optional(Type.Boolean()),
});
/** Typed result shape for tool-title consumers. */
export type ChatToolTitlesResult = Static<typeof ChatToolTitlesResultSchema>;

/** Fetches one stored chat message without forcing history callers to request huge payloads. */
export const ChatMessageGetParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
  messageId: NonEmptyString,
  maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: CHAT_MESSAGE_MAX_CHARS })),
});

/**
 * Single-message lookup result. History messages also carry this envelope as
 * `__openclaw.replyToMessage`: a display preview capped at 500 chars per field
 * and 8 KiB, or an unavailable reason. It never changes the persisted transcript.
 */
export const ChatMessageGetResultSchema = closedObject({
  ok: Type.Boolean(),
  message: Type.Optional(Type.Unknown()),
  unavailableReason: Type.Optional(stringLiteralUnion(["not_found", "oversized", "not_visible"])),
});
/** Typed result shape for callers that branch on message availability. */
export type ChatMessageGetResult = Static<typeof ChatMessageGetResultSchema>;

export const StoredVideoReferenceSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    agentId: Type.Optional(NonEmptyString),
    sessionId: NonEmptyString,
    entryId: NonEmptyString,
    mediaId: NonEmptyString,
    targetSessionKey: NonEmptyString,
    targetSessionId: NonEmptyString,
    rewindControlId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
export type StoredVideoReference = Static<typeof StoredVideoReferenceSchema>;

/** Permissive attachment envelope shared by chat and session entrypoints. */
export const ChatAttachmentSchema = Type.Object(
  {
    type: Type.Optional(Type.String()),
    mimeType: Type.Optional(Type.String()),
    fileName: Type.Optional(Type.String()),
    origin: Type.Optional(stringLiteralUnion(["paste", "file"])),
    // Only an admitted chat.send can claim a video staged on this connection.
    videoUploadId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    storedVideo: Type.Optional(StoredVideoReferenceSchema),
    // Runtime normalization also accepts ArrayBuffer views from native/browser callers.
    content: Type.Optional(Type.Unknown()),
    sizeBytes: Type.Optional(Type.Number()),
    durationMs: Type.Optional(Type.Number()),
    width: Type.Optional(Type.Number()),
    height: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);

/** Attachment list shared by chat.send and session creation's initial turn. */
export const ChatAttachmentsSchema = Type.Array(ChatAttachmentSchema);

/** Opaque, out-of-band plugin bindings carried separately from model input. */
const RunToolBindingsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: 128 }),
  Type.Unknown(),
  { maxProperties: 16 },
);

const QUEUE_MODES = ["steer", "followup", "collect", "interrupt"] as const;
export type QueueMode = (typeof QUEUE_MODES)[number];

export const ChatSendIntentSchema = closedObject({
  kind: Type.Literal("session-goal-start"),
  version: Type.Literal(1),
  issuedAtMs: Type.Integer({ minimum: 0 }),
  expectedCompletedGoal: Type.Optional(
    Type.Pick(SessionGoalSchema, ["id", "updatedAt"], { maxProperties: 2 }),
  ),
});
export type ChatSendIntent = Static<typeof ChatSendIntentSchema>;

const ChatWorkContextSchema = closedObject({
  page: Type.String({ minLength: 1, maxLength: CHAT_WORK_CONTEXT_LIMITS.page }),
  title: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.title })),
  sessionKey: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.sessionKey })),
  sessionId: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.sessionId })),
  agentId: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.agentId })),
  workspace: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.workspace })),
  file: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.file })),
  selection: Type.Optional(Type.String({ maxLength: CHAT_WORK_CONTEXT_LIMITS.selection })),
  detail: Type.Optional(
    Type.Record(
      // TypeBox's default key pattern skips newlines; every field must validate its value.
      Type.String({ pattern: "^[\\s\\S]*$" }),
      Type.String({ maxLength: CHAT_WORK_CONTEXT_DETAIL_LIMITS.value }),
      {
        maxProperties: CHAT_WORK_CONTEXT_DETAIL_LIMITS.fields,
        propertyNames: Type.String({
          minLength: 1,
          maxLength: CHAT_WORK_CONTEXT_DETAIL_LIMITS.key,
        }),
      },
    ),
  ),
});

/** User-to-agent send request; idempotency key lets clients safely retry transport failures. */
export const ChatSendParamsSchema = closedObject({
  sessionKey: ChatSendSessionKeyString,
  agentId: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
  // An explicit physical destination must still exist when a new send is admitted.
  expectedSessionId: Type.Optional(NonEmptyString),
  message: Type.String(),
  mentions: Type.Optional(HumanMentionsSchema),
  appContext: Type.Optional(
    Type.Array(
      closedObject({
        title: Type.String({ minLength: 1, maxLength: CHAT_APP_CONTEXT_LIMITS.title }),
        uri: Type.Optional(Type.String({ maxLength: CHAT_APP_CONTEXT_LIMITS.uri })),
        icon: Type.Optional(Type.String({ maxLength: CHAT_APP_CONTEXT_LIMITS.icon })),
        description: Type.Optional(Type.String({ maxLength: CHAT_APP_CONTEXT_LIMITS.description })),
      }),
      { minItems: 1, maxItems: CHAT_APP_CONTEXT_LIMITS.items },
    ),
  ),
  workContext: Type.Optional(ChatWorkContextSchema),
  intent: Type.Optional(ChatSendIntentSchema),
  // Resolve the server-configured run preferences for a split Talk turn.
  useTalkSettings: Type.Optional(Type.Literal(true)),
  thinking: Type.Optional(Type.String()),
  fastMode: Type.Optional(
    Type.Union([Type.Boolean(), Type.Literal("auto"), Type.Literal("ultrafast")]),
  ),
  // One-turn override for auto fast-mode cutoff seconds.
  fastAutoOnSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
  // One-turn override for active-run queue admission.
  queueMode: Type.Optional(Type.String({ enum: [...QUEUE_MODES] })),
  deliver: Type.Optional(Type.Boolean()),
  originatingChannel: Type.Optional(Type.String()),
  originatingTo: Type.Optional(Type.String()),
  originatingAccountId: Type.Optional(Type.String()),
  originatingThreadId: Type.Optional(Type.String()),
  // Transcript id of the message this send replies to; the Gateway hydrates
  // channel-agnostic reply context metadata from session history.
  replyToId: Type.Optional(NonEmptyString),
  attachments: Type.Optional(ChatAttachmentsSchema),
  toolBindings: Type.Optional(RunToolBindingsSchema),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
  systemInputProvenance: Type.Optional(InputProvenanceSchema),
  systemProvenanceReceipt: Type.Optional(Type.String()),
  suppressCommandInterpretation: Type.Optional(Type.Boolean()),
  // One-way provenance claim: this text came from an agent-authored widget prompt
  // (inline show_widget frames, board widget frames, or MCP App message channels).
  // The server forces command/directive interpretation off for such sends; setting
  // this flag can only reduce privilege, never elevate it, so any authenticated
  // client may send it. A widget prompt is conversational text, never a command.
  widgetPrompt: Type.Optional(Type.Literal(true)),
  // Transcript-branch CAS for non-steer interactive sends: the client's displayed
  // branch leaf (null = authoritative empty transcript). Steer sends ignore it;
  // the Gateway steers the session's direct run or starts a turn when idle.
  expectedLeafEntryId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  expectedSessionRoutingContract: Type.Optional(NonEmptyString),
  expectedPermissionMode: Type.Optional(Type.Union([SessionPermissionModeSchema, Type.Null()])),
  expectedToolOverrides: Type.Optional(Type.Union([SessionToolOverridesSchema, Type.Null()])),
  idempotencyKey: NonEmptyString,
});

/** Cancels the active or named run for a chat session. */
export const ChatAbortParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  // Optional physical-session fence; an exact runId is required when supplied.
  sessionId: Type.Optional(NonEmptyString),
  runId: Type.Optional(NonEmptyString),
  preserveSideRuns: Type.Optional(Type.Boolean()),
  discardPendingInput: Type.Optional(Type.Boolean()),
  /** Explicit Stop action; presentation only, never cancellation authority. */
  userInitiated: Type.Optional(Type.Boolean()),
});

/** Inserts an operator-visible synthetic message into an existing chat transcript. */
export const ChatInjectParamsSchema = closedObject({
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  message: NonEmptyString,
  label: Type.Optional(Type.String({ maxLength: 100 })),
});

/** Shared event fields preserve stream ordering and route events to the right session. */
const ChatEventBaseSchema = {
  runId: NonEmptyString,
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  spawnedBy: Type.Optional(NonEmptyString),
  seq: Type.Integer({ minimum: 0 }),
};

/** Stable error categories exposed over the chat stream. */
const ChatEventErrorKindSchema = stringLiteralUnion([
  "refusal",
  "timeout",
  "rate_limit",
  "context_length",
  "state_contention",
  "unknown",
]);

/** Transient preparation and model-call stages; model waits can recur during a run. */
export const ChatRunStartupPhaseSchema = stringLiteralUnion([
  "waiting_for_state",
  "preparing_workspace",
  "naming_worktree",
  "preparing_worktree_base",
  "creating_worktree",
  "running_setup",
  "provisioning_environment",
  "preparing_context",
  "memory_flushing",
  "starting_model",
  "waiting_for_model",
]);

/** Transient working status; only the run owner publishes terminal failures. */
export const ChatStatusEventSchema = closedObject({
  ...ChatEventBaseSchema,
  state: Type.Literal("status"),
  phase: ChatRunStartupPhaseSchema,
  waitReason: Type.Optional(stringLiteralUnion(["response", "slot"])),
  retry: Type.Optional(
    closedObject({
      attempt: Type.Integer({ minimum: 1, maximum: 10 }),
      maxAttempts: Type.Integer({ minimum: 1, maximum: 10 }),
      reason: stringLiteralUnion([
        "rate_limit",
        "overloaded",
        "server_error",
        "timeout",
        "output_limit",
      ]),
      retryAt: Type.Optional(Type.Number({ minimum: 0 })),
    }),
  ),
});

/** Incremental assistant output event; `replace` marks full-content refresh deltas. */
export const ChatDeltaEventSchema = closedObject({
  ...ChatEventBaseSchema,
  state: Type.Literal("delta"),
  message: Type.Optional(Type.Unknown()),
  deltaText: Type.String(),
  replace: Type.Optional(Type.Boolean()),
  usage: Type.Optional(Type.Unknown()),
});

/** Successful terminal event for a completed chat run. */
export const ChatFinalEventSchema = closedObject({
  ...ChatEventBaseSchema,
  state: Type.Literal("final"),
  message: Type.Optional(Type.Unknown()),
  usage: Type.Optional(Type.Unknown()),
  stopReason: Type.Optional(Type.String()),
  yielded: Type.Optional(Type.Literal(true)),
});

/** Terminal event for user-initiated or coordinator-initiated cancellation. */
export const ChatAbortedEventSchema = closedObject({
  ...ChatEventBaseSchema,
  state: Type.Literal("aborted"),
  // Captured before abort clears the local provider wait; not backend-release evidence.
  localModelMayStillBeFinishing: Type.Optional(Type.Literal(true)),
  message: Type.Optional(Type.Unknown()),
  errorMessage: Type.Optional(Type.String()),
  stopReason: Type.Optional(Type.String()),
});

const CHAT_ERROR_DETAIL_MAX_CHARS = 300;
const ChatErrorDetailTextSchema = Type.Optional(
  Type.String({ maxLength: CHAT_ERROR_DETAIL_MAX_CHARS }),
);
const ChatErrorDetailSchema = closedObject({
  provider: ChatErrorDetailTextSchema,
  model: ChatErrorDetailTextSchema,
  failoverReason: ChatErrorDetailTextSchema,
  providerRuntimeFailureKind: ChatErrorDetailTextSchema,
  providerErrorCode: ChatErrorDetailTextSchema,
  providerErrorType: ChatErrorDetailTextSchema,
  httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
  providerErrorMessagePreview: ChatErrorDetailTextSchema,
});

type ChatErrorDetail = Static<typeof ChatErrorDetailSchema>;

/** Bounds already-redacted provider facts before lifecycle and chat publication. */
export function projectChatErrorDetail(observation: unknown): ChatErrorDetail | undefined {
  const source = asOptionalRecord(observation);
  if (!source) {
    return undefined;
  }
  const readText = (value: unknown) =>
    typeof value === "string" && value.trim()
      ? truncateUtf16Safe(value.trim(), CHAT_ERROR_DETAIL_MAX_CHARS)
      : undefined;
  const httpStatus = typeof source.httpStatus === "number" ? source.httpStatus : undefined;
  // Only the observation owner's redacted facts cross this boundary; raw previews,
  // bodies, and correlation hashes remain outside the closed chat contract.
  const detail: ChatErrorDetail = {
    provider: readText(source.provider),
    model: readText(source.model),
    failoverReason: readText(source.failoverReason),
    providerRuntimeFailureKind: readText(source.providerRuntimeFailureKind),
    providerErrorCode: readText(source.providerErrorCode),
    providerErrorType: readText(source.providerErrorType),
    httpStatus:
      httpStatus !== undefined &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
        ? httpStatus
        : undefined,
    providerErrorMessagePreview: readText(source.providerErrorMessagePreview),
  };
  return Object.values(detail).some((value) => value !== undefined) ? detail : undefined;
}

/** Terminal event for failed chat runs with optional sanitized provider diagnostics. */
export const ChatErrorEventSchema = closedObject({
  ...ChatEventBaseSchema,
  state: Type.Literal("error"),
  message: Type.Optional(Type.Unknown()),
  errorMessage: Type.Optional(Type.String()),
  errorKind: Type.Optional(ChatEventErrorKindSchema),
  suppressErrorNotice: Type.Optional(Type.Boolean()),
  errorDetail: Type.Optional(ChatErrorDetailSchema),
  usage: Type.Optional(Type.Unknown()),
  stopReason: Type.Optional(Type.String()),
});

/** Public chat stream event union consumed by gateway protocol validators. */
export const ChatEventSchema = Type.Union([
  ChatStatusEventSchema,
  ChatDeltaEventSchema,
  ChatFinalEventSchema,
  ChatAbortedEventSchema,
  ChatErrorEventSchema,
]);

// Wire types derive directly from local schema consts so public d.ts graphs never
// pull in the ProtocolSchemas registry.
export type ChatHistoryParams = Static<typeof ChatHistoryParamsSchema>;
export type ChatStartupParams = Static<typeof ChatStartupParamsSchema>;
export type ChatHistoryDeltaResult = Static<typeof ChatHistoryDeltaResultSchema>;
export type ChatHistoryResetResult = Static<typeof ChatHistoryResetResultSchema>;
export type ChatHistoryCursorResult = Static<typeof ChatHistoryCursorResultSchema>;
export type ChatMetadataParams = Static<typeof ChatMetadataParamsSchema>;
export type ChatToolTitlesParams = Static<typeof ChatToolTitlesParamsSchema>;
export type LogsTailParams = Static<typeof LogsTailParamsSchema>;
export type LogsTailResult = Static<typeof LogsTailResultSchema>;
export type ChatAbortParams = Static<typeof ChatAbortParamsSchema>;
export type ChatInjectParams = Static<typeof ChatInjectParamsSchema>;
export type ChatRunStartupPhase = Static<typeof ChatRunStartupPhaseSchema>;
export type ChatStatusEvent = Static<typeof ChatStatusEventSchema>;
export type ChatEvent = Static<typeof ChatEventSchema>;
