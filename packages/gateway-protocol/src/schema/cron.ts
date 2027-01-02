import { Type, type Static, type TSchema } from "typebox";
import { closedObject } from "./closed-object.js";
import {
  AutomationLastMeaningfulResultSchema,
  AutomationResultSchema,
} from "./cron-automation-result.js";
import {
  CronDateTimestampMsSchema,
  CronMessageEditTargetsSchema,
  MAX_DATE_TIMESTAMP_MS,
  cronAgentTurnPayloadSchema,
  cronCommandPayloadSchema,
  cronScriptPayloadSchema,
} from "./cron-shared.js";
import { FailoverReasonSchema } from "./failover-reason.js";
import { ChatHistoryActivitySchema } from "./logs-chat.js";
import { NonEmptyString } from "./primitives.js";
import { CyberAccessProgramSchema } from "./sessions-row.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const CronSessionTargetSchema = Type.Union([
  Type.Literal("main"),
  Type.Literal("isolated"),
  Type.Literal("current"),
  Type.String({ pattern: "^session:.+" }),
]);
const CronWakeModeSchema = Type.Union([Type.Literal("next-heartbeat"), Type.Literal("now")], {
  deprecated: true,
  description:
    "Deprecated. Scheduled jobs use their schedule for timing. Both values are accepted.",
});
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
const CronLifetimeSchema = Type.Union([Type.Literal("temporary"), Type.Literal("lasting")]);
const CronCommonOptionalFields = {
  agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  sessionKey: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  lifetime: Type.Optional(CronLifetimeSchema),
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
  pattern: "^[^/\\\\]+$",
});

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

const CronTriggerSchema = closedObject({
  script: Type.String({ minLength: 1, maxLength: 65_536 }),
  once: Type.Optional(Type.Boolean()),
});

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
  tokenBudget: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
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

const CronPayloadSchema = Type.Union([
  CronSystemEventPayloadSchema,
  CronAgentTurnPayloadSchema,
  CronCommandPayloadSchema,
  CronScriptPayloadSchema,
]);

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
    tokenBudget: Type.Union([
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      Type.Null(),
    ]),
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

export const CronDeliverySchema = Type.Union([
  CronDeliveryNoopSchema,
  CronDeliveryAnnounceSchema,
  CronDeliveryWebhookSchema,
]);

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
  retiredAtMs: Type.Optional(CronDateTimestampMsSchema),
  oneShotEnded: Type.Optional(Type.Literal(true)),
  runningAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastRunAtMs: Type.Optional(CronDateTimestampMsSchema),
  lastMeaningfulResult: Type.Optional(AutomationLastMeaningfulResultSchema),
  review: Type.Optional(
    closedObject({
      reviewedAtMs: CronDateTimestampMsSchema,
      configRevision: Type.String({ minLength: 1 }),
      offer: Type.Optional(
        Type.Union([
          closedObject({
            kind: Type.Literal("script"),
            script: Type.String({ minLength: 1 }),
            reason: Type.String({ minLength: 1 }),
            tokensPerRun: Type.Optional(Type.Integer({ minimum: 1 })),
          }),
          closedObject({
            kind: Type.Literal("prompt"),
            message: Type.String({ minLength: 1 }),
            reason: Type.String({ minLength: 1 }),
          }),
        ]),
      ),
    }),
  ),
  lastRunStatus: Type.Optional(CronRunStatusSchema),
  lastStatus: Type.Optional(DeprecatedCronRunStatusSchema),
  lastError: Type.Optional(Type.String()),
  lastDiagnostics: Type.Optional(CronRunDiagnosticsSchema),
  lastDiagnosticSummary: Type.Optional(Type.String()),
  lastErrorReason: Type.Optional(FailoverReasonSchema),
  lastDurationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  consecutiveErrors: Type.Optional(Type.Integer({ minimum: 0 })),
  scheduleErrorCount: Type.Optional(Type.Integer({ minimum: 0 })),
  autoDisabled: Type.Optional(CronAutoDisabledSchema),
  consecutiveSkipped: Type.Optional(Type.Integer({ minimum: 0 })),
  lastDelivered: Type.Optional(Type.Boolean()),
  lastDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
  lastDeliveryError: Type.Optional(Type.String()),
  deliverySuppressionReason: Type.Optional(Type.String()),
  ...CronJobRuntimeFeedbackProperties,
  streamSourceIdentity: Type.Optional(Type.String()),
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
    "retiredAtMs",
    "oneShotEnded",
    "lastMeaningfulResult",
    "review",
    "lastDiagnostics",
    "lastDiagnosticSummary",
    "scheduleErrorCount",
    "autoDisabled",
    "deliverySuppressionReason",
    "streamSourceIdentity",
    "sourceIdentity",
  ]).properties,
);

