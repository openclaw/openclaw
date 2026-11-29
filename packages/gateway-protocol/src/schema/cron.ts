import { Type, type Static, type TSchema } from "typebox";
import { closedObject } from "./closed-object.js";
import {
  AutomationLastMeaningfulResultSchema,
  AutomationResultSchema,
} from "./cron-automation-result.js";
import {
  CronDateTimestampMsSchema,
  MAX_DATE_TIMESTAMP_MS,
  cronAgentTurnPayloadSchema,
  cronCommandPayloadSchema,
  cronScriptPayloadSchema,
} from "./cron-shared.js";
import { FailoverReasonSchema } from "./failover-reason.js";
import { ChatHistoryActivitySchema } from "./logs-chat.js";
import { NonEmptyString } from "./primitives.js";
import { CyberAccessProgramSchema } from "./sessions-row.js";
// Gateway Protocol schema module defines protocol validation shapes.
import { stringLiteralUnion } from "./string-literal-union.js";

/**
 * Cron scheduler protocol schemas.
 *
 * These contracts describe scheduled agent turns, system events, delivery
 * routing, run history, and mutable job state shared by gateway RPC clients.
 */

/** Session target accepted by cron jobs. */
const CronSessionTargetSchema = Type.Union([
  Type.Literal("main"),
  Type.Literal("isolated"),
  Type.Literal("current"),
  Type.String({ pattern: "^session:.+" }),
]);
/** Legacy wake input; scheduled runs execute their ordinary payload. */
const CronWakeModeSchema = stringLiteralUnion(["next-heartbeat", "now"]);
/** Run status factory reused for the active field and deprecated alias metadata. */
function cronRunStatusSchema(options: Record<string, unknown> = {}) {
  return Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("skipped")], options);
}

const CronRunStatusSchema = cronRunStatusSchema();
const CronCompletionStatusSchema = stringLiteralUnion(["succeeded", "failed", "unknown"]);
const CronConfigRevisionSchema = Type.String({ minLength: 1, maxLength: 128 });
const DeprecatedCronRunStatusSchema = cronRunStatusSchema({
  deprecated: true,
  description: "Deprecated alias for lastRunStatus.",
});
const CronSortDirSchema = stringLiteralUnion(["asc", "desc"]);
const CronJobsEnabledFilterSchema = stringLiteralUnion(["all", "enabled", "disabled"]);
const CronJobsScheduleKindFilterSchema = stringLiteralUnion([
  "all",
  "at",
  "every",
  "cron",
  "on-exit",
  "stream",
  "event",
]);
const CronJobsLastRunStatusFilterSchema = Type.Union([
  Type.Literal("all"),
  ...CronRunStatusSchema.anyOf,
  Type.Literal("unknown"),
]);
const CronJobsTriggerFilterSchema = stringLiteralUnion(["all", "conditional", "unconditional"]);
const CronJobsSortBySchema = stringLiteralUnion(["nextRunAtMs", "updatedAtMs", "name"]);
const CronRunsStatusFilterSchema = Type.Union([Type.Literal("all"), ...CronRunStatusSchema.anyOf]);
const CronDeliveryStatusSchema = stringLiteralUnion([
  "delivered",
  "not-delivered",
  "unknown",
  "not-requested",
]);
const NonBlankString = Type.String({ minLength: 1, pattern: "\\S" });
const CronDeclarationKeySchema = Type.String({ minLength: 1, maxLength: 200, pattern: "\\S" });
const CronDisplayNameSchema = Type.String({ minLength: 1, maxLength: 200, pattern: "\\S" });
const CronOwnerSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  accountId: Type.Optional(NonEmptyString),
});
const CronScheduledToolPolicySchema = Type.Union([
  closedObject({ version: Type.Literal(1), mode: Type.Literal("trusted") }),
  closedObject({
    version: Type.Literal(1),
    mode: Type.Literal("account"),
    ownerSessionKey: NonEmptyString,
    ownerAccountId: NonEmptyString,
  }),
]);
const CronAnnounceChannelSchema = Type.Union([Type.Literal("last"), NonBlankString]);
const CronRunDiagnosticSeveritySchema = stringLiteralUnion(["info", "warn", "error"]);
const CronRunDiagnosticSourceSchema = stringLiteralUnion([
  "cron-preflight",
  "cron-setup",
  "model-preflight",
  "agent-run",
  "tool",
  "exec",
  "delivery",
]);
const CronRunDiagnosticSchema = closedObject({
  ts: Type.Integer({ minimum: 0 }),
  source: CronRunDiagnosticSourceSchema,
  severity: CronRunDiagnosticSeveritySchema,
  message: Type.String(),
  toolName: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  truncated: Type.Optional(Type.Boolean()),
});
const CronRunDiagnosticsSchema = closedObject({
  summary: Type.Optional(Type.String()),
  entries: Type.Array(CronRunDiagnosticSchema),
});
const CronCommonOptionalFields = {
  agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  sessionKey: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  deleteAfterRun: Type.Optional(Type.Boolean()),
};

