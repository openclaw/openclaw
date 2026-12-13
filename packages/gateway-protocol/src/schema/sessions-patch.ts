import type { Static } from "typebox";
import { Type } from "typebox";
import { SESSION_AGENT_ATTENTION_ICON_IDS } from "../session-agent-status.js";
import { closedObject } from "./closed-object.js";
import { ErrorShapeSchema } from "./error-shape.js";
import { NonEmptyString, SessionLabelString } from "./primitives.js";
import { SessionAccessSchema } from "./session-access.js";
import { SessionCommunicationPatchSchema } from "./sessions-communication.js";
import {
  CyberAccessProgramSchema,
  SessionPermissionModeSchema,
  SessionToolOverridesSchema,
} from "./sessions-row.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const SESSIONS_PATCH_MANY_MAX_TARGETS = 100;

const ExpectedMarkedUnreadAt = Type.Optional(
  Type.Union([Type.Number({ minimum: 0 }), Type.Null()], {
    description:
      "Apply an automatic unread=false acknowledgement only if the explicit unread marker still matches; null asserts no marker.",
  }),
);

const SessionsPatchMutationProperties = {
  /** Creator/admin only; omission preserves confidentiality. */
  access: Type.Optional(SessionAccessSchema),
  label: Type.Optional(Type.Union([SessionLabelString, Type.Null()])),
  /** Automatic device name, separate from explicit user renames; null clears it. */
  autoLabel: Type.Optional(Type.Union([SessionLabelString, Type.Null()])),
  icon: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  /** Named sidebar tint from SESSION_COLOR_IDS; null clears it. */
  color: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  /** User-defined organization bucket ("category", not chat-group); null clears it. */
  category: Type.Optional(Type.Union([SessionLabelString, Type.Null()])),
  boardFace: Type.Optional(stringLiteralUnion(["chat", "dashboard"])),
  /** Shared dashboard default; null restores the built-in split view. */
  boardPresentation: Type.Optional(
    Type.Union([Type.Literal("split"), Type.Literal("expanded"), Type.Null()]),
  ),
  statusNote: Type.Optional(
    Type.Union([Type.String({ maxLength: 120 }), Type.Null()], {
      description: "Short expiring sidebar status note; null clears it and any declared attention.",
    }),
  ),
  attention: Type.Optional(
    Type.Union([Type.String({ enum: [...SESSION_AGENT_ATTENTION_ICON_IDS] }), Type.Null()]),
  ),
  ttlMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
  archived: Type.Optional(Type.Boolean()),
  requestArchiveUndo: Type.Optional(Type.Literal(true)),
  pinned: Type.Optional(Type.Boolean()),
  /** Independent sidebar placement without changing origin or execution ownership. */
  sidebarRoot: Type.Optional(Type.Boolean()),
  snoozedUntil: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
      description:
        "Epoch ms wake time that hides the session from active lists until then; null wakes it.",
    }),
  ),
  unread: Type.Optional(
    Type.Boolean({ description: "Set true to mark unread; false records the session as read." }),
  ),
  contextWindow: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  thinkingLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  cyberAccessProgram: Type.Optional(Type.Union([CyberAccessProgramSchema, Type.Null()])),
  fastMode: Type.Optional(
    Type.Union([Type.Boolean(), Type.Literal("auto"), Type.Literal("ultrafast"), Type.Null()]),
  ),
  toolOverrides: Type.Optional(Type.Union([SessionToolOverridesSchema, Type.Null()])),
  verboseLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  traceLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  reasoningLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  responseUsage: Type.Optional(
    Type.Union([
      Type.Literal("off"),
      Type.Literal("tokens"),
      Type.Literal("full"),
      // Backward compat with older clients/stores.
      Type.Literal("on"),
      Type.Null(),
    ]),
  ),
  elevatedLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  execHost: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  // Retired v4 fields stay wire-valid so the applier can explain their replacement.
  // Remove them only with the next owner-approved protocol version bump.
  execSecurity: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  execAsk: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  execNode: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  permissionMode: Type.Optional(Type.Union([SessionPermissionModeSchema, Type.Null()])),
  communication: Type.Optional(Type.Union([SessionCommunicationPatchSchema, Type.Null()])),
  /** Null restores configured containment; required session isolation cannot be relaxed. */
  sandboxMode: Type.Optional(Type.Union([Type.Literal("off"), Type.Null()])),
  nativeRuntimeConsent: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  model: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  /** Explicit runtime for the selected model; null follows configured routing. */
  agentRuntime: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  completionOwnerSessionKey: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  inheritedToolPolicyVersion: Type.Optional(Type.Union([Type.Literal(1), Type.Null()])),
  inheritedToolAllow: Type.Optional(Type.Union([Type.Array(NonEmptyString), Type.Null()])),
  inheritedToolDeny: Type.Optional(Type.Union([Type.Array(NonEmptyString), Type.Null()])),
  sendPolicy: Type.Optional(Type.Union([Type.Literal("allow"), Type.Literal("deny"), Type.Null()])),
  groupActivation: Type.Optional(
    Type.Union([Type.Literal("mention"), Type.Literal("always"), Type.Null()]),
  ),
};

