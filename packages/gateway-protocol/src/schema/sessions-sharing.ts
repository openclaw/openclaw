import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import {
  SessionMemberPermissionLevelSchema,
  SessionSharingRoleSchema,
  SessionVisibilitySchema,
} from "./sessions-sharing-values.js";
import { SessionCreatedActorSchema } from "./sessions.js";
import { stringLiteralUnion } from "./string-literal-union.js";

/** A selectable sharing identity is a created actor with a durable id. */
export const SessionSharingIdentitySchema = closedObject({
  ...SessionCreatedActorSchema.properties,
  id: NonEmptyString,
});

export {
  SESSION_VISIBILITY_VALUES,
  SessionMemberPermissionLevelSchema,
  SessionSharingRoleSchema,
  SessionVisibilitySchema,
  type SessionSharingRole,
  type SessionVisibility,
} from "./sessions-sharing-values.js";

export const SessionSharingActionSchema = stringLiteralUnion([
  "visibility",
  "member-added",
  "member-removed",
  "member-access-changed",
]);

const SessionSharingTargetParamsSchema = {
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
};

export const SessionVisibilitySetParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  visibility: SessionVisibilitySchema,
});

export const SessionVisibilitySetResultSchema = closedObject({
  ok: Type.Literal(true),
  sessionKey: NonEmptyString,
  visibility: SessionVisibilitySchema,
});

export const SessionPublicShareSchema = closedObject({
  token: Type.String({ pattern: "^v1\\.[A-Za-z0-9_-]+$", maxLength: 7000 }),
  createdAt: Type.Integer({ minimum: 0 }),
});

export const SessionPublicShareSetParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  expectedSessionId: NonEmptyString,
  enabled: Type.Boolean(),
});

export const SessionPublicShareSetResultSchema = closedObject({
  ok: Type.Literal(true),
  sessionKey: NonEmptyString,
  publicShare: Type.Optional(SessionPublicShareSchema),
});

export const SessionMembersListParamsSchema = closedObject(SessionSharingTargetParamsSchema);

export const SessionMemberSchema = closedObject({
  identityId: NonEmptyString,
  addedBy: NonEmptyString,
  addedAt: Type.Integer({ minimum: 0 }),
  access: Type.Optional(SessionMemberPermissionLevelSchema),
});

export const SessionMemberEvidenceSchema = Object.assign(
  closedObject({
    identityId: NonEmptyString,
    addedBy: Type.Optional(NonEmptyString),
    /** Explicit principal-less evidence; omission means no actor evidence was supplied. */
    addedByState: Type.Optional(Type.Literal("unknown")),
    addedAt: Type.Integer({ minimum: 0 }),
    access: Type.Optional(SessionMemberPermissionLevelSchema),
  }),
  { not: { required: ["addedBy", "addedByState"] } },
);

export const SessionMembersListResultSchema = closedObject({
  sessionKey: NonEmptyString,
  publicShare: Type.Optional(SessionPublicShareSchema),
  owner: Type.Optional(SessionSharingIdentitySchema),
  members: Type.Array(SessionMemberSchema),
  identities: Type.Array(SessionSharingIdentitySchema),
  role: SessionSharingRoleSchema,
  allowedVisibilities: Type.Array(SessionVisibilitySchema),
});

export const SessionMemberPermissionSchema = closedObject({
  identityId: NonEmptyString,
  /** Ceiling-role membership, including legacy grants with no stored access. Absent for ordinary roles. */
  invitation: Type.Optional(stringLiteralUnion(["available", "member"])),
  level: SessionMemberPermissionLevelSchema,
  options: Type.Array(SessionMemberPermissionLevelSchema, {
    minItems: 1,
    maxItems: 3,
    uniqueItems: true,
  }),
});

export const SessionMemberToolGrantSchema = closedObject({
  identityId: NonEmptyString,
  tool: NonEmptyString,
  grantedBy: NonEmptyString,
  grantedAt: Type.Integer({ minimum: 0 }),
  actions: Type.Array(stringLiteralUnion(["revoke", "makePermanent"]), {
    maxItems: 2,
    uniqueItems: true,
  }),
});

export const SessionMembersListEvidenceResultSchema = closedObject({
  sessionKey: NonEmptyString,
  toolGrants: Type.Optional(Type.Array(SessionMemberToolGrantSchema)),
  /** Current profile-policy participation; independent of connection/login state. */
  permissions: Type.Optional(Type.Array(SessionMemberPermissionSchema)),
  publicShare: Type.Optional(SessionPublicShareSchema),
  owner: Type.Optional(SessionSharingIdentitySchema),
  members: Type.Array(SessionMemberEvidenceSchema),
  identities: Type.Array(SessionSharingIdentitySchema),
  role: SessionSharingRoleSchema,
  allowedVisibilities: Type.Array(SessionVisibilitySchema),
});