function cronIdOrJobIdParams<const Fields extends Record<string, TSchema>>(extraFields: Fields) {
  return Type.Union([
    closedObject({
      id: NonEmptyString,
      ...extraFields,
    }),
    closedObject({
      jobId: NonEmptyString,
      ...extraFields,
    }),
  ]);
}

const CronRunLogJobIdSchema = Type.String({
  minLength: 1,
  // Prevent path traversal via separators in cron.runs id/jobId.
  pattern: "^[^/\\\\]+$",
});

/** Schedule expression for one-time, interval, or cron-expression jobs. */
const CronScheduleSchema = Type.Union([
  closedObject({
    kind: Type.Literal("event"),
    source: Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9._-]*$" }),
    options: Type.Record(Type.String(), Type.Unknown()),
  }),
  closedObject({
    kind: Type.Literal("at"),
    at: NonEmptyString,
  }),
  closedObject({
    kind: Type.Literal("every"),
    everyMs: Type.Integer({ minimum: 1, maximum: MAX_DATE_TIMESTAMP_MS }),
    anchorMs: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_DATE_TIMESTAMP_MS })),
  }),
  closedObject({
    kind: Type.Literal("cron"),
    expr: NonEmptyString,
    tz: Type.Optional(Type.String()),
    staggerMs: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_DATE_TIMESTAMP_MS })),
  }),
  closedObject({
    // Event-driven trigger: fires once when the gateway-owned watcher running
    // `command` exits. Survives per-turn CLI teardown (runs under the gateway
    // ProcessSupervisor, not the turn process tree).
    kind: Type.Literal("on-exit"),
    command: NonEmptyString,
    cwd: Type.Optional(NonEmptyString),
  }),
  closedObject({
    kind: Type.Literal("stream"),
    command: Type.Array(NonEmptyString, { minItems: 1 }),
    cwd: Type.Optional(NonEmptyString),
    mode: Type.Optional(stringLiteralUnion(["line", "match"])),
    match: Type.Optional(Type.String()),
    batchMs: Type.Optional(
      Type.Integer({ description: "Quiet-window milliseconds; clamped to 50-5000" }),
    ),
    maxBatchBytes: Type.Optional(
      Type.Integer({ description: "UTF-8 batch byte cap; clamped to 1024-65536" }),
    ),
  }),
]);

/** Headless condition script evaluated before a recurring cron payload runs. */
const CronTriggerSchema = closedObject({
  script: Type.String({ minLength: 1, maxLength: 65_536 }),
  once: Type.Optional(Type.Boolean()),
});

/** Optional dynamic-cadence bounds stored with a cron job. */
export const CronPacingSchema = Type.Object(
  {
    min: Type.Optional(NonBlankString),
    max: Type.Optional(NonBlankString),
  },
  {
    additionalProperties: false,
    description: "Dynamic-cadence bounds; at least one of min or max is required",
  },
);

const CronActiveHoursSchema = closedObject({
  start: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
  end: Type.String({ pattern: "^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$" }),
  timezone: Type.Optional(NonEmptyString),
});

const CronSystemEventPayloadSchema = closedObject({
  kind: Type.Literal("systemEvent"),
  text: NonEmptyString,
  toolsAllow: Type.Optional(Type.Array(Type.String())),
  toolsAllowIsDefault: Type.Optional(Type.Boolean()),
});
const CronAgentTurnPayloadSchema = cronAgentTurnPayloadSchema({
  message: NonEmptyString,
  model: Type.String(),
  fallbacks: Type.Array(Type.String()),
  toolsAllow: Type.Array(Type.String()),
  thinking: Type.String(),
  timeoutSeconds: Type.Number({ minimum: 0 }),
});
const CronCommandPayloadSchema = cronCommandPayloadSchema({
  argv: Type.Array(NonEmptyString, { minItems: 1 }),
  timeoutSeconds: Type.Number({ minimum: 0 }),
  toolsAllow: Type.Array(Type.String()),
});
const CronScriptPayloadSchema = cronScriptPayloadSchema({
  script: Type.String({ minLength: 1, maxLength: 65_536 }),
  timeoutSeconds: Type.Number({ minimum: 1 }),
  toolsAllow: Type.Array(Type.String()),
});