const CronJobResultSchema = closedObject({
  id: NonEmptyString,
  declarationKey: Type.Optional(CronDeclarationKeySchema),
  displayName: Type.Optional(CronDisplayNameSchema),
  ownerProfileId: Type.Optional(NonEmptyString),
  canManage: Type.Optional(Type.Boolean()),
  retirementRetentionMs: Type.Optional(Type.Integer({ minimum: 1 })),
  sessionRelation: Type.Optional(
    Type.Union([Type.Literal("source"), Type.Literal("target"), Type.Literal("unresolved")]),
  ),
  pendingOwnerProfileId: Type.Optional(NonEmptyString),
  owner: Type.Optional(CronOwnerSchema),
  scheduledToolPolicy: Type.Optional(CronScheduledToolPolicySchema),
  messageEditTargets: Type.Optional(CronMessageEditTargetsSchema),
  streamExecutionHost: Type.Optional(
    Type.Union([Type.Literal("gateway"), Type.Literal("sandbox")]),
  ),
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
  lifetime: Type.Optional(CronLifetimeSchema),
  deleteAfterRun: Type.Optional(Type.Boolean()),
  createdAtMs: CronDateTimestampMsSchema,
  updatedAtMs: CronDateTimestampMsSchema,
  configRevision: Type.Optional(CronConfigRevisionSchema),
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

export const CronJobSchema = closedObject({
  ...CronJobResultSchema.properties,
  canAcceptTransfer: Type.Optional(Type.Boolean()),
  transferBlockedBySuspension: Type.Optional(Type.Literal(true)),
});

export const CronListParamsSchema = closedObject({
  archiveEffects: Type.Optional(Type.Boolean()),
  sessionKey: Type.Optional(NonEmptyString),
  sessionAgentId: Type.Optional(NonEmptyString),
  sessionId: Type.Optional(NonEmptyString),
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

export const CronStatusParamsSchema = closedObject({});

export const CronGetParamsSchema = cronIdOrJobIdParams({});

export const CronAcknowledgeFailureParamsSchema = Type.Union([
  closedObject({ id: NonEmptyString, failedAtMs: Type.Integer({ minimum: 0 }) }),
  closedObject({ id: NonEmptyString, adopt: Type.Literal(true) }),
]);

export const CronScratchSchema = closedObject({
  content: Type.String({ maxLength: 262144 }),
  revision: Type.Integer({ minimum: 1 }),
  updatedAtMs: Type.Integer({ minimum: 0 }),
});

export const CronScratchGetParamsSchema = cronIdOrJobIdParams({});
export const CronScratchGetResultSchema = closedObject({
  scratch: Type.Union([CronScratchSchema, Type.Null()]),
  currentRevision: Type.Integer({ minimum: 0 }),
  maxBytes: Type.Integer({ minimum: 1 }),
});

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

export const CronAddParamsSchema = closedObject({
  name: NonEmptyString,
  messageEditTargets: Type.Optional(CronMessageEditTargetsSchema),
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

export const CronDeliveryPreviewSchema = closedObject({
  label: Type.String(),
  detail: Type.String(),
});

export const CronDeclarativeAddResultSchema = closedObject({
  created: Type.Boolean(),
  updated: Type.Optional(Type.Boolean()),
  job: CronJobResultSchema,
  deliveryPreview: Type.Optional(CronDeliveryPreviewSchema),
  warning: Type.Optional(NonEmptyString),
});

export const CronAddJobResultSchema = closedObject({
  ...CronJobResultSchema.properties,
  deliveryPreview: Type.Optional(CronDeliveryPreviewSchema),
  warning: Type.Optional(NonEmptyString),
});

export const CronAddResultSchema = Type.Union([
  CronAddJobResultSchema,
  CronDeclarativeAddResultSchema,
]);

const CronJobPatchSchema = closedObject({
  ownerProfileId: Type.Optional(NonEmptyString),
  messageEditTargets: Type.Optional(Type.Union([CronMessageEditTargetsSchema, Type.Null()])),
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

export const CronUpdateParamsSchema = cronIdOrJobIdParams({
  patch: CronJobPatchSchema,
  expectedConfigRevision: Type.Optional(CronConfigRevisionSchema),
});

export const CronRemoveParamsSchema = cronIdOrJobIdParams({
  expectedConfigRevision: Type.Optional(CronConfigRevisionSchema),
});

export const CronBindParamsSchema = cronIdOrJobIdParams({});

export const CronRunParamsSchema = cronIdOrJobIdParams({
  mode: Type.Optional(stringLiteralUnion(["due", "force", "if-enabled"])),
  expectedProcessInstanceId: Type.Optional(NonEmptyString),
  waitTimeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_147_483_647 })),
});

export const CronRunsParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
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