export const SessionMemberAddParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  identityId: NonEmptyString,
  access: Type.Optional(SessionMemberPermissionLevelSchema),
});

export const SessionMemberSetAccessParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  identityId: NonEmptyString,
  access: SessionMemberPermissionLevelSchema,
});

export const SessionMemberRemoveParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  identityId: NonEmptyString,
});

export const SessionMemberToolGrantRevokeParamsSchema = closedObject({
  ...SessionSharingTargetParamsSchema,
  identityId: NonEmptyString,
  tool: NonEmptyString,
});

export const SessionMemberToolGrantRevokeResultSchema = closedObject({
  ok: Type.Literal(true),
  sessionKey: NonEmptyString,
  identityId: NonEmptyString,
  tool: NonEmptyString,
  revoked: Type.Boolean(),
  workStop: Type.Optional(stringLiteralUnion(["stopped", "unconfirmed"])),
});

export const SessionMemberMutationResultSchema = closedObject({
  ok: Type.Literal(true),
  sessionKey: NonEmptyString,
  identityId: NonEmptyString,
  /** Permission committed; reports settlement of any requested access-loss Stop. */
  workStop: Type.Optional(stringLiteralUnion(["stopped", "unconfirmed"])),
});

const SessionSharingEventTargetFields = {
  action: SessionSharingActionSchema,
  sessionKey: NonEmptyString,
  agentId: NonEmptyString,
};

const SessionSharingEventChangeFields = {
  visibility: Type.Optional(SessionVisibilitySchema),
  identityId: Type.Optional(NonEmptyString),
  identityLabel: Type.Optional(NonEmptyString),
  access: Type.Optional(SessionMemberPermissionLevelSchema),
  ts: Type.Integer({ minimum: 0 }),
};

/** Original sharing event contract. Older generated clients require `actor`. */
export const SessionSharingEventSchema = closedObject({
  ...SessionSharingEventTargetFields,
  actor: SessionSharingIdentitySchema,
  ...SessionSharingEventChangeFields,
});

/** Principal-less sharing changes use a distinct additive event name. */
export const SessionSharingEvidenceEventSchema = closedObject({
  ...SessionSharingEventTargetFields,
  /** Explicit principal-less evidence; omission means no actor evidence was supplied. */
  actorState: Type.Optional(Type.Literal("unknown")),
  ...SessionSharingEventChangeFields,
});

export type SessionSharingIdentity = Static<typeof SessionSharingIdentitySchema>;
export type SessionSharingAction = Static<typeof SessionSharingActionSchema>;
export type SessionVisibilitySetParams = Static<typeof SessionVisibilitySetParamsSchema>;
export type SessionVisibilitySetResult = Static<typeof SessionVisibilitySetResultSchema>;
export type SessionPublicShare = Static<typeof SessionPublicShareSchema>;
export type SessionPublicShareSetParams = Static<typeof SessionPublicShareSetParamsSchema>;
export type SessionPublicShareSetResult = Static<typeof SessionPublicShareSetResultSchema>;
export type SessionMembersListParams = Static<typeof SessionMembersListParamsSchema>;
export type SessionMember = Static<typeof SessionMemberSchema>;
export type SessionMemberEvidence = Static<typeof SessionMemberEvidenceSchema>;
export type SessionMembersListResult = Static<typeof SessionMembersListResultSchema>;
export type SessionMemberPermission = Static<typeof SessionMemberPermissionSchema>;
export type SessionMemberPermissionLevel = Static<typeof SessionMemberPermissionLevelSchema>;
export type SessionMembersListEvidenceResult = Static<
  typeof SessionMembersListEvidenceResultSchema
>;
export type SessionMemberAddParams = Static<typeof SessionMemberAddParamsSchema>;
export type SessionMemberSetAccessParams = Static<typeof SessionMemberSetAccessParamsSchema>;
export type SessionMemberRemoveParams = Static<typeof SessionMemberRemoveParamsSchema>;
export type SessionMemberMutationResult = Static<typeof SessionMemberMutationResultSchema>;
export type SessionMemberToolGrant = Static<typeof SessionMemberToolGrantSchema>;
export type SessionMemberToolGrantRevokeParams = Static<
  typeof SessionMemberToolGrantRevokeParamsSchema
>;
export type SessionMemberToolGrantRevokeResult = Static<
  typeof SessionMemberToolGrantRevokeResultSchema
>;
export type SessionSharingEvent = Static<typeof SessionSharingEventSchema>;
export type SessionSharingEvidenceEvent = Static<typeof SessionSharingEvidenceEventSchema>;
