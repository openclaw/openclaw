import type { Static } from "typebox";
import { Type } from "typebox";
import {
  MAX_HUMAN_MENTIONS,
  MAX_MENTIONABLE_USERS,
  MENTION_INBOX_MAX_ITEMS,
} from "../human-mention-limits.js";
import { closedObject } from "./closed-object.js";
import {
  SessionMemberPermissionLevelSchema,
  SessionVisibilitySchema,
} from "./sessions-sharing-values.js";

export {
  MAX_HUMAN_MENTIONS,
  MAX_MENTIONABLE_USERS,
  MENTION_INBOX_MAX_ITEMS,
} from "../human-mention-limits.js";

const MentionReferenceSchema = Type.String({ minLength: 1, maxLength: 256 });
const MentionLabelSchema = Type.String({ minLength: 1, maxLength: 256 });
const MentionSessionKeySchema = Type.String({ minLength: 1, maxLength: 512 });
const MentionAvatarUrlSchema = Type.String({ minLength: 1, maxLength: 2048 });
const MentionTimestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** Explicit selections bound to UTF-16 offsets in the submitted message text. */
export const HumanMentionSchema = closedObject({
  profileId: MentionReferenceSchema,
  access: Type.Optional(SessionMemberPermissionLevelSchema),
  start: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  end: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
});
export const HumanMentionsSchema = Type.Array(HumanMentionSchema, {
  maxItems: MAX_HUMAN_MENTIONS,
});

export const UsersMentionableParamsSchema = Type.Union([
  closedObject({
    sessionKey: MentionSessionKeySchema,
    agentId: Type.Optional(MentionReferenceSchema),
    query: Type.Optional(Type.String({ maxLength: 128 })),
  }),
  closedObject({
    agentId: MentionReferenceSchema,
    visibility: Type.Optional(SessionVisibilitySchema),
    query: Type.Optional(Type.String({ maxLength: 128 })),
  }),
]);

export const MentionableUserSchema = closedObject({
  profileId: MentionReferenceSchema,
  displayName: MentionLabelSchema,
  avatarUrl: Type.Optional(MentionAvatarUrlSchema),
  online: Type.Boolean(),
  /** Invited and not yet joined; sent only to clients advertising `invite-pending-profiles`. */
  invitePending: Type.Optional(Type.Literal(true)),
  /** Present only when mentioning this person will invite a ceiling-role member. */
  inviteAccessOptions: Type.Optional(
    Type.Array(SessionMemberPermissionLevelSchema, {
      minItems: 1,
      maxItems: 3,
      uniqueItems: true,
    }),
  ),
});
export const UsersMentionableResultSchema = closedObject({
  users: Type.Array(MentionableUserSchema, { maxItems: MAX_MENTIONABLE_USERS }),
  truncated: Type.Boolean(),
});

export const MentionPluginPageSchema = closedObject({
  pluginId: MentionReferenceSchema,
  id: MentionReferenceSchema,
  params: Type.Optional(
    Type.Record(
      Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }),
      Type.String({ maxLength: 256 }),
      { maxProperties: 8, additionalProperties: false },
    ),
  ),
});
export type MentionPluginPage = Static<typeof MentionPluginPageSchema>;

export const MentionInboxItemSchema = closedObject({
  id: MentionReferenceSchema,
  senderProfileId: MentionReferenceSchema,
  senderLabel: MentionLabelSchema,
  senderAvatarUrl: Type.Optional(MentionAvatarUrlSchema),
  sessionKey: MentionSessionKeySchema,
  agentId: MentionReferenceSchema,
  sessionTitle: MentionLabelSchema,
  messageId: MentionReferenceSchema,
  createdAt: MentionTimestampSchema,
  expiresAt: MentionTimestampSchema,
  excerpt: Type.Optional(Type.String({ maxLength: 280 })),
  pluginPage: Type.Optional(MentionPluginPageSchema),
});

export const MentionsListParamsSchema = closedObject({});
export const MentionsDismissParamsSchema = closedObject({
  ids: Type.Array(MentionReferenceSchema, {
    maxItems: MENTION_INBOX_MAX_ITEMS,
    uniqueItems: true,
  }),
});

// Revisions describe only this recipient's authorized view, never Gateway-wide activity.
const MentionInboxVersionProperties = {
  gatewayInstanceId: MentionReferenceSchema,
  revision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
};
export const MentionsListResultSchema = closedObject({
  ...MentionInboxVersionProperties,
  items: Type.Array(MentionInboxItemSchema, { maxItems: MENTION_INBOX_MAX_ITEMS }),
});
export const MentionsChangedEventSchema = closedObject(MentionInboxVersionProperties);
export const MentionsFailedEventSchema = closedObject({
  gatewayInstanceId: MentionReferenceSchema,
  sessionKey: MentionSessionKeySchema,
  agentId: MentionReferenceSchema,
  messageId: MentionReferenceSchema,
  errorMessage: Type.String({ minLength: 1, maxLength: 512 }),
});

export type HumanMention = Static<typeof HumanMentionSchema>;
export type UsersMentionableParams = Static<typeof UsersMentionableParamsSchema>;
export type MentionableUser = Static<typeof MentionableUserSchema>;
export type UsersMentionableResult = Static<typeof UsersMentionableResultSchema>;
export type MentionInboxItem = Static<typeof MentionInboxItemSchema>;
export type MentionsListParams = Static<typeof MentionsListParamsSchema>;
export type MentionsDismissParams = Static<typeof MentionsDismissParamsSchema>;
export type MentionsListResult = Static<typeof MentionsListResultSchema>;
export type MentionsChangedEvent = Static<typeof MentionsChangedEventSchema>;
export type MentionsFailedEvent = Static<typeof MentionsFailedEventSchema>;