const SessionSidebarAncestorExpectationSchema = closedObject({
  key: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  expectedSessionId: NonEmptyString,
  expectedSidebarRoot: Type.Boolean(),
  expectedCategory: Type.Union([SessionLabelString, Type.Null()]),
});

const SessionOrganizationExpectations = {
  /** False also matches an absent promotion flag. */
  expectedSidebarRoot: Type.Optional(Type.Boolean()),
  /** Null asserts no organization bucket. */
  expectedCategory: Type.Optional(Type.Union([SessionLabelString, Type.Null()])),
  /** Compare archive state before any cancellation or mutation. */
  expectedArchived: Type.Optional(Type.Boolean()),
  /** Nearest persistent parent first through the tree root; all intervening ancestors must remain unarchived. */
  expectedSidebarAncestors: Type.Optional(
    Type.Array(SessionSidebarAncestorExpectationSchema, { maxItems: 128 }),
  ),
};

/** Complete wire shape permitted by the target-bound permission-narrowing operation. */
export const SessionPermissionNarrowingPatchFields = [
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
  "expectedPermissionMode",
  "permissionMode",
] as const satisfies readonly (keyof Static<typeof SessionsPatchParamsSchema>)[];

/** Mutable per-session preferences and routing metadata. */
export const SessionsPatchParamsSchema = closedObject({
  key: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  archiveUndoToken: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  /** Ordinary single Restore may compare the archived occurrence before recreating a checkout. */
  expectedArchivedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Reject the mutation if the session was reset or replaced before it commits. */
  expectedSessionId: Type.Optional(NonEmptyString),
  /** null asserts a legacy row with no recorded lifecycle revision. */
  expectedLifecycleRevision: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  expectedPermissionMode: Type.Optional(Type.Union([SessionPermissionModeSchema, Type.Null()])),
  expectedSandboxMode: Type.Optional(Type.Union([Type.Literal("off"), Type.Null()])),
  expectedNativeRuntimeConsent: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  expectedToolOverrides: Type.Optional(
    Type.Union([SessionToolOverridesSchema, Type.Null()], {
      description:
        "Replace toolOverrides only when the current sparse overlay still matches this value; null asserts no overlay.",
    }),
  ),
  expectedMarkedUnreadAt: ExpectedMarkedUnreadAt,
  ...SessionOrganizationExpectations,
  ...SessionsPatchMutationProperties,
});

export const SessionsPatchMutationSchema = Type.Object(SessionsPatchMutationProperties, {
  additionalProperties: false,
  minProperties: 1,
});

export const SessionsPatchManyTargetSchema = closedObject({
  key: NonEmptyString,
  expectedMarkedUnreadAt: ExpectedMarkedUnreadAt,
  ...SessionOrganizationExpectations,
  agentId: Type.Optional(NonEmptyString),
  expectedSessionId: Type.Optional(NonEmptyString),
  /** null asserts a legacy row with no recorded lifecycle revision. */
  expectedLifecycleRevision: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  expectedSandboxMode: Type.Optional(Type.Union([Type.Literal("off"), Type.Null()])),
  expectedPermissionMode: Type.Optional(Type.Union([SessionPermissionModeSchema, Type.Null()])),
  expectedNativeRuntimeConsent: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
});

export const SessionsPatchManyParamsSchema = closedObject({
  targets: Type.Array(SessionsPatchManyTargetSchema, {
    minItems: 1,
    maxItems: SESSIONS_PATCH_MANY_MAX_TARGETS,
  }),
  patch: SessionsPatchMutationSchema,
});

const SessionsPatchManyOutcomeIdentitySchema = {
  key: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
};

export const SessionsPatchManyResultSchema = closedObject({
  outcomes: Type.Array(
    Type.Union([
      closedObject({
        ok: Type.Literal(true),
        archiveUndoToken: Type.Optional(NonEmptyString),
        ...SessionsPatchManyOutcomeIdentitySchema,
      }),
      closedObject({
        ok: Type.Literal(false),
        ...SessionsPatchManyOutcomeIdentitySchema,
        error: ErrorShapeSchema,
      }),
    ]),
  ),
});

export type SessionsPatchParams = Static<typeof SessionsPatchParamsSchema>;
export type SessionsPatchMutation = Static<typeof SessionsPatchMutationSchema>;
export type SessionsPatchManyTarget = Static<typeof SessionsPatchManyTargetSchema>;
export type SessionsPatchManyParams = Static<typeof SessionsPatchManyParamsSchema>;
export type SessionsPatchManyResult = Static<typeof SessionsPatchManyResultSchema>;