/** Full cron payload for new jobs. */
const CronPayloadSchema = Type.Union([
  CronSystemEventPayloadSchema,
  CronAgentTurnPayloadSchema,
  CronCommandPayloadSchema,
  CronScriptPayloadSchema,
]);

/** Partial cron payload for job updates. */
const CronPayloadPatchSchema = Type.Union([
  closedObject({
    kind: Type.Literal("systemEvent"),
    text: Type.Optional(NonEmptyString),
    toolsAllow: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
    toolsAllowIsDefault: Type.Optional(Type.Boolean()),
  }),
  cronAgentTurnPayloadSchema({
    message: Type.Optional(NonEmptyString),
    model: Type.Union([Type.String(), Type.Null()]),
    fallbacks: Type.Union([Type.Array(Type.String()), Type.Null()]),
    toolsAllow: Type.Union([Type.Array(Type.String()), Type.Null()]),
    thinking: Type.Union([Type.String(), Type.Null()]),
    timeoutSeconds: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  }),
  cronCommandPayloadSchema({
    argv: Type.Optional(Type.Array(NonEmptyString, { minItems: 1 })),
    timeoutSeconds: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    toolsAllow: Type.Union([Type.Array(Type.String()), Type.Null()]),
  }),
  cronScriptPayloadSchema({
    script: Type.Optional(Type.String({ minLength: 1, maxLength: 65_536 })),
    timeoutSeconds: Type.Union([Type.Number({ minimum: 1 }), Type.Null()]),
    toolsAllow: Type.Union([Type.Array(Type.String()), Type.Null()]),
  }),
]);

/** Failure alert policy for repeated cron run failures. */
const CronFailureAlertSchema = closedObject({
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  after: Type.Optional(Type.Integer({ minimum: 1 })),
  channel: Type.Optional(CronAnnounceChannelSchema),
  to: Type.Optional(NonBlankString),
  cooldownMs: Type.Optional(Type.Integer({ minimum: 0 })),
  includeSkipped: Type.Optional(Type.Boolean()),
  mode: Type.Optional(stringLiteralUnion(["announce", "webhook"])),
  accountId: Type.Optional(NonEmptyString),
});

const CronFailureAlertPatchSchema = closedObject({
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
  after: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
  channel: Type.Optional(Type.Union([CronAnnounceChannelSchema, Type.Null()])),
  to: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
  cooldownMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  includeSkipped: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook"), Type.Null()])),
  accountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
});

/** Delivery destination used when failure alerts need a separate target. */
const CronFailureDestinationFields = ["channel", "to", "threadId", "accountId", "mode"] as const;
const CronFailureDestinationSchema = closedObject(
  Type.Pick(CronFailureAlertSchema, CronFailureDestinationFields).properties,
);
const CronFailureDestinationPatchSchema = closedObject(
  Type.Pick(CronFailureAlertPatchSchema, CronFailureDestinationFields).properties,
);

const CronCompletionDestinationSchema = closedObject({
  mode: Type.Literal("webhook"),
  to: NonBlankString,
});

const CronDeliverySharedProperties = {
  channel: Type.Optional(CronAnnounceChannelSchema),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  accountId: Type.Optional(NonEmptyString),
  bestEffort: Type.Optional(Type.Boolean()),
  failureDestination: Type.Optional(CronFailureDestinationSchema),
};

const CronChatDeliveryProperties = {
  target: Type.Optional(Type.Literal("owner")),
  directPolicy: Type.Optional(Type.Union([Type.Literal("allow"), Type.Literal("block")])),
};

const CronDeliveryPatchSharedProperties = {
  target: Type.Optional(Type.Union([Type.Literal("owner"), Type.Null()])),
  directPolicy: Type.Optional(
    Type.Union([Type.Literal("allow"), Type.Literal("block"), Type.Null()]),
  ),
  channel: Type.Optional(Type.Union([CronAnnounceChannelSchema, Type.Null()])),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
  accountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  bestEffort: Type.Optional(Type.Boolean()),
  failureDestination: Type.Optional(Type.Union([CronFailureDestinationPatchSchema, Type.Null()])),
};

