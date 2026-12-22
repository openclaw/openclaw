import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import {
  ChannelDeliveryStreamingConfigSchema,
  ContextVisibilityModeSchema,
  DmPolicySchema,
  GroupPolicySchema,
  ReplyToModeSchema,
  TtsConfigSchema,
  buildGroupEntrySchema,
  buildMultiAccountChannelSchema,
} from "openclaw/plugin-sdk/channel-config-schema";
import { buildSecretInputSchema, hasConfiguredSecretInput } from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";
import { FEISHU_EXTERNAL_KEY_PATTERN } from "./external-keys.js";
import { DEFAULT_FEISHU_WEBHOOK_PATH, normalizeFeishuWebhookPath } from "./webhook-path.js";
export { z };

const ChannelActionsSchema = z
  .object({
    reactions: z.boolean().optional(),
    sticker: z.boolean().optional(),
  })
  .strict()
  .optional();

const MAX_STICKER_SETS = 32;
const MAX_STICKERS_PER_SET = 256;

function canonicalTextPattern(maxLength: number): RegExp {
  return new RegExp(`^(?!\\s)(?![\\s\\S]*\\s$)[^\\p{Cs}]{1,${maxLength}}$`, "u");
}

const FeishuStickerSetSchema = z
  .record(
    z.string().regex(FEISHU_EXTERNAL_KEY_PATTERN),
    z
      .array(z.string().regex(canonicalTextPattern(64)))
      .min(1)
      .max(8),
  )
  .refine((set) => Object.keys(set).length <= MAX_STICKERS_PER_SET, {
    message: `At most ${MAX_STICKERS_PER_SET} stickers per bot set are allowed`,
  })
  .meta({ maxProperties: MAX_STICKERS_PER_SET });

const FeishuStickerSetsSchema = z
  .record(z.string().regex(canonicalTextPattern(128)), FeishuStickerSetSchema)
  .refine((sets) => Object.keys(sets).length <= MAX_STICKER_SETS, {
    message: `At most ${MAX_STICKER_SETS} bot sticker sets are allowed`,
  })
  .meta({ maxProperties: MAX_STICKER_SETS });

const FeishuGroupPolicySchema = z.union([
  GroupPolicySchema,
  z.literal("allowall").transform(() => "open" as const),
]);
export const FeishuDomainSchema = z.union([
  z.enum(["feishu", "lark"]),
  z
    .string()
    .regex(/^[Hh][Tt][Tt][Pp][Ss]:\/\//)
    .url(),
]);
const FeishuConnectionModeSchema = z.enum(["websocket", "webhook"]);
const FeishuWebhookPathSchema = z
  .string()
  .refine((value) => normalizeFeishuWebhookPath(value) === value, {
    message:
      'webhookPath must be a normalized HTTP request path; run "openclaw doctor --fix" to repair it',
  });
const TtsOverrideSchema = z
  .object({
    auto: TtsConfigSchema.unwrap().shape.auto,
    enabled: z.boolean().optional(),
    mode: z.enum(["final", "all"]).optional(),
    provider: z.string().optional(),
    persona: z.string().optional(),
    personas: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    summaryModel: z.string().optional(),
    modelOverrides: z.record(z.string(), z.unknown()).optional(),
    providers: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    prefsPath: z.string().optional(),
    maxTextLength: z.number().int().min(1).optional(),
    timeoutMs: z.number().int().min(1000).max(120000).optional(),
  })
  .strict()
  .optional();

const ToolPolicySchema = z
  .object({
    allow: z.array(z.string()).optional(),
    deny: z.array(z.string()).optional(),
  })
  .strict()
  .optional();

const DmConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    systemPrompt: z.string().optional(),
  })
  .strict()
  .optional();

const MarkdownConfigSchema = z
  .object({
    mode: z.enum(["native", "escape", "strip"]).optional(),
    tableMode: z.enum(["native", "ascii", "simple"]).optional(),
  })
  .strict()
  .optional();

const RenderModeSchema = z.enum(["auto", "raw", "card"]).optional();

const FeishuStreamingSchema = z
  .object({
    mode: z.enum(["off", "partial"]).optional(),
    ...ChannelDeliveryStreamingConfigSchema.shape,
  })
  .strict()
  .optional();

