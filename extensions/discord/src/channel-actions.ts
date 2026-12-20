import {
  optionalNonNegativeIntegerSchema,
  optionalPositiveIntegerSchema,
} from "openclaw/plugin-sdk/channel-actions";
import type {
  ChannelMessageActionAdapter,
  ChannelMessageActionName,
  ChannelMessageToolSchemaContribution,
} from "openclaw/plugin-sdk/channel-contract";
import type { DiscordActionConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  asNonArrayRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractToolSend } from "openclaw/plugin-sdk/tool-send";
import { Type, type TSchema } from "typebox";
import { inspectDiscordAccount } from "./account-inspect.js";
import { createDiscordActionGate, listDiscordAccountIds } from "./accounts.js";
import { coerceDiscordComponentParam, readDiscordComponentSpec } from "./components.js";
import { withDiscordInboundEventDeliveryMetadata } from "./inbound-event-delivery.js";
import { matchesDiscordToolContextTarget, normalizeDiscordMessagingTarget } from "./normalize.js";
import { isTrustedRequesterGuildAdminAction } from "./trusted-requester-actions.js";

const localExecutionActions = new Set<ChannelMessageActionName>([
  "send",
  "poll",
  "upload-file",
  "thread-reply",
  "sticker",
  "emoji-upload",
  "sticker-upload",
  "event-create",
]);

const loadDiscordChannelActionsRuntime = createLazyRuntimeModule(
  () => import("./actions/handle-action.js"),
);

const discordActionGroups: ReadonlyArray<{
  gate: keyof DiscordActionConfig;
  actions: readonly ChannelMessageActionName[];
  defaultEnabled?: false;
}> = [
  { gate: "polls", actions: ["poll"] },
  { gate: "reactions", actions: ["react", "reactions", "emoji-list"] },
  { gate: "messages", actions: ["upload-file", "read", "edit", "delete"] },
  { gate: "pins", actions: ["pin", "unpin", "list-pins"] },
  { gate: "permissions", actions: ["permissions"] },
  { gate: "threads", actions: ["thread-create", "thread-list", "thread-reply"] },
  { gate: "search", actions: ["search"] },
  { gate: "stickers", actions: ["sticker"] },
  { gate: "memberInfo", actions: ["member-info"] },
  { gate: "roleInfo", actions: ["role-info"] },
  { gate: "emojiUploads", actions: ["emoji-upload"] },
  { gate: "stickerUploads", actions: ["sticker-upload"] },
  { gate: "roles", actions: ["role-add", "role-remove"], defaultEnabled: false },
  { gate: "channelInfo", actions: ["channel-info", "channel-list"] },
  {
    gate: "channels",
    actions: [
      "channel-create",
      "channel-edit",
      "channel-delete",
      "channel-move",
      "category-create",
      "category-edit",
      "category-delete",
    ],
  },
  { gate: "voiceStatus", actions: ["voice-status"] },
  { gate: "events", actions: ["event-list", "event-create"] },
  { gate: "moderation", actions: ["timeout", "kick", "ban"], defaultEnabled: false },
  { gate: "presence", actions: ["set-presence"], defaultEnabled: false },
];

const optionalStringSchema = (description?: string) =>
  Type.Optional(Type.String(description === undefined ? undefined : { description }));
const optionalBooleanSchema = (description?: string) =>
  Type.Optional(Type.Boolean(description === undefined ? undefined : { description }));
const actionFields = (
  actions: readonly ChannelMessageActionName[],
  properties: Record<string, TSchema>,
): ChannelMessageToolSchemaContribution => ({ actions, properties, visibility: "all-configured" });
const threadManagementActions: readonly ChannelMessageActionName[] = [
  "thread-archive",
  "thread-reopen",
];
const channelLayoutActions: readonly ChannelMessageActionName[] = [
  "channel-create",
  "channel-edit",
  "channel-move",
  "category-create",
  "category-edit",
  "category-delete",
];
const moderationActions: readonly ChannelMessageActionName[] = ["timeout", "kick", "ban"];