const CronDeliveryNoopSchema = closedObject({
  mode: Type.Literal("none"),
  ...CronDeliverySharedProperties,
  ...CronChatDeliveryProperties,
  to: Type.Optional(NonBlankString),
});

const CronDeliveryAnnounceSchema = closedObject({
  mode: Type.Literal("announce"),
  ...CronDeliverySharedProperties,
  ...CronChatDeliveryProperties,
  completionDestination: Type.Optional(CronCompletionDestinationSchema),
  to: Type.Optional(NonBlankString),
});

const CronDeliveryWebhookSchema = closedObject({
  mode: Type.Literal("webhook"),
  ...CronDeliverySharedProperties,
  to: NonBlankString,
});

/** Delivery policy for cron run output. */
export const CronDeliverySchema = Type.Union([
  CronDeliveryNoopSchema,
  CronDeliveryAnnounceSchema,
  CronDeliveryWebhookSchema,
]);

/** Patch shape for cron delivery policy updates. */
const CronDeliveryPatchSchema = closedObject({
  mode: Type.Optional(stringLiteralUnion(["none", "announce", "webhook"])),
  ...CronDeliveryPatchSharedProperties,
  completionDestination: Type.Optional(Type.Union([CronCompletionDestinationSchema, Type.Null()])),
  to: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
});

const CronFailureNotificationDeliverySchema = closedObject({
  delivered: Type.Optional(Type.Boolean()),
  status: CronDeliveryStatusSchema,
  error: Type.Optional(Type.String()),
});

const CronDeliveryTraceTargetProperties = {
  channel: Type.Optional(Type.String()),
  to: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  accountId: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  source: Type.Optional(stringLiteralUnion(["explicit", "last", "owner"])),
};

const CronDeliveryTraceSchema = closedObject({
  intended: Type.Optional(closedObject(CronDeliveryTraceTargetProperties)),
  resolved: Type.Optional(
    closedObject({
      ...CronDeliveryTraceTargetProperties,
      ok: Type.Boolean(),
      error: Type.Optional(Type.String()),
    }),
  ),
  messageToolSentTo: Type.Optional(
    Type.Array(
      closedObject({
        channel: Type.String(),
        to: Type.Optional(Type.String()),
        accountId: Type.Optional(Type.String()),
        threadId: Type.Optional(Type.String()),
      }),
    ),
  ),
  receipts: Type.Optional(
    Type.Array(
      closedObject({
        channel: Type.String(),
        to: Type.String(),
        accountId: Type.Optional(Type.String()),
        threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
        messageId: Type.String(),
      }),
    ),
  ),
  fallbackUsed: Type.Optional(Type.Boolean()),
  delivered: Type.Optional(Type.Boolean()),
});

const CronAutoDisabledSchema = closedObject({
  reason: stringLiteralUnion(["consecutive-failures", "schedule-errors", "account-unavailable"]),
  atMs: CronDateTimestampMsSchema,
  consecutiveErrors: Type.Integer({ minimum: 1 }),
});

const CronJobRuntimeFeedbackProperties = {
  lastFailureNotificationDelivered: Type.Optional(Type.Boolean()),
  lastFailureNotificationDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  lastFailureNotificationDeliveryError: Type.Optional(Type.String()),
  lastFailureAlertAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastTriggerEvalAtMs: Type.Optional(CronDateTimestampMsSchema),
  triggerEvalCount: Type.Optional(Type.Integer({ minimum: 0 })),
  lastTriggerFireAtMs: Type.Optional(CronDateTimestampMsSchema),
  triggerState: Type.Optional(Type.Unknown()),
  streamStatus: Type.Optional(
    stringLiteralUnion(["starting", "running", "restarting", "stopped", "disabled", "error"]),
  ),
  streamError: Type.Optional(Type.String()),
  streamConsecutiveFailures: Type.Optional(Type.Integer({ minimum: 0 })),
  streamRestartExhausted: Type.Optional(Type.Boolean()),
};

