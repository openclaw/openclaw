// Gateway Protocol schemas for durable user profiles and email aliases.
import type { Static } from "typebox";
import { Type } from "typebox";
import {
  GitHubIdentityFactsSchema,
  ToolsGitHubAuthorizePendingResultSchema,
  ToolsGitHubAuthorizeSlowDownResultSchema,
  ToolsGitHubAuthorizeAccessDeniedResultSchema,
  ToolsGitHubAuthorizeExpiredResultSchema,
  ToolsGitHubAuthorizeIncorrectDeviceCodeResultSchema,
  ToolsGitHubAuthorizeNetworkErrorResultSchema,
  ToolsGitHubAuthorizeFailedResultSchema,
} from "./agents-models-skills.js";
import { closedObject } from "./closed-object.js";
import { ModelAuthProfileIdSchema } from "./model-account-selection.js";
import { NonEmptyString, UserProfileIdSchema } from "./primitives.js";
import { USER_PREFS_ENTRY_LIMIT } from "./user-profile-constants.js";
import { WizardAnswerSchema, WizardStepSchema } from "./wizard.js";

export * from "./users-background.js";

export {
  ChatAccountSelectionSchema,
  type ChatAccountSelection,
} from "./model-account-selection.js";

export {
  GATEWAY_OWNER_PROFILE_ID,
  GIT_COAUTHOR_PREFERENCE_KEY,
  PR_ATTRIBUTION_PREFERENCE_KEY,
  PR_ATTRIBUTION_FOOTER,
  isGitCoauthorCreditEnabled,
  USER_PREFS_ENTRY_LIMIT,
  USER_PREFS_PROFILE_KEY_LIMIT,
  USER_PREFS_VALUE_BYTES,
} from "./user-profile-constants.js";

export {
  normalizeUiAppearancePreference,
  UI_APPEARANCE_PREFERENCE_KEYS,
  type UiAppearancePreferenceKey,
} from "./ui-appearance-preferences.js";

const UserProfileDisplayNameSchema = Type.String({ maxLength: 256 });
const UserProfileRoleSchema = Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" });
const UserPreferenceKeySchema = Type.String({ pattern: "^.{1,256}$" });
const UserPreferenceEntriesSchema = Type.Record(UserPreferenceKeySchema, Type.Unknown());
const UserPreferenceSetEntriesSchema = Type.Record(UserPreferenceKeySchema, Type.Unknown(), {
  maxProperties: USER_PREFS_ENTRY_LIMIT,
});
export const UserProfileAvatarMimeSchema = Type.Union([
  Type.Literal("image/png"),
  Type.Literal("image/jpeg"),
  Type.Literal("image/webp"),
]);
export const UserProfileGitHubIdentitySchema = closedObject({
  host: Type.Optional(NonEmptyString),
  login: Type.String({ minLength: 1, maxLength: 39 }),
  profileUrl: NonEmptyString,
  avatarUrl: NonEmptyString,
});

export const UserProfileSchema = closedObject({
  id: UserProfileIdSchema,
  displayName: Type.Union([UserProfileDisplayNameSchema, Type.Null()]),
  avatarMime: Type.Union([UserProfileAvatarMimeSchema, Type.Null()]),
  mergedInto: Type.Union([UserProfileIdSchema, Type.Null()]),
  createdAt: Type.Integer({ minimum: 0 }),
  updatedAt: Type.Integer({ minimum: 0 }),
  emails: Type.Array(NonEmptyString),
  // Display primary only; null does not disable profile-wide consent or host-selected credit.
  githubIdentity: Type.Union([UserProfileGitHubIdentitySchema, Type.Null()]),
  // users.self only: verified GitHub credit for the configured host, independent of supplied pairs/consent.
  gitCoauthorAvailable: Type.Optional(Type.Boolean()),
  // users.self only: public-GitHub credit details; never an Enterprise commit address.
  gitCoauthorIdentity: Type.Optional(
    closedObject({
      name: Type.String({ minLength: 1, maxLength: 256 }),
      email: Type.String({ minLength: 1, maxLength: 254 }),
    }),
  ),
  hasAvatar: Type.Boolean(),
  role: Type.Optional(UserProfileRoleSchema),
  effectiveRole: Type.Optional(UserProfileRoleSchema),
  /** Presentation from the effective policy; absent when no named policy is available. */
  isGuest: Type.Optional(Type.Boolean()),
  roleSource: Type.Optional(
    Type.Union([Type.Literal("assigned"), Type.Literal("githubLogin"), Type.Literal("default")]),
  ),
  /** Invited and not yet joined; sent only to clients advertising `invite-pending-profiles`. */
  invitePending: Type.Optional(Type.Literal(true)),
});

