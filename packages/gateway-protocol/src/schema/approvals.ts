import type { Static } from "typebox";
import { Type } from "typebox";
import { APPROVAL_ID_WELL_FORMED_UNICODE_PATTERN } from "./approval-id.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { withSince } from "./since.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export { isWellFormedApprovalId } from "./approval-id.js";

const ApprovalIdSchema = Type.String({
  minLength: 1,
  pattern: APPROVAL_ID_WELL_FORMED_UNICODE_PATTERN,
  description: "Exact full approval id encoded safely in deep-link paths.",
});

export const ApprovalKindSchema = stringLiteralUnion(["exec", "plugin", "system-agent"]);

export const ApprovalDecisionSchema = stringLiteralUnion(["allow-once", "allow-always", "deny"]);

export const ApprovalAllowDecisionSchema = stringLiteralUnion(["allow-once", "allow-always"]);

export const ApprovalTerminalReasonSchema = stringLiteralUnion([
  "user",
  "timeout",
  "malformed-verdict",
  "no-route",
  "run-aborted",
  "gateway-restart",
  "storage-corrupt",
]);

export const ApprovalAllowedReasonSchema = Type.Union([Type.Literal("user")]);

export const ApprovalDeniedReasonSchema = stringLiteralUnion([
  "user",
  "malformed-verdict",
  "no-route",
  "storage-corrupt",
]);

export const ApprovalExpiredReasonSchema = Type.Union([Type.Literal("timeout")]);

export const ApprovalCancelledReasonSchema = stringLiteralUnion(["run-aborted", "gateway-restart"]);

export const PluginApprovalSeveritySchema = stringLiteralUnion(["info", "warning", "critical"]);

export const MessageSendApprovalScopeSchema = closedObject({
  kind: Type.Literal("message-send"),
  target: Type.String({ minLength: 1, maxLength: 128 }),
  recipientCount: Type.Integer({ minimum: 1, maximum: 1_000_000 }),
  recipients: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 5 }),
  ),
  audience: Type.Optional(stringLiteralUnion(["internal", "external"])),
});

export const PaymentApprovalScopeSchema = closedObject({
  kind: Type.Literal("payment"),
  amount: Type.String({ minLength: 1, maxLength: 40 }),
  currency: Type.String({ minLength: 1, maxLength: 12 }),
  target: Type.String({ minLength: 1, maxLength: 128 }),
});

export const ExternalPostApprovalScopeSchema = closedObject({
  kind: Type.Literal("external-post"),
  target: Type.String({ minLength: 1, maxLength: 128 }),
  visibility: stringLiteralUnion(["public", "restricted"]),
});

export const StandingGrantApprovalScopeSchema = closedObject({
  kind: Type.Literal("standing-grant"),
  automation: Type.String({ minLength: 1, maxLength: 128 }),
  command: Type.String({ minLength: 1, maxLength: 256 }),
  expiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});

export const ParticipantSessionGrantApprovalScopeSchema = closedObject({
  kind: Type.Literal("participant-session-grant"),
  participant: Type.String({ minLength: 1, maxLength: 128 }),
  tool: Type.String({ minLength: 1, maxLength: 128 }),
});

export const ApprovalScopeSchema = Type.Union([
  MessageSendApprovalScopeSchema,
  PaymentApprovalScopeSchema,
  ExternalPostApprovalScopeSchema,
  StandingGrantApprovalScopeSchema,
]);

export const PluginApprovalPresentationScopeSchema = Type.Union([
  MessageSendApprovalScopeSchema,
  PaymentApprovalScopeSchema,
  ExternalPostApprovalScopeSchema,
  StandingGrantApprovalScopeSchema,
  ParticipantSessionGrantApprovalScopeSchema,
]);

export const PluginApprovalExternalResolutionSchema = closedObject({
  label: Type.String({ minLength: 1, maxLength: 80 }),
  decisions: Type.Array(ApprovalAllowDecisionSchema, {
    minItems: 1,
    maxItems: 2,
    uniqueItems: true,
  }),
});