/** Scheduler-maintained state for the latest run/delivery outcome. */
export const CronJobStateSchema = closedObject({
  nextRunAtMs: Type.Optional(CronDateTimestampMsSchema),
  admissionDeferred: Type.Optional(
    closedObject({
      reason: Type.String(),
      sinceMs: CronDateTimestampMsSchema,
      attempts: Type.Integer({ minimum: 1 }),
      retryAtMs: CronDateTimestampMsSchema,
    }),
  ),
  scheduleActivatedAtMs: Type.Optional(CronDateTimestampMsSchema),
  /** The scheduler consumed the retained timed occurrence or watched command exit. */
  oneShotEnded: Type.Optional(Type.Literal(true)),
  runningAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastRunAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastMeaningfulResult: Type.Optional(AutomationLastMeaningfulResultSchema),
  lastRunStatus: Type.Optional(CronRunStatusSchema),
  lastStatus: Type.Optional(DeprecatedCronRunStatusSchema),
  lastError: Type.Optional(Type.String()),
  lastDiagnostics: Type.Optional(CronRunDiagnosticsSchema),
  lastDiagnosticSummary: Type.Optional(Type.String()),
  lastErrorReason: Type.Optional(FailoverReasonSchema),
  lastDurationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  consecutiveErrors: Type.Optional(Type.Integer({ minimum: 0 })),
  // Report-only schedule-computation error counter behind auto-disable;
  // callers cannot patch this field.
  scheduleErrorCount: Type.Optional(Type.Integer({ minimum: 0 })),
  // Report-only scheduler ownership fact; callers cannot patch this field.
  autoDisabled: Type.Optional(CronAutoDisabledSchema),
  consecutiveSkipped: Type.Optional(Type.Integer({ minimum: 0 })),
  lastDelivered: Type.Optional(Type.Boolean()),
  lastDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  lastDeliveryError: Type.Optional(Type.String()),
  deliverySuppressionReason: Type.Optional(Type.String()),
  ...CronJobRuntimeFeedbackProperties,
  // Internal logical-source identity used for cron.run admission fencing. It is
  // reported for diagnostics but intentionally absent from the writable patch
  // schema so external callers cannot spoof source ownership.
  streamSourceIdentity: Type.Optional(Type.String()),
  /** Store-owned event-source generation; excluded from job patches. */
  sourceIdentity: Type.Optional(Type.String()),
  streamDroppedBatches: Type.Optional(Type.Integer({ minimum: 0 })),
  streamCoalescedBatches: Type.Optional(Type.Integer({ minimum: 0 })),
  streamLastStartedAtMs: Type.Optional(CronDateTimestampMsSchema),
  streamLastExitAtMs: Type.Optional(CronDateTimestampMsSchema),
});

const CronJobStatePatchSchema = closedObject(
  Type.Omit(CronJobStateSchema, [
    "admissionDeferred",
    "scheduleActivatedAtMs",
    "oneShotEnded",
    "lastMeaningfulResult",
    "lastDiagnostics",
    "lastDiagnosticSummary",
    "scheduleErrorCount",
    "autoDisabled",
    "deliverySuppressionReason",
    "streamSourceIdentity",
    "sourceIdentity",
  ]).properties,
);

/** Persisted cron job definition returned by scheduler list/get APIs. */
export const CronJobSchema = closedObject({
  id: NonEmptyString,
  declarationKey: Type.Optional(CronDeclarationKeySchema),
  displayName: Type.Optional(CronDisplayNameSchema),
  ownerProfileId: Type.Optional(NonEmptyString),
  owner: Type.Optional(CronOwnerSchema),
  scheduledToolPolicy: Type.Optional(CronScheduledToolPolicySchema),
  streamExecutionHost: Type.Optional(
    Type.Union([Type.Literal("gateway"), Type.Literal("sandbox")]),
  ),
  /** Report-only details for payloads with a private storage envelope. */
  payloadSource: Type.Optional(
    Type.Union([
      closedObject({
        kind: Type.Literal("pluginCommand"),
        pluginId: NonEmptyString,
        command: NonEmptyString,
      }),
      closedObject({
        kind: Type.Literal("scriptCopy"),
        runAsProfileId: Type.Optional(NonEmptyString),
      }),
    ]),
  ),
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  name: NonEmptyString,
  description: Type.Optional(Type.String()),
  enabled: Type.Boolean(),
  deleteAfterRun: Type.Optional(Type.Boolean()),
  createdAtMs: CronDateTimestampMsSchema,
  updatedAtMs: CronDateTimestampMsSchema,
  /** Opaque Gateway-computed token for the job definition, excluding scheduler state. */
  configRevision: Type.Optional(CronConfigRevisionSchema),
  /** Gateway-computed: the account-scoped tool cap cannot resolve its creator channel. */
  reauthorizationRequired: Type.Optional(Type.Boolean()),
  schedule: CronScheduleSchema,
  pacing: Type.Optional(CronPacingSchema),
  activeHours: Type.Optional(CronActiveHoursSchema),
  idleOnly: Type.Optional(Type.Boolean()),
  cyberAccessProgram: Type.Optional(CyberAccessProgramSchema),
  trigger: Type.Optional(CronTriggerSchema),
  sessionTarget: CronSessionTargetSchema,
  wakeMode: CronWakeModeSchema,
  payload: CronPayloadSchema,
  delivery: Type.Optional(CronDeliverySchema),
  failureAlert: Type.Optional(Type.Union([Type.Literal(false), CronFailureAlertSchema])),
  state: CronJobStateSchema,
  nextRunAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastRunAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastRunStatus: Type.Optional(CronRunStatusSchema),
  lastRunError: Type.Optional(Type.String()),
  lastDelivered: Type.Optional(Type.Boolean()),
  lastDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  lastDeliveryError: Type.Optional(Type.String()),
  deliverySuppressionReason: Type.Optional(Type.String()),
  lastFailureNotificationDelivered: Type.Optional(Type.Boolean()),
  lastFailureNotificationDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  lastFailureNotificationDeliveryError: Type.Optional(Type.String()),
});