const discordActionFieldSchemas: readonly ChannelMessageToolSchemaContribution[] = [
  actionFields(["thread-create"], {
    autoArchiveMin: optionalPositiveIntegerSchema({
      description: "Discord inactivity period in minutes. Choose 60, 1440, 4320 or 10080.",
    }),
    appliedTags: Type.Optional(
      Type.Array(Type.String(), { description: "Discord forum tag IDs." }),
    ),
  }),
  actionFields(
    [
      "search",
      "thread-list",
      "thread-create",
      "thread-reply",
      "channel-info",
      "channel-list",
      "channel-delete",
      ...channelLayoutActions,
      "permissions",
      "member-info",
      "role-info",
      "role-add",
      "role-remove",
      "event-create",
      "event-list",
      ...moderationActions,
      "emoji-list",
      "emoji-upload",
      "sticker-upload",
      "voice-status",
    ],
    { guildId: optionalStringSchema() },
  ),
  actionFields(["role-add", "role-remove"], { roleId: optionalStringSchema() }),
  actionFields(["search"], { authorIds: Type.Optional(Type.Array(Type.String())) }),
  actionFields(["emoji-upload"], {
    emojiName: optionalStringSchema("Name for an uploaded custom emoji."),
    roleIds: Type.Optional(Type.Array(Type.String())),
  }),
  actionFields(["sticker-upload"], {
    stickerName: optionalStringSchema(),
    stickerDesc: optionalStringSchema(),
    stickerTags: optionalStringSchema(),
  }),
  actionFields(moderationActions, {
    deleteDays: optionalNonNegativeIntegerSchema({ maximum: 7 }),
    durationMin: optionalNonNegativeIntegerSchema(),
    until: optionalStringSchema(),
  }),
  actionFields(channelLayoutActions, {
    channelType: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "Numeric channel type; avoids schema type collision.",
      }),
    ),
    position: optionalNonNegativeIntegerSchema(),
    nsfw: optionalBooleanSchema(),
    rateLimitPerUser: optionalNonNegativeIntegerSchema(),
    categoryId: optionalStringSchema(),
    clearParent: optionalBooleanSchema("Clear parent/category when supported."),
  }),
];