const ApprovalAllowedDecisionsSchema = Type.Array(ApprovalDecisionSchema, {
  minItems: 1,
  maxItems: 3,
  uniqueItems: true,
  contains: Type.Literal("deny"),
  description:
    "Available reviewer decisions. Deny is always available so malformed or unsafe input can be rejected.",
});

const SystemAgentApprovalAllowedDecisionsSchema = Type.Tuple([
  Type.Literal("allow-once"),
  Type.Literal("deny"),
]);

const StreamApprovalProposalSchema = closedObject({
  jobId: NonEmptyString,
  name: NonEmptyString,
  operation: Type.Union([Type.Literal("add"), Type.Literal("update")]),
});

export const ExecApprovalPresentationSchema = Type.Object(
  {
    kind: Type.Literal("exec"),
    commandText: NonEmptyString,
    commandPreview: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    warningText: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    streamProposal: Type.Optional(StreamApprovalProposalSchema),
    host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    nodeId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    scope: Type.Optional(ApprovalScopeSchema),
    allowedDecisions: ApprovalAllowedDecisionsSchema,
  },
  {
    additionalProperties: false,
    description:
      "Reviewer-safe exec presentation. Runtime cwd, environment, system-run binding, and execution plan are intentionally excluded.",
  },
);

export const PluginApprovalPresentationSchema = closedObject({
  kind: Type.Literal("plugin"),
  title: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ minLength: 1, maxLength: 512 }),
  detail: Type.Optional(Type.String({ minLength: 1, maxLength: 16_384 })),
  hasReviewEvidence: Type.Optional(Type.Boolean()),
  severity: PluginApprovalSeveritySchema,
  pluginId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  toolName: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  scope: Type.Optional(PluginApprovalPresentationScopeSchema),
  allowedDecisions: ApprovalAllowedDecisionsSchema,
  externalResolution: Type.Optional(PluginApprovalExternalResolutionSchema),
});

export const SystemAgentApprovalPresentationSchema = closedObject({
  kind: Type.Literal("system-agent"),
  title: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ minLength: 1, maxLength: 512 }),
  proposalHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  allowedDecisions: SystemAgentApprovalAllowedDecisionsSchema,
});

export const ApprovalPresentationSchema = Type.Union([
  ExecApprovalPresentationSchema,
  PluginApprovalPresentationSchema,
  SystemAgentApprovalPresentationSchema,
]);

const ApprovalTurnActorSchema = closedObject({ id: NonEmptyString, label: NonEmptyString });

const ApprovalRecordCommonFields = {
  turnActor: Type.Optional(ApprovalTurnActorSchema),
  id: ApprovalIdSchema,
  urlPath: NonEmptyString,
  createdAtMs: Type.Integer({ minimum: 0 }),
  expiresAtMs: Type.Integer({ minimum: 0 }),
  presentation: ApprovalPresentationSchema,
};

const ApprovalHistorySourceAttributionSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
});

const ApprovalHistoryResolverAttributionSchema = closedObject({
  kind: stringLiteralUnion(["device", "channel", "runtime", "system"]),
  id: Type.Optional(NonEmptyString),
});

const ApprovalResolutionFields = {
  resolvedAtMs: Type.Integer({ minimum: 0 }),
  source: Type.Optional(ApprovalHistorySourceAttributionSchema),
  resolver: Type.Optional(ApprovalHistoryResolverAttributionSchema),
};

export const PendingApprovalSnapshotSchema = closedObject({
  ...ApprovalRecordCommonFields,
  status: Type.Literal("pending"),
  canDecide: Type.Optional(Type.Boolean()),
  sourceSessionKey: Type.Optional(NonEmptyString),
});