/** Query params for listing cron jobs with filters and pagination. */
export const CronListParamsSchema = closedObject({
  sessionKey: Type.Optional(NonEmptyString),
  sessionAgentId: Type.Optional(NonEmptyString),
  includeDisabled: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  query: Type.Optional(Type.String()),
  enabled: Type.Optional(CronJobsEnabledFilterSchema),
  scheduleKind: Type.Optional(CronJobsScheduleKindFilterSchema),
  lastRunStatus: Type.Optional(CronJobsLastRunStatusFilterSchema),
  trigger: Type.Optional(CronJobsTriggerFilterSchema),
  sortBy: Type.Optional(CronJobsSortBySchema),
  sortDir: Type.Optional(CronSortDirSchema),
  agentId: Type.Optional(NonEmptyString),
  compact: Type.Optional(Type.Boolean()),
  includeDeliveryPreviews: Type.Optional(Type.Boolean()),
});

/** Empty request payload for scheduler status. */
export const CronStatusParamsSchema = closedObject({});

/** Looks up a job by stable id or legacy jobId alias. */
export const CronGetParamsSchema = cronIdOrJobIdParams({});

/** Acknowledge only the observed failure, including a paused job during local migration. */
export const CronAcknowledgeFailureParamsSchema = Type.Union([
  closedObject({ id: NonEmptyString, failedAtMs: Type.Integer({ minimum: 0 }) }),
  closedObject({ id: NonEmptyString, adopt: Type.Literal(true) }),
]);

export const CronScratchSchema = closedObject({
  content: Type.String({ maxLength: 262144 }),
  revision: Type.Integer({ minimum: 1 }),
  updatedAtMs: Type.Integer({ minimum: 0 }),
});

/** Reads private per-job scratch without adding it to the public job schema. */
export const CronScratchGetParamsSchema = cronIdOrJobIdParams({});
export const CronScratchGetResultSchema = closedObject({
  scratch: Type.Union([CronScratchSchema, Type.Null()]),
  // Monotonic across unset/recreate; pass as expectedRevision for safe writes.
  currentRevision: Type.Integer({ minimum: 0 }),
  maxBytes: Type.Integer({ minimum: 1 }),
});