export const UsersListParamsSchema = closedObject({
  githubAccountIds: Type.Optional(
    Type.Array(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), {
      maxItems: 500,
      uniqueItems: true,
    }),
  ),
});
export const UsersListResultSchema = closedObject({
  profiles: Type.Array(UserProfileSchema),
  githubProfiles: Type.Optional(
    Type.Array(
      closedObject({
        accountId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        profileId: UserProfileIdSchema,
      }),
      { maxItems: 500 },
    ),
  ),
});

// The profile and relative path are derived from the authenticated connection.
export const UsersPersonalFileGetParamsSchema = closedObject({ agentId: NonEmptyString });
export const UsersPersonalFileSetParamsSchema = closedObject({
  agentId: NonEmptyString,
  content: Type.String({ maxLength: 4_000 }),
  expectedHash: Type.Union([Type.String({ pattern: "^[a-f0-9]{64}$" }), Type.Null()]),
});
export const UsersPersonalFileGetResultSchema = closedObject({
  agentId: NonEmptyString,
  profileId: UserProfileIdSchema,
  content: Type.String(),
  hash: Type.Union([Type.String({ pattern: "^[a-f0-9]{64}$" }), Type.Null()]),
  missing: Type.Boolean(),
});
export const UsersPersonalFileSetResultSchema = UsersPersonalFileGetResultSchema;
export type UsersPersonalFileGetParams = Static<typeof UsersPersonalFileGetParamsSchema>;
export type UsersPersonalFileSetParams = Static<typeof UsersPersonalFileSetParamsSchema>;
export type UsersPersonalFileGetResult = Static<typeof UsersPersonalFileGetResultSchema>;
export type UsersPersonalFileSetResult = Static<typeof UsersPersonalFileSetResultSchema>;

export const UsersSelfParamsSchema = closedObject({});
export const UsersSelfResultSchema = closedObject({ profile: UserProfileSchema });

export const UsersLinkEmailParamsSchema = closedObject({
  email: Type.String({ minLength: 1, maxLength: 320 }),
  targetProfileId: UserProfileIdSchema,
});
export const UsersLinkEmailResultSchema = closedObject({ profile: UserProfileSchema });

export const UsersMergeParamsSchema = closedObject({
  sourceProfileId: UserProfileIdSchema,
  targetProfileId: UserProfileIdSchema,
});
export const UsersMergeResultSchema = closedObject({
  profile: UserProfileSchema,
  movedAliasKinds: Type.Array(
    Type.Union([Type.Literal("email"), Type.Literal("provider"), Type.Literal("channel")]),
    { maxItems: 3, uniqueItems: true },
  ),
});

const ChannelIdentityPartSchema = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern: "^\\S(?:.*\\S)?$",
});
export const UserChannelIdentitySchema = closedObject({
  channelId: ChannelIdentityPartSchema,
  accountId: ChannelIdentityPartSchema,
  senderId: ChannelIdentityPartSchema,
});
export const UserChannelIdentityLinkSchema = closedObject({
  profileId: UserProfileIdSchema,
  identity: UserChannelIdentitySchema,
});
export const UsersLinkChannelIdentityParamsSchema = UserChannelIdentityLinkSchema;
export const UsersLinkChannelIdentityResultSchema = UserChannelIdentityLinkSchema;
export const UsersUnlinkChannelIdentityParamsSchema = UserChannelIdentityLinkSchema;
export const UsersUnlinkChannelIdentityResultSchema = closedObject({ removed: Type.Boolean() });
export const UsersListChannelIdentitiesParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
});
export const UsersListChannelIdentitiesResultSchema = closedObject({
  links: Type.Array(UserChannelIdentityLinkSchema),
});

export const UsersSetDisplayNameParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  displayName: Type.Union([UserProfileDisplayNameSchema, Type.Null()]),
});
export const UsersSetDisplayNameResultSchema = closedObject({ profile: UserProfileSchema });