export const AllowedApprovalSnapshotSchema = closedObject({
  ...ApprovalRecordCommonFields,
  ...ApprovalResolutionFields,
  status: Type.Literal("allowed"),
  decision: ApprovalAllowDecisionSchema,
  reason: ApprovalAllowedReasonSchema,
});

export const DeniedApprovalSnapshotSchema = closedObject({
  ...ApprovalRecordCommonFields,
  ...ApprovalResolutionFields,
  status: Type.Literal("denied"),
  decision: Type.Literal("deny"),
  reason: ApprovalDeniedReasonSchema,
});

export const ExpiredApprovalSnapshotSchema = closedObject({
  ...ApprovalRecordCommonFields,
  ...ApprovalResolutionFields,
  status: Type.Literal("expired"),
  reason: ApprovalExpiredReasonSchema,
});

export const CancelledApprovalSnapshotSchema = closedObject({
  ...ApprovalRecordCommonFields,
  ...ApprovalResolutionFields,
  status: Type.Literal("cancelled"),
  reason: ApprovalCancelledReasonSchema,
});

export const ApprovalSnapshotSchema = Type.Union([
  PendingApprovalSnapshotSchema,
  AllowedApprovalSnapshotSchema,
  DeniedApprovalSnapshotSchema,
  ExpiredApprovalSnapshotSchema,
  CancelledApprovalSnapshotSchema,
]);

export const TerminalApprovalSnapshotSchema = Type.Union([
  AllowedApprovalSnapshotSchema,
  DeniedApprovalSnapshotSchema,
  ExpiredApprovalSnapshotSchema,
  CancelledApprovalSnapshotSchema,
]);

export const ApprovalGetParamsSchema = closedObject({
  id: ApprovalRecordCommonFields.id,
  includeReviewEvidence: Type.Optional(Type.Boolean()),
  includeParticipation: Type.Optional(Type.Boolean()),
});

export const ApprovalGetResultSchema = closedObject({
  approval: ApprovalSnapshotSchema,
  reviewEvidence: Type.Optional(Type.String()),
  loginInput: Type.Optional(Type.Literal("terminal")),
  canDecide: Type.Optional(Type.Boolean()),
});

export const ApprovalHistoryParamsSchema = closedObject({
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  kind: Type.Optional(ApprovalKindSchema),
});

export const ApprovalHistoryResultSchema = closedObject({
  items: Type.Array(TerminalApprovalSnapshotSchema),
  nextCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
});

export const ApprovalChannelReviewerSchema = closedObject({
  channel: NonEmptyString,
  accountId: NonEmptyString,
  senderId: NonEmptyString,
  conversationId: Type.Optional(NonEmptyString),
});

export const ApprovalResolveParamsSchema = closedObject({
  id: ApprovalRecordCommonFields.id,
  kind: ApprovalKindSchema,
  decision: ApprovalDecisionSchema,
  loginGrant: Type.Optional(Type.Union([Type.Literal("terminal"), Type.Literal("startup")])),
  note: Type.Optional(Type.String({ maxLength: 500, deprecated: true })),
  reviewer: Type.Optional(ApprovalChannelReviewerSchema),
  grantExpiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});

export const ApprovalResolveResultSchema = closedObject({
  applied: Type.Boolean(),
  approval: TerminalApprovalSnapshotSchema,
});

const SessionApprovalEventCommonFields = {
  sessionKey: NonEmptyString,
  sourceSessionKey: Type.Optional(NonEmptyString),
  updatedAtMs: Type.Integer({ minimum: 0 }),
};

export const PendingSessionApprovalEventSchema = withSince(
  "2026.7",
  closedObject({
    ...SessionApprovalEventCommonFields,
    phase: Type.Literal("pending"),
    approval: PendingApprovalSnapshotSchema,
  }),
);

export const TerminalSessionApprovalEventSchema = withSince(
  "2026.7",
  closedObject({
    ...SessionApprovalEventCommonFields,
    phase: Type.Literal("terminal"),
    approval: TerminalApprovalSnapshotSchema,
  }),
);