const ChannelHeartbeatVisibilitySchema = z
  .object({
    visibility: z.enum(["visible", "hidden"]).optional(),
    intervalMs: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

export const DynamicAgentCreationSchema = z
  .object({
    enabled: z.boolean().optional(),
    workspaceTemplate: z.string().optional(),
    agentDirTemplate: z.string().optional(),
    maxAgents: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

export const FeishuToolsConfigSchema = z
  .object({
    doc: z.boolean().optional(),
    chat: z.boolean().optional(),
    wiki: z.boolean().optional(),
    drive: z.boolean().optional(),
    perm: z.boolean().optional(),
    scopes: z.boolean().optional(),
    bitable: z.boolean().optional(),
  })
  .strict()
  .optional();

const GroupSessionScopeSchema = z
  .enum(["group", "group_sender", "group_topic", "group_topic_sender"])
  .optional();

/**
 * @deprecated Use groupSessionScope instead.
 *
 * Topic session isolation mode for group chats.
 * - "disabled" (default): All messages in a group share one session
 * - "enabled": Messages in different topics get separate sessions
 *
 * Topic routing uses Feishu topic-group `thread_id` when the event identifies a
 * native topic group, and keeps `root_id` precedence for normal groups so
 * reply-created threads stay on the initiating message session.
 */
const TopicSessionModeSchema = z.enum(["disabled", "enabled"]).optional();
const ReactionNotificationModeSchema = z.enum(["off", "own", "all"]).optional();

const ReplyInThreadSchema = z.enum(["disabled", "enabled"]).optional();
const RequireMentionInBotThreadsSchema = z
  .boolean()
  .optional()
  .describe(
    "Require mentions in threads started by this bot. False permits unmentioned messages; true requires a mention. Omit to preserve existing mention behavior.",
  );

const FeishuGroupSchema = buildGroupEntrySchema({
  tools: ToolPolicySchema,
  requireMentionInBotThreads: RequireMentionInBotThreadsSchema,
  groupSessionScope: GroupSessionScopeSchema,
  topicSessionMode: TopicSessionModeSchema,
  replyInThread: ReplyInThreadSchema,
}).omit({ toolsBySender: true });

const FeishuSharedConfigShape = {
  legacyWebhook: z
    .object({ port: z.number().int().min(1).max(65535), host: z.string().optional() })
    .strict()
    .or(z.literal(false))
    .optional(),
  capabilities: z.array(z.string()).optional(),
  markdown: MarkdownConfigSchema,
  configWrites: z.boolean().optional(),
  contextVisibility: ContextVisibilityModeSchema.optional(),
  replyToMode: ReplyToModeSchema.optional(),
  responsePrefix: z.string().optional(),
  dmPolicy: DmPolicySchema.optional(),
  allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  groupPolicy: FeishuGroupPolicySchema.optional(),
  groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  groupSenderAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
  requireMention: z.boolean().optional(),
  requireMentionInBotThreads: RequireMentionInBotThreadsSchema,
  groups: z.record(z.string(), FeishuGroupSchema.optional()).optional(),
  historyLimit: z.number().int().min(0).optional(),
  dmHistoryLimit: z.number().int().min(0).optional(),
  dms: z.record(z.string(), DmConfigSchema).optional(),
  textChunkLimit: z.number().int().positive().optional(),
  mediaMaxMb: z.number().positive().optional(),
  httpTimeoutMs: z.number().int().positive().max(300_000).optional(),
  heartbeatVisibility: ChannelHeartbeatVisibilitySchema,
  renderMode: RenderModeSchema,
  streaming: FeishuStreamingSchema,
  tools: FeishuToolsConfigSchema,
  actions: ChannelActionsSchema,
  replyInThread: ReplyInThreadSchema,
  reactionNotifications: ReactionNotificationModeSchema,
  // Feishu emoji_type name such as "OK" or "THUMBSUP"; "" disables acknowledgments.
  ackReaction: z
    .string()
    .regex(/^[A-Za-z0-9_]*$/, "Use a Feishu emoji_type name such as OK, or an empty string")
    .optional(),
  typingIndicator: z.boolean().optional(),
  resolveSenderNames: z.boolean().optional(),
  allowBots: z.boolean().optional(),
  vcAutoJoin: z.boolean().optional(),
  tts: TtsOverrideSchema,
};

export const FeishuAccountConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    name: z.string().optional(),
    appId: z.string().optional(),
    appSecret: buildSecretInputSchema().optional(),
    encryptKey: buildSecretInputSchema().optional(),
    verificationToken: buildSecretInputSchema().optional(),
    domain: FeishuDomainSchema.optional(),
    connectionMode: FeishuConnectionModeSchema.optional(),
    webhookPath: FeishuWebhookPathSchema.optional(),
    ...FeishuSharedConfigShape,
    groupSessionScope: GroupSessionScopeSchema,
    topicSessionMode: TopicSessionModeSchema,
  })
  .strict();

const FeishuConfigSchemaBase = z
  .object({
    enabled: z.boolean().optional(),
    defaultAccount: z.string().optional(),
    stickerSets: FeishuStickerSetsSchema.optional(),
    appId: z.string().optional(),
    appSecret: buildSecretInputSchema().optional(),
    encryptKey: buildSecretInputSchema().optional(),
    verificationToken: buildSecretInputSchema().optional(),
    domain: FeishuDomainSchema.optional().default("feishu"),
    connectionMode: FeishuConnectionModeSchema.optional().default("websocket"),
    webhookPath: FeishuWebhookPathSchema.optional().default(DEFAULT_FEISHU_WEBHOOK_PATH),
    ...FeishuSharedConfigShape,
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    reactionNotifications: ReactionNotificationModeSchema.optional().default("own"),
    groupPolicy: FeishuGroupPolicySchema.optional().default("allowlist"),
    requireMention: z.boolean().optional(),
    groupSessionScope: GroupSessionScopeSchema,
    topicSessionMode: TopicSessionModeSchema,
    dynamicAgentCreation: DynamicAgentCreationSchema,
    typingIndicator: z.boolean().optional().default(true),
    resolveSenderNames: z.boolean().optional().default(true),
  })
  .strict();

export const FeishuConfigSchema = buildMultiAccountChannelSchema(FeishuConfigSchemaBase, {
  accountSchema: FeishuAccountConfigSchema,
  optionalAccount: true,
}).superRefine((value, ctx) => {
  const defaultAccount = value.defaultAccount?.trim();
  if (defaultAccount && value.accounts && Object.keys(value.accounts).length > 0) {
    const normalizedDefaultAccount = normalizeAccountId(defaultAccount);
    if (!Object.hasOwn(value.accounts, normalizedDefaultAccount)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["defaultAccount"],
        message: `channels.feishu.defaultAccount="${defaultAccount}" does not match a configured account key`,
      });
    }
  }

  const defaultConnectionMode = value.connectionMode ?? "websocket";
  const defaultVerificationTokenConfigured = hasConfiguredSecretInput(value.verificationToken);
  const defaultEncryptKeyConfigured = hasConfiguredSecretInput(value.encryptKey);
  if (defaultConnectionMode === "webhook") {
    if (!defaultVerificationTokenConfigured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verificationToken"],
        message:
          'channels.feishu.connectionMode="webhook" requires channels.feishu.verificationToken',
      });
    }
    if (!defaultEncryptKeyConfigured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["encryptKey"],
        message: 'channels.feishu.connectionMode="webhook" requires channels.feishu.encryptKey',
      });
    }
  }

  for (const [accountId, account] of Object.entries(value.accounts ?? {})) {
    if (!account) {
      continue;
    }
    const accountConnectionMode = account.connectionMode ?? defaultConnectionMode;
    if (accountConnectionMode !== "webhook") {
      continue;
    }
    const accountVerificationTokenConfigured =
      hasConfiguredSecretInput(account.verificationToken) || defaultVerificationTokenConfigured;
    const accountEncryptKeyConfigured =
      hasConfiguredSecretInput(account.encryptKey) || defaultEncryptKeyConfigured;
    if (!accountVerificationTokenConfigured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["accounts", accountId, "verificationToken"],
        message:
          `channels.feishu.accounts.${accountId}.connectionMode="webhook" requires ` +
          "a verificationToken (account-level or top-level)",
      });
    }
    if (!accountEncryptKeyConfigured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["accounts", accountId, "encryptKey"],
        message:
          `channels.feishu.accounts.${accountId}.connectionMode="webhook" requires ` +
          "an encryptKey (account-level or top-level)",
      });
    }
  }

  if (value.dmPolicy === "open") {
    const allowFrom = value.allowFrom ?? [];
    const hasWildcard = allowFrom.some((entry) => String(entry).trim() === "*");
    if (!hasWildcard) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allowFrom"],
        message:
          'channels.feishu.dmPolicy="open" requires channels.feishu.allowFrom to include "*"',
      });
    }
  }
});