/** Compare-and-swaps or clears private per-job scratch. */
export const CronScratchSetParamsSchema = cronIdOrJobIdParams({
  content: Type.Union([Type.String({ maxLength: 262144 }), Type.Null()]),
  expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const CronScratchSetResultSchema = Type.Union([
  closedObject({
    ok: Type.Literal(true),
    ...CronScratchGetResultSchema.properties,
  }),
  closedObject({
    ok: Type.Literal(false),
    reason: Type.Literal("revision-conflict"),
    currentRevision: Type.Integer({ minimum: 0 }),
  }),
]);

/** Creates a scheduled job with schedule, target, payload, and delivery policy. */
export const CronAddParamsSchema = closedObject({
  name: NonEmptyString,
  /** Save a disabled script copy bound to the authenticated cloner's source. */
  activationPending: Type.Optional(Type.Literal(true)),
  declarationKey: Type.Optional(CronDeclarationKeySchema),
  displayName: Type.Optional(CronDisplayNameSchema),
  owner: Type.Optional(CronOwnerSchema),
  ...CronCommonOptionalFields,
  schedule: CronScheduleSchema,
  pacing: Type.Optional(CronPacingSchema),
  activeHours: Type.Optional(CronActiveHoursSchema),
  idleOnly: Type.Optional(Type.Boolean()),
  cyberAccessProgram: Type.Optional(CyberAccessProgramSchema),
  trigger: Type.Optional(CronTriggerSchema),
  sessionTarget: CronSessionTargetSchema,
  wakeMode: CronWakeModeSchema,
  payload: CronPayloadSchema,
  delivery: Type.Optional(CronDeliverySchema),
  failureAlert: Type.Optional(Type.Union([Type.Literal(false), CronFailureAlertSchema])),
});

/** Dry-run delivery route shown at create and list time without sending. */
export const CronDeliveryPreviewSchema = closedObject({
  label: Type.String(),
  detail: Type.String(),
});

/** Successful declaration-key convergence result. */
export const CronDeclarativeAddResultSchema = closedObject({
  created: Type.Boolean(),
  updated: Type.Optional(Type.Boolean()),
  job: CronJobSchema,
  deliveryPreview: Type.Optional(CronDeliveryPreviewSchema),
  warning: Type.Optional(NonEmptyString),
});

/** Imperative create result: the public job plus an optional create-time preview. */
export const CronAddJobResultSchema = closedObject({
  ...CronJobSchema.properties,
  deliveryPreview: Type.Optional(CronDeliveryPreviewSchema),
  warning: Type.Optional(NonEmptyString),
});

/** Successful result from imperative create or declaration-key convergence. */
export const CronAddResultSchema = Type.Union([
  CronAddJobResultSchema,
  CronDeclarativeAddResultSchema,
]);

/** Mutable cron job fields accepted by update APIs. */
const CronJobPatchSchema = closedObject({
  ownerProfileId: Type.Optional(NonEmptyString),
  name: Type.Optional(NonEmptyString),
  displayName: Type.Optional(Type.Union([CronDisplayNameSchema, Type.Null()])),
  ...CronCommonOptionalFields,
  schedule: Type.Optional(CronScheduleSchema),
  pacing: Type.Optional(Type.Union([CronPacingSchema, Type.Null()])),
  activeHours: Type.Optional(Type.Union([CronActiveHoursSchema, Type.Null()])),
  idleOnly: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  cyberAccessProgram: Type.Optional(Type.Union([CyberAccessProgramSchema, Type.Null()])),
  trigger: Type.Optional(Type.Union([CronTriggerSchema, Type.Null()])),
  sessionTarget: Type.Optional(CronSessionTargetSchema),
  wakeMode: Type.Optional(CronWakeModeSchema),
  payload: Type.Optional(CronPayloadPatchSchema),
  delivery: Type.Optional(CronDeliveryPatchSchema),
  failureAlert: Type.Optional(
    Type.Union([Type.Literal(false), CronFailureAlertPatchSchema, Type.Null()]),
  ),
  state: Type.Optional(CronJobStatePatchSchema),
});

/** Updates a cron job by id or legacy jobId alias. */
export const CronUpdateParamsSchema = cronIdOrJobIdParams({
  patch: CronJobPatchSchema,
  /** Rejects the patch when the current definition does not match the caller's token. */
  expectedConfigRevision: Type.Optional(CronConfigRevisionSchema),
});

/** Removes a cron job by id or legacy jobId alias. */
export const CronRemoveParamsSchema = cronIdOrJobIdParams({
  /** Rejects removal when the current definition differs from the caller's token. */
  expectedConfigRevision: Type.Optional(CronConfigRevisionSchema),
});

/**
 * Records the current incarnation of a key-only automation's parent conversation.
 * The conversation is the caller's signed agent-runtime session, never a parameter.
 */
export const CronBindParamsSchema = cronIdOrJobIdParams({});

/** Runs a cron job immediately, immediately if enabled, or only if due. */
export const CronRunParamsSchema = cronIdOrJobIdParams({
  mode: Type.Optional(stringLiteralUnion(["due", "force", "if-enabled"])),
  /** Rejects the mutation if the Gateway restarted after the caller's preflight. */
  expectedProcessInstanceId: Type.Optional(NonEmptyString),
  /** Holds the response until the queued run records its outcome or this many ms pass. */
  waitTimeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_147_483_647 })),
});