export const UsersSetRoleParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  role: Type.Union([UserProfileRoleSchema, Type.Null()]),
});
export const UsersSetRoleResultSchema = closedObject({ profile: UserProfileSchema });

export const UsersSetAvatarParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  mime: UserProfileAvatarMimeSchema,
  avatarBase64: Type.String({ minLength: 1, maxLength: 700_000 }),
});
export const UsersSetAvatarResultSchema = closedObject({
  profile: UserProfileSchema,
  avatarRevision: NonEmptyString,
});

const ModelAuthProviderIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const ModelAuthConnectIdSchema = Type.String({ minLength: 1, maxLength: 128 });
export const UserProfileAuthLinkSchema = closedObject({
  provider: ModelAuthProviderIdSchema,
  authProfileId: ModelAuthProfileIdSchema,
  updatedAt: Type.Integer({ minimum: 0 }),
});

export const UserModelAccountSchema = closedObject({
  authProfileId: ModelAuthProfileIdSchema,
  provider: ModelAuthProviderIdSchema,
  label: Type.String({ minLength: 1, maxLength: 256 }),
  authType: Type.Union([Type.Literal("api_key"), Type.Literal("oauth"), Type.Literal("token")]),
  selected: Type.Boolean(),
});
export const UsersListModelAccountsParamsSchema = closedObject({
  profileId: Type.Optional(UserProfileIdSchema),
  cursor: Type.Optional(ModelAuthProfileIdSchema),
});
export const UsersListModelAccountsResultSchema = closedObject({
  profileId: UserProfileIdSchema,
  accounts: Type.Array(UserModelAccountSchema, { maxItems: 50 }),
  nextCursor: Type.Optional(ModelAuthProfileIdSchema),
  links: Type.Array(UserProfileAuthLinkSchema),
});
export const UsersSelectModelAccountParamsSchema = closedObject({
  profileId: Type.Optional(UserProfileIdSchema),
  authProfileId: ModelAuthProfileIdSchema,
});
export const UsersSelectModelAccountResultSchema = closedObject({
  links: Type.Array(UserProfileAuthLinkSchema),
});

export const UsersListAuthLinksParamsSchema = closedObject({ profileId: UserProfileIdSchema });
export const UsersListAuthLinksResultSchema = closedObject({
  links: Type.Array(UserProfileAuthLinkSchema),
});

export const UsersLinkAuthProfileParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  authProfileId: ModelAuthProfileIdSchema,
});
export const UsersLinkAuthProfileResultSchema = closedObject({
  links: Type.Array(UserProfileAuthLinkSchema),
});

export const UsersUnlinkAuthProfileParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  provider: ModelAuthProviderIdSchema,
});
export const UsersUnlinkAuthProfileResultSchema = closedObject({
  links: Type.Array(UserProfileAuthLinkSchema),
});

export const UsersAuthConnectCatalogParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
});
export const UsersAuthConnectCatalogResultSchema = closedObject({
  providers: Type.Array(
    closedObject({
      id: ModelAuthProviderIdSchema,
      label: NonEmptyString,
      methods: Type.Array(
        closedObject({
          id: NonEmptyString,
          label: NonEmptyString,
          hint: Type.Optional(Type.String()),
        }),
      ),
    }),
  ),
});
export const UsersAuthConnectStartParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  provider: ModelAuthProviderIdSchema,
  method: NonEmptyString,
});
export const UsersAuthConnectStartResultSchema = closedObject({
  connectId: ModelAuthConnectIdSchema,
  expiresAtMs: Type.Integer({ minimum: 0 }),
});
export const UsersAuthConnectAnswerParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  connectId: ModelAuthConnectIdSchema,
  ...WizardAnswerSchema.properties,
});
export const UsersAuthConnectStatusParamsSchema = closedObject({
  profileId: UserProfileIdSchema,
  connectId: ModelAuthConnectIdSchema,
});
export const UsersAuthConnectCancelParamsSchema = UsersAuthConnectStatusParamsSchema;
export const UsersAuthConnectStatusResultSchema = Type.Union([
  closedObject({
    status: Type.Literal("pending"),
    step: Type.Optional(WizardStepSchema),
    error: Type.Optional(Type.String()),
  }),
  closedObject({
    status: Type.Literal("connected"),
    authProfileId: ModelAuthProfileIdSchema,
    links: Type.Array(UserProfileAuthLinkSchema),
  }),
  closedObject({ status: Type.Literal("cancelled") }),
  closedObject({ status: Type.Literal("expired") }),
  closedObject({
    status: Type.Literal("failed"),
    reason: Type.Union([
      Type.Literal("exchange"),
      Type.Literal("identity"),
      Type.Literal("authority"),
      Type.Literal("unavailable"),
    ]),
  }),
]);
export const UsersAuthConnectResultSchema = closedObject({
  authProfileId: ModelAuthProfileIdSchema,
  links: Type.Array(UserProfileAuthLinkSchema),
});