const ParticipantSessionApprovalEventSchema = closedObject({
  sessionKey: NonEmptyString,
  updatedAtMs: Type.Integer({ minimum: 0 }),
  phase: Type.Literal("participant"),
  approvalId: ApprovalIdSchema,
  runId: NonEmptyString,
  participantId: NonEmptyString,
  status: stringLiteralUnion(["pending", "terminal"]),
  expiresAtMs: Type.Integer({ minimum: 0 }),
});

export const SessionApprovalEventSchema = withSince(
  "2026.7",
  Type.Union([
    PendingSessionApprovalEventSchema,
    TerminalSessionApprovalEventSchema,
    ParticipantSessionApprovalEventSchema,
  ]),
);

export const SessionApprovalReplaySchema = withSince(
  "2026.7",
  closedObject({
    sessionKey: NonEmptyString,
    updatedAtMs: Type.Integer({ minimum: 0 }),
    approvals: Type.Array(PendingApprovalSnapshotSchema),
    participantApprovals: Type.Optional(Type.Array(ParticipantSessionApprovalEventSchema)),
    truncated: Type.Boolean(),
  }),
);

export type ApprovalKind = Static<typeof ApprovalKindSchema>;
export type ApprovalDecision = Static<typeof ApprovalDecisionSchema>;
export type ApprovalAllowDecision = Static<typeof ApprovalAllowDecisionSchema>;
export type ApprovalTerminalReason = Static<typeof ApprovalTerminalReasonSchema>;
export type PluginApprovalSeverity = Static<typeof PluginApprovalSeveritySchema>;
export type ApprovalScope = Static<typeof ApprovalScopeSchema>;
export type PluginApprovalPresentationScope = Static<typeof PluginApprovalPresentationScopeSchema>;
export type PluginApprovalExternalResolution = Static<
  typeof PluginApprovalExternalResolutionSchema
>;
export type ExecApprovalPresentation = Static<typeof ExecApprovalPresentationSchema>;
export type StreamApprovalProposal = Static<typeof StreamApprovalProposalSchema>;
export type PluginApprovalPresentation = Static<typeof PluginApprovalPresentationSchema>;
export type SystemAgentApprovalPresentation = Static<typeof SystemAgentApprovalPresentationSchema>;
export type ApprovalPresentation = Static<typeof ApprovalPresentationSchema>;
export type PendingApprovalSnapshot = Static<typeof PendingApprovalSnapshotSchema>;
export type ApprovalSnapshot = Static<typeof ApprovalSnapshotSchema>;
export type ApprovalGetParams = Static<typeof ApprovalGetParamsSchema>;
export type ApprovalGetResult = Static<typeof ApprovalGetResultSchema>;
export type ApprovalHistoryParams = Static<typeof ApprovalHistoryParamsSchema>;
export type ApprovalHistoryResult = Static<typeof ApprovalHistoryResultSchema>;
export type ApprovalChannelReviewer = Static<typeof ApprovalChannelReviewerSchema>;
export type ApprovalResolveParams = Static<typeof ApprovalResolveParamsSchema>;
export type ApprovalResolveResult = Static<typeof ApprovalResolveResultSchema>;
export type AllowedApprovalSnapshot = Static<typeof AllowedApprovalSnapshotSchema>;
export type DeniedApprovalSnapshot = Static<typeof DeniedApprovalSnapshotSchema>;
export type ExpiredApprovalSnapshot = Static<typeof ExpiredApprovalSnapshotSchema>;
export type CancelledApprovalSnapshot = Static<typeof CancelledApprovalSnapshotSchema>;
export type TerminalApprovalSnapshot = Static<typeof TerminalApprovalSnapshotSchema>;
export type SessionApprovalEvent = Static<typeof SessionApprovalEventSchema>;
export type SessionApprovalReplay = Static<typeof SessionApprovalReplaySchema>;