/** Query params for cron run history. */
export const CronRunsParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  /** Summary pages omit diagnostics and delivery traces; full is the default. */
  view: Type.Optional(stringLiteralUnion(["full", "summary"])),
  scope: Type.Optional(stringLiteralUnion(["job", "all"])),
  id: Type.Optional(CronRunLogJobIdSchema),
  jobId: Type.Optional(CronRunLogJobIdSchema),
  runId: Type.Optional(NonEmptyString),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  statuses: Type.Optional(Type.Array(CronRunStatusSchema, { minItems: 1, maxItems: 3 })),
  status: Type.Optional(CronRunsStatusFilterSchema),
  deliveryStatuses: Type.Optional(
    Type.Array(CronDeliveryStatusSchema, { minItems: 1, maxItems: 4 }),
  ),
  deliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  query: Type.Optional(Type.String()),
  sortDir: Type.Optional(CronSortDirSchema),
});

/** One persisted cron run history entry. */
export const CronRunLogEntrySchema = closedObject({
  result: Type.Optional(AutomationResultSchema),
  ts: Type.Integer({ minimum: 0 }),
  jobId: NonEmptyString,
  action: Type.Literal("finished"),
  status: Type.Optional(CronRunStatusSchema),
  completionStatus: Type.Optional(CronCompletionStatusSchema),
  error: Type.Optional(Type.String()),
  errorReason: Type.Optional(FailoverReasonSchema),
  summary: Type.Optional(Type.String()),
  diagnostics: Type.Optional(CronRunDiagnosticsSchema),
  delivered: Type.Optional(Type.Boolean()),
  deliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  deliveryError: Type.Optional(Type.String()),
  deliverySuppressionReason: Type.Optional(Type.String()),
  failureNotificationDelivery: Type.Optional(CronFailureNotificationDeliverySchema),
  delivery: Type.Optional(CronDeliveryTraceSchema),
  sessionId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  runId: Type.Optional(NonEmptyString),
  runAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  nextRunAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  triggerFired: Type.Optional(Type.Boolean()),
  model: Type.Optional(Type.String()),
  provider: Type.Optional(Type.String()),
  usage: Type.Optional(
    closedObject({
      input_tokens: Type.Optional(Type.Number()),
      output_tokens: Type.Optional(Type.Number()),
      total_tokens: Type.Optional(Type.Number()),
      cache_read_tokens: Type.Optional(Type.Number()),
      cache_write_tokens: Type.Optional(Type.Number()),
    }),
  ),
  jobName: Type.Optional(Type.String()),
});

/** Transcript selection is bound to one recorded cron run, never a client-selected session. */
export const CronHistoryParamsSchema = closedObject({
  id: NonEmptyString,
  runId: Type.Optional(NonEmptyString),
  runAtMs: Type.Optional(CronDateTimestampMsSchema),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

export const CronHistoryResultSchema = closedObject({
  messages: Type.Array(Type.Unknown()),
  activity: Type.Optional(Type.Array(ChatHistoryActivitySchema)),
  nextCursor: Type.Optional(Type.String({ maxLength: 8192 })),
});
export type CronHistoryParams = Static<typeof CronHistoryParamsSchema>;
export type CronHistoryResult = Static<typeof CronHistoryResultSchema>;

/** Follow cursor over the bounded in-memory tail of one running command automation. */
export const CronLiveOutputParamsSchema = closedObject({
  id: NonEmptyString,
  /** Byte offset returned by the previous read; send it back with that read's `runAtMs`. */
  cursor: Type.Optional(Type.Integer({ minimum: 0 })),
  runAtMs: Type.Optional(CronDateTimestampMsSchema),
});

export const CronLiveOutputResultSchema = closedObject({
  /** False when the job has no live buffer (not a running command job); use the recorded run. */
  active: Type.Boolean(),
  runAtMs: Type.Optional(CronDateTimestampMsSchema),
  cursor: Type.Integer({ minimum: 0 }),
  text: Type.String(),
  /** The cursor was absent, stale, or from another run: `text` replaces what the caller holds. */
  reset: Type.Optional(Type.Boolean()),
  /** Older output was dropped before the first returned byte. */
  truncated: Type.Optional(Type.Boolean()),
});
export type CronLiveOutputParams = Static<typeof CronLiveOutputParamsSchema>;
export type CronLiveOutputResult = Static<typeof CronLiveOutputResultSchema>;