export const UsersPrefsGetParamsSchema = closedObject({
  keys: Type.Optional(
    Type.Array(UserPreferenceKeySchema, {
      maxItems: USER_PREFS_ENTRY_LIMIT,
      uniqueItems: true,
    }),
  ),
});
export const UsersPrefsGetResultSchema = Type.Union([
  closedObject({ status: Type.Literal("ok"), entries: UserPreferenceEntriesSchema }),
  closedObject({ status: Type.Literal("no_durable_identity") }),
]);
export const UsersPrefsSetParamsSchema = closedObject({
  entries: UserPreferenceSetEntriesSchema,
  // JSON null expects an absent key, matching the null-as-removal write contract.
  expectedEntries: Type.Optional(UserPreferenceSetEntriesSchema),
});
export const UsersPrefsSetResultSchema = Type.Union([
  closedObject({ status: Type.Literal("ok") }),
  closedObject({ status: Type.Literal("conflict") }),
  closedObject({ status: Type.Literal("no_durable_identity") }),
]);
export const UsersPrefsChangedEventSchema = closedObject({
  profileId: UserProfileIdSchema,
  keys: Type.Array(UserPreferenceKeySchema, {
    maxItems: USER_PREFS_ENTRY_LIMIT,
    uniqueItems: true,
  }),
});

export type UserProfile = Static<typeof UserProfileSchema>;
export type UserProfileGitHubIdentity = Static<typeof UserProfileGitHubIdentitySchema>;
export type UsersListParams = Static<typeof UsersListParamsSchema>;
export type UsersListResult = Static<typeof UsersListResultSchema>;
export type UsersSelfParams = Static<typeof UsersSelfParamsSchema>;
export type UsersSelfResult = Static<typeof UsersSelfResultSchema>;
export type UsersLinkEmailParams = Static<typeof UsersLinkEmailParamsSchema>;
export type UsersLinkEmailResult = Static<typeof UsersLinkEmailResultSchema>;
export type UsersMergeParams = Static<typeof UsersMergeParamsSchema>;
export type UsersMergeResult = Static<typeof UsersMergeResultSchema>;
export type UsersLinkChannelIdentityParams = Static<typeof UsersLinkChannelIdentityParamsSchema>;
export type UsersLinkChannelIdentityResult = Static<typeof UsersLinkChannelIdentityResultSchema>;
export type UsersUnlinkChannelIdentityParams = Static<
  typeof UsersUnlinkChannelIdentityParamsSchema
>;
export type UsersUnlinkChannelIdentityResult = Static<
  typeof UsersUnlinkChannelIdentityResultSchema
>;
export type UsersListChannelIdentitiesParams = Static<
  typeof UsersListChannelIdentitiesParamsSchema
>;
export type UsersListChannelIdentitiesResult = Static<
  typeof UsersListChannelIdentitiesResultSchema
>;
export type UsersSetDisplayNameParams = Static<typeof UsersSetDisplayNameParamsSchema>;
export type UsersSetDisplayNameResult = Static<typeof UsersSetDisplayNameResultSchema>;
export type UsersSetRoleParams = Static<typeof UsersSetRoleParamsSchema>;
export type UsersSetRoleResult = Static<typeof UsersSetRoleResultSchema>;
export type UsersSetAvatarParams = Static<typeof UsersSetAvatarParamsSchema>;
export type UsersSetAvatarResult = Static<typeof UsersSetAvatarResultSchema>;
export type UserProfileAuthLink = Static<typeof UserProfileAuthLinkSchema>;
export type UserModelAccount = Static<typeof UserModelAccountSchema>;
export type UsersListModelAccountsParams = Static<typeof UsersListModelAccountsParamsSchema>;
export type UsersListModelAccountsResult = Static<typeof UsersListModelAccountsResultSchema>;
export type UsersSelectModelAccountParams = Static<typeof UsersSelectModelAccountParamsSchema>;
export type UsersSelectModelAccountResult = Static<typeof UsersSelectModelAccountResultSchema>;