export const discordMessageActions: ChannelMessageActionAdapter = {
  providerOwnedReadGates: true,
  readAuthorityActions: [
    "read",
    "search",
    "reactions",
    "list-pins",
    "thread-list",
    "channel-info",
    "permissions",
    "member-info",
    "role-info",
    "emoji-list",
    "channel-list",
    "voice-status",
    "event-list",
  ],
  writeAuthorityActions: ["channel-edit", "delete", "edit", "pin", "unpin"],
  resolveExecutionMode: ({ action }) => (localExecutionActions.has(action) ? "local" : "gateway"),
  describeMessageTool: ({ cfg, accountId }) => {
    const accounts = (accountId ? [accountId] : listDiscordAccountIds(cfg))
      .map((id) => inspectDiscordAccount({ cfg, accountId: id }))
      .filter((account) => account.enabled && account.configured);
    if (accounts.length === 0) {
      return {
        actions: [],
        capabilities: [],
        schema: null,
      };
    }
    const gates = accounts.map((account) =>
      createDiscordActionGate({ cfg, accountId: account.accountId }),
    );
    const actions = new Set<ChannelMessageActionName>(["send"]);
    for (const group of discordActionGroups) {
      if (gates.some((gate) => gate(group.gate, group.defaultEnabled ?? true))) {
        for (const action of group.actions) {
          actions.add(action);
        }
      }
    }
    if (gates.some((gate) => gate("threads") && gate("channels"))) {
      for (const action of threadManagementActions) {
        actions.add(action);
      }
    }
    const schema: ChannelMessageToolSchemaContribution[] = [];
    if (actions.has("react")) {
      schema.push({
        actions: ["react", "reactions"],
        properties: {
          emoji: Type.Optional(
            Type.String({
              description: `Unicode emoji or custom name:id (also <:name:id> / <a:name:id>).${actions.has("emoji-list") ? ' Use action:"emoji-list" for server emojis.' : ""}`,
            }),
          ),
        },
      });
    }
    schema.push({
      actions: ["send"],
      visibility: "all-configured",
      properties: {
        components: Type.Optional(
          Type.Object(
            {
              blocks: Type.Optional(
                Type.Array(Type.Unknown(), {
                  description:
                    "Discord Components V2 blocks such as text, buttons, selects, media, containers, and separators.",
                }),
              ),
              modal: Type.Optional(
                Type.Object(
                  {},
                  {
                    additionalProperties: true,
                    description: "Optional Discord modal triggered by generated components.",
                  },
                ),
              ),
            },
            {
              additionalProperties: true,
              description:
                "Discord Components V2 payload for send actions. Accepts the same object consumed by the Discord components adapter.",
            },
          ),
        ),
      },
    });
    if (actions.has("thread-list")) {
      const cursor =
        "For Discord thread-list, pass nextBefore from the previous page (thread ID for active threads or timestamp for public archives).";
      schema.push(
        actionFields(["thread-list"], {
          includeArchived: optionalBooleanSchema(
            "List public archives in a parent channel. Omit for active threads.",
          ),
          before: optionalStringSchema(
            actions.has("read") ? `For Discord read, use a message ID. ${cursor}` : cursor,
          ),
        }),
      );
    }
    for (const contribution of discordActionFieldSchemas) {
      if (contribution.actions?.some((action) => actions.has(action))) {
        schema.push(contribution);
      }
    }
    return {
      actions: Array.from(actions),
      capabilities: ["presentation"],
      schema,
    };
  },
  supportsAction: ({ action }) => action !== "poll",
  messageActionTargetAliases: {
    "thread-reply": {
      aliases: ["threadId"],
      deliveryTargetAliases: ["threadId"],
      resolveDeliveryTarget: ({ args }) => {
        if (
          normalizeOptionalString(args.target) ||
          normalizeOptionalString(args.to) ||
          normalizeOptionalString(args.channelId)
        ) {
          return undefined;
        }
        const threadId = normalizeOptionalString(args.threadId);
        return threadId ? normalizeDiscordMessagingTarget(`channel:${threadId}`) : undefined;
      },
      matchesCurrentConversation: ({ args, toolContext }) => {
        const threadId = normalizeOptionalString(args.threadId);
        const rawTarget =
          threadId !== undefined
            ? `channel:${threadId}`
            : (normalizeOptionalString(args.channelId) ??
              normalizeOptionalString(args.to) ??
              normalizeOptionalString(args.target));
        const target = rawTarget ? normalizeDiscordMessagingTarget(rawTarget) : undefined;
        return target ? matchesDiscordToolContextTarget({ target, toolContext }) : false;
      },
    },
  },
  requiresDirectOperatorOwner: (action) => threadManagementActions.includes(action),
  requiresTrustedRequesterSender: ({ action, toolContext }) =>
    Boolean(toolContext) && isTrustedRequesterGuildAdminAction(action),
  extractToolSend: ({ args }) => {
    const action = normalizeOptionalString(args.action) ?? "";
    if (action === "sendMessage") {
      return extractToolSend(args, "sendMessage");
    }
    if (action === "threadReply") {
      const channelId = normalizeOptionalString(args.channelId) ?? "";
      return channelId ? { to: `channel:${channelId}` } : null;
    }
    return null;
  },
  prepareSendPayload: ({ ctx, payload }) => {
    if (ctx.action !== "send") {
      return null;
    }
    const payloadWithDeliveryMetadata = withDiscordInboundEventDeliveryMetadata(payload, {
      sessionKey: ctx.sessionKey,
      inboundEventKind: ctx.inboundEventKind,
    });
    const rawComponents = coerceDiscordComponentParam(ctx.params.components);
    if (typeof rawComponents === "function") {
      return null;
    }
    const componentSpec =
      rawComponents && typeof rawComponents === "object" && !Array.isArray(rawComponents)
        ? readDiscordComponentSpec(rawComponents)
        : undefined;
    const nativeComponents = Array.isArray(rawComponents) ? rawComponents : undefined;
    const embeds = Array.isArray(ctx.params.embeds) ? ctx.params.embeds : undefined;
    if ((componentSpec || nativeComponents) && embeds?.length) {
      return null;
    }
    const filename = normalizeOptionalString(ctx.params.filename);
    if (!componentSpec && !nativeComponents && !embeds?.length && !filename) {
      return payloadWithDeliveryMetadata;
    }
    const discordData = asNonArrayRecord(payloadWithDeliveryMetadata.channelData?.discord);
    return {
      ...payloadWithDeliveryMetadata,
      channelData: {
        ...payloadWithDeliveryMetadata.channelData,
        discord: {
          ...discordData,
          ...(componentSpec ? { components: componentSpec } : {}),
          ...(nativeComponents ? { components: nativeComponents } : {}),
          ...(embeds?.length ? { embeds } : {}),
          ...(filename ? { filename } : {}),
        },
      },
    };
  },
  handleAction: async ({ channel: _channel, sessionKey, ...ctx }) =>
    (await loadDiscordChannelActionsRuntime()).handleDiscordMessageAction({
      ...ctx,
      ...(sessionKey ? { sessionKey } : {}),
    }),
};