export type UsersAuthConnectStartParams = Static<typeof UsersAuthConnectStartParamsSchema>;
export type UsersAuthConnectStartResult = Static<typeof UsersAuthConnectStartResultSchema>;
export type UsersAuthConnectAnswerParams = Static<typeof UsersAuthConnectAnswerParamsSchema>;
export type UsersAuthConnectCatalogParams = Static<typeof UsersAuthConnectCatalogParamsSchema>;
export type UsersAuthConnectCatalogResult = Static<typeof UsersAuthConnectCatalogResultSchema>;
export type UsersAuthConnectStatusParams = Static<typeof UsersAuthConnectStatusParamsSchema>;
export type UsersAuthConnectCancelParams = Static<typeof UsersAuthConnectCancelParamsSchema>;
export type UsersAuthConnectStatusResult = Static<typeof UsersAuthConnectStatusResultSchema>;
export type UsersAuthConnectResult = Static<typeof UsersAuthConnectResultSchema>;
export type UsersListAuthLinksParams = Static<typeof UsersListAuthLinksParamsSchema>;
export type UsersListAuthLinksResult = Static<typeof UsersListAuthLinksResultSchema>;
export type UsersLinkAuthProfileParams = Static<typeof UsersLinkAuthProfileParamsSchema>;
export type UsersLinkAuthProfileResult = Static<typeof UsersLinkAuthProfileResultSchema>;
export type UsersUnlinkAuthProfileParams = Static<typeof UsersUnlinkAuthProfileParamsSchema>;
export type UsersUnlinkAuthProfileResult = Static<typeof UsersUnlinkAuthProfileResultSchema>;
export type UsersPrefsGetParams = Static<typeof UsersPrefsGetParamsSchema>;
export type UsersPrefsGetResult = Static<typeof UsersPrefsGetResultSchema>;
export type UsersPrefsSetParams = Static<typeof UsersPrefsSetParamsSchema>;
export type UsersPrefsSetResult = Static<typeof UsersPrefsSetResultSchema>;
export type UsersPrefsChangedEvent = Static<typeof UsersPrefsChangedEventSchema>;

export const PersonalGitHubGenerationSchema = Type.String({ format: "uuid", maxLength: 36 });
export const PersonalGitHubAccountSchema = closedObject({
  accountId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  login: Type.String({
    minLength: 1,
    maxLength: 39,
    pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$",
  }),
});
export const UsersGitHubAuthorizeStartParamsSchema = closedObject({});
export const UsersGitHubAuthorizeStartResultSchema = closedObject({
  requestId: PersonalGitHubGenerationSchema,
  userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
  verificationUri: Type.Literal("https://github.com/login/device"),
  expiresInMs: Type.Integer({ minimum: 0, maximum: 900000 }),
  pollAfterMs: Type.Integer({ minimum: 1, maximum: 60000 }),
});
export const UsersGitHubAuthorizePollParamsSchema = closedObject({
  requestId: PersonalGitHubGenerationSchema,
});
export const UsersGitHubAuthorizeCancelParamsSchema = closedObject({
  requestId: PersonalGitHubGenerationSchema,
});
export const UsersGitHubAuthorizeCancelResultSchema = closedObject({ cancelled: Type.Boolean() });
export const UsersGitHubDisconnectParamsSchema = closedObject({});
export const UsersGitHubPublishingPreferenceParamsSchema = closedObject({
  allowConversationalPublishing: Type.Boolean(),
});
export const UsersGitHubDisconnectResultSchema = closedObject({ disconnected: Type.Literal(true) });
export const PersonalGitHubStatusSchema = closedObject({
  allowConversationalPublishing: Type.Optional(Type.Boolean()),
  stale: Type.Optional(Type.Boolean()),
  state: Type.Union([
    Type.Literal("connected"),
    Type.Literal("disconnected"),
    Type.Literal("unavailable"),
  ]),
  generation: Type.Union([PersonalGitHubGenerationSchema, Type.Null()]),
  account: Type.Union([PersonalGitHubAccountSchema, Type.Null()]),
  accessExpiresAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  refreshState: Type.Union([
    Type.Literal("available"),
    Type.Literal("refreshing"),
    Type.Literal("expired"),
    Type.Literal("failed"),
    Type.Literal("not_applicable"),
  ]),
  pending: Type.Union([UsersGitHubAuthorizeStartResultSchema, Type.Null()]),
});
export const UsersGitHubStatusParamsSchema = closedObject({});
export const UsersGitHubStatusResultSchema = closedObject({
  personal: PersonalGitHubStatusSchema,
  system: GitHubIdentityFactsSchema,
});
export const UsersGitHubAuthorizePollResultSchema = Type.Union([
  ToolsGitHubAuthorizePendingResultSchema,
  ToolsGitHubAuthorizeSlowDownResultSchema,
  ToolsGitHubAuthorizeAccessDeniedResultSchema,
  ToolsGitHubAuthorizeExpiredResultSchema,
  ToolsGitHubAuthorizeIncorrectDeviceCodeResultSchema,
  ToolsGitHubAuthorizeNetworkErrorResultSchema,
  ToolsGitHubAuthorizeFailedResultSchema,
  closedObject({ status: Type.Literal("success"), personal: PersonalGitHubStatusSchema }),
]);
export type PersonalGitHubStatus = Static<typeof PersonalGitHubStatusSchema>;
export type UsersGitHubStatusResult = Static<typeof UsersGitHubStatusResultSchema>;
export type UsersGitHubAuthorizeStartResult = Static<typeof UsersGitHubAuthorizeStartResultSchema>;
export type UsersGitHubAuthorizePollResult = Static<typeof UsersGitHubAuthorizePollResultSchema>;

// Self-service proof never accepts a target profile or a claimed provider user ID.
const ChannelIdentityTarget = {
  channelId: Type.String({ minLength: 1, maxLength: 64 }),
  accountId: Type.String({ minLength: 1, maxLength: 128 }),
};
export const UsersChannelIdentityParamsSchema = Type.Union([
  // Without a channel, status covers every configured channel.
  closedObject({
    action: Type.Literal("status"),
    channelId: Type.Optional(ChannelIdentityTarget.channelId),
  }),
  closedObject({
    action: Type.Literal("start"),
    ...ChannelIdentityTarget,
    browserNonce: Type.String({
      pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$",
    }),
  }),
  closedObject({
    action: Type.Literal("poll"),
    ...ChannelIdentityTarget,
    requestId: NonEmptyString,
  }),
  closedObject({
    action: Type.Literal("cancel"),
    ...ChannelIdentityTarget,
    requestId: NonEmptyString,
  }),
  closedObject({ action: Type.Literal("disconnect"), ...ChannelIdentityTarget }),
  // A short-lived code the member sends to the bot in a direct message.
  closedObject({ action: Type.Literal("code"), ...ChannelIdentityTarget }),
]);
export const UsersChannelIdentityResultSchema = closedObject({
  status: Type.Union([
    Type.Literal("ready"),
    Type.Literal("pending"),
    Type.Literal("linked"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
  ]),
  accounts: Type.Optional(
    Type.Array(
      closedObject({
        channelId: NonEmptyString,
        label: NonEmptyString,
        accountId: NonEmptyString,
        available: Type.Boolean(),
        senderIds: Type.Array(NonEmptyString),
        /** Linked senders notifications cannot reach, with the reason shown to the person. */
        unreachable: Type.Optional(
          Type.Array(closedObject({ senderId: NonEmptyString, reason: NonEmptyString })),
        ),
      }),
    ),
  ),
  requestId: Type.Optional(NonEmptyString),
  authorizationUrl: Type.Optional(NonEmptyString),
  code: Type.Optional(NonEmptyString),
  expiresAt: Type.Optional(Type.Integer({ minimum: 0 })),
  message: Type.Optional(NonEmptyString),
});
export type UsersChannelIdentityParams = Static<typeof UsersChannelIdentityParamsSchema>;
export type UsersChannelIdentityResult = Static<typeof UsersChannelIdentityResultSchema>;
