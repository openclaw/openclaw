import { Type, type TSchema } from "typebox";
import { CHANNEL_MESSAGE_ACTION_NAMES } from "../../channels/plugins/message-action-names.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { POLL_CREATION_PARAM_DEFS, SHARED_POLL_CREATION_PARAM_NAMES } from "../../poll-params.js";
import { createCachedToolSchema } from "../schema/cached-schema.js";
import {
  channelTargetSchema,
  channelTargetsSchema,
  optionalPositiveIntegerSchema,
  stringEnum,
} from "../schema/typebox.js";
import { gatewayCallOptionSchemaProperties } from "./gateway-schema.js";
type MessageToolSchemaOptions = {
  clawHub?: "cards" | "links";
  includePresentation: boolean;
  includeDeliveryPin: boolean;
  includeBestEffort: boolean;
  extraProperties?: Record<string, TSchema>;
};

const MESSAGE_TOOL_SEND_TEXT_DESCRIPTION =
  "Send text, or provide media, attachments, or presentation instead.";

function optionalStringSchema(description?: string) {
  return Type.Optional(Type.String(description === undefined ? undefined : { description }));
}

function optionalBooleanSchema(description?: string) {
  return Type.Optional(Type.Boolean(description === undefined ? undefined : { description }));
}

function buildRoutingSchema(options: { includeTeamId?: boolean }) {
  const props: Record<string, TSchema> = {
    channel: optionalStringSchema(),
    target: Type.Optional(channelTargetSchema()),
    accountId: optionalStringSchema(),
    dryRun: optionalBooleanSchema(),
  };
  if (options.includeTeamId) {
    props.teamId = optionalStringSchema(
      "Team or workspace ID for channel-create, channel-info, channel-list, or conversation-open.",
    );
  }
  return props;
}

const presentationCommandActionSchema = Type.Object({
  type: Type.Literal("command"),
  command: Type.String(),
});

const presentationCallbackActionSchema = Type.Object({
  type: Type.Literal("callback"),
  value: Type.String(),
});

const presentationCommandOrCallbackActionSchema = Type.Union([
  presentationCommandActionSchema,
  presentationCallbackActionSchema,
]);

const presentationButtonActionSchema = Type.Union([
  presentationCommandActionSchema,
  presentationCallbackActionSchema,
  Type.Object({
    type: Type.Literal("url"),
    url: Type.String(),
  }),
  Type.Object({
    type: Type.Literal("web-app"),
    url: Type.String(),
    widgetId: optionalStringSchema(),
  }),
  Type.Object({
    type: Type.Literal("web-app"),
    url: optionalStringSchema(),
    widgetId: Type.String(),
  }),
]);

const presentationOptionSchema = Type.Object({
  label: Type.String(),
  action: Type.Optional(presentationCommandOrCallbackActionSchema),
  value: optionalStringSchema(),
});

const presentationButtonSchema = Type.Object({
  label: Type.String(),
  action: Type.Optional(presentationButtonActionSchema),
  value: optionalStringSchema(),
  url: optionalStringSchema(),
  webApp: Type.Optional(Type.Object({ url: Type.String() })),
  web_app: Type.Optional(Type.Object({ url: Type.String() })),
  disabled: optionalBooleanSchema(),
  reusable: optionalBooleanSchema(),
  style: Type.Optional(stringEnum(["primary", "secondary", "success", "danger"])),
});

const presentationChartSegmentSchema = Type.Object({
  label: Type.String(),
  value: Type.Number(),
});

const presentationChartSeriesSchema = Type.Object({
  name: Type.String(),
  values: Type.Array(Type.Number(), { minItems: 1 }),
});

const presentationBlockSchema = Type.Object({
  type: stringEnum(["text", "context", "divider", "buttons", "select", "chart", "table"]),
  text: optionalStringSchema(),
  buttons: Type.Optional(Type.Array(presentationButtonSchema)),
  placeholder: optionalStringSchema(),
  options: Type.Optional(Type.Array(presentationOptionSchema)),
  chartType: Type.Optional(stringEnum(["pie", "bar", "area", "line"])),
  title: optionalStringSchema(),
  segments: Type.Optional(Type.Array(presentationChartSegmentSchema, { minItems: 1 })),
  categories: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
  series: Type.Optional(Type.Array(presentationChartSeriesSchema, { minItems: 1 })),
  xLabel: optionalStringSchema(),
  yLabel: optionalStringSchema(),
  caption: optionalStringSchema(),
  headers: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
  rows: Type.Optional(
    Type.Array(
      Type.Array(Type.Unsafe<string | number>({ type: ["string", "number"] }), { minItems: 1 }),
      { minItems: 1 },
    ),
  ),
  rowHeaderColumnIndex: Type.Optional(Type.Integer({ minimum: 0 })),
});

const presentationMessageSchema = Type.Object(
  {
    title: optionalStringSchema(),
    tone: Type.Optional(stringEnum(["info", "success", "warning", "danger", "neutral"])),
    blocks: Type.Array(presentationBlockSchema),
  },
  {
    description: "Rich text/chart/table/button/select/context; unsupported degrades to text.",
  },
);

function buildSendSchema(options: MessageToolSchemaOptions) {
  const props: Record<string, TSchema> = {
    message: optionalStringSchema(MESSAGE_TOOL_SEND_TEXT_DESCRIPTION),
    media: optionalStringSchema("Media URL/path. data: use buffer."),
    filename: optionalStringSchema(),
    buffer: optionalStringSchema("Base64/data-URL attachment."),
    contentType: optionalStringSchema(),
    mimeType: optionalStringSchema(),
    caption: optionalStringSchema(),
    attachments: Type.Optional(
      Type.Array(
        Type.Object({
          type: Type.Optional(stringEnum(["image", "audio", "video", "file"])),
          media: optionalStringSchema(),
          name: optionalStringSchema(),
          mimeType: optionalStringSchema(),
        }),
        {
          description: "Attachments use media.",
        },
      ),
    ),
    replyTo: optionalStringSchema(),
    threadId: optionalStringSchema(),
    asVoice: optionalBooleanSchema("Send audio as a voice note; combines with voiceText."),
    voiceText: optionalStringSchema("Text to synthesize; message remains visible."),
    voiceProvider: optionalStringSchema("Per-send speech provider override."),
    voiceId: optionalStringSchema("Per-send speech voice override."),
    silent: optionalBooleanSchema(),
    forceDocument: optionalBooleanSchema("Send uncompressed as a document."),
    asDocument: optionalBooleanSchema("Alias for forceDocument."),
    run: optionalBooleanSchema(
      "Text sends to another existing conversation: run it with this text; post the answer there. Needs sessions_send.",
    ),
  };
  if (options.clawHub) {
    props.clawhub = Type.Optional(
      Type.Object(
        {
          query: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 160,
            }),
          ),
          kind: Type.Optional(stringEnum(["app", "plugin", "skill"])),
          plugin: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 214,
            }),
          ),
          skill: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 256,
            }),
          ),
        },
        {
          additionalProperties: false,
          description: `ClawHub ${
            options.clawHub === "cards" ? "cards in current chat" : "Control UI links"
          }; user installs. Use one: query (app name for kind:app, else capability), plugin (e.g. @scope/name), skill (e.g. @owner/slug). Exact refs: no search or query/kind. No kind: search plugins, then skills.`,
        },
      ),
    );
  }
  if (options.includePresentation) {
    props.presentation = Type.Optional(presentationMessageSchema);
  }
  if (options.includeBestEffort) {
    props.bestEffort = optionalBooleanSchema(
      "Ordinary reply omit/true; false only requiring durable delivery.",
    );
  }
  if (options.includeDeliveryPin) {
    props.delivery = Type.Optional(
      Type.Object(
        {
          pin: Type.Optional(
            Type.Union([
              Type.Boolean(),
              Type.Object({
                enabled: Type.Boolean(),
                notify: optionalBooleanSchema(),
                required: optionalBooleanSchema(),
              }),
            ]),
          ),
        },
        {
          description: "Delivery prefs; pin when supported.",
        },
      ),
    );
  }
  return props;
}

const POLL_SCHEMA_BUILDERS = {
  string: optionalStringSchema,
  stringArray: () => Type.Optional(Type.Array(Type.String())),
  positiveInteger: optionalPositiveIntegerSchema,
  boolean: optionalBooleanSchema,
};

// Scoped groups merge into one flat object, so a key contributed by two groups keeps only
// the last description. `emoji` belongs to reactions; dice carries its own key instead, or
// enabling dice would silently retitle the reaction parameter wherever both are in scope.
function buildDiceSchema() {
  return {
    diceEmoji: Type.Optional(
      Type.String({
        description:
          "Dice face: \u{1F3B2} \u{1F3AF} \u{1F3C0} \u{26BD} \u{1F3B3} \u{1F3B0} (default \u{1F3B2}). The platform rolls the outcome and returns it; it cannot be requested.",
      }),
    ),
  };
}

function buildPollSchema() {
  const props: Record<string, TSchema> = {
    pollId: optionalStringSchema(),
    pollOptionId: optionalStringSchema("Poll answer id."),
    pollOptionIds: Type.Optional(
      Type.Array(
        Type.String({
          description: "Poll answer ids for multiselect.",
        }),
      ),
    ),
    pollOptionIndex: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "1-based poll option number.",
      }),
    ),
    pollOptionIndexes: Type.Optional(
      Type.Array(
        Type.Integer({
          minimum: 1,
          description: "1-based poll option numbers for multiselect.",
        }),
      ),
    ),
  };
  for (const name of SHARED_POLL_CREATION_PARAM_NAMES) {
    const def = POLL_CREATION_PARAM_DEFS[name];
    if (!def) {
      continue;
    }
    props[name] = POLL_SCHEMA_BUILDERS[def.kind]();
  }
  return props;
}

const CONVERSATION_ID_ACTIONS: readonly ChannelMessageActionName[] = [
  "search",
  "thread-list",
  "thread-create",
  "thread-reply",
  "channel-info",
  "channel-list",
  "channel-create",
  "channel-edit",
  "channel-delete",
  "channel-move",
  "category-create",
  "category-edit",
  "category-delete",
  "topic-create",
  "topic-edit",
  "permissions",
  "member-info",
  "role-info",
  "role-add",
  "role-remove",
  "addParticipant",
  "removeParticipant",
  "renameGroup",
  "setGroupIcon",
  "leaveGroup",
  "event-create",
  "event-list",
  "timeout",
  "kick",
  "ban",
  "emoji-list",
  "emoji-upload",
  "sticker-upload",
  "voice-status",
  "download-file",
];

const MESSAGE_SCHEMA_GROUPS: ReadonlyArray<{
  build: () => Record<string, TSchema>;
  actions: readonly ChannelMessageActionName[];
}> = [
  {
    build: () => ({ targets: Type.Optional(channelTargetsSchema()) }),
    actions: ["broadcast"],
  },
  {
    build: () => ({
      messageId: optionalStringSchema(
        "Target read/react/edit/delete/pin/unpin id; reactions default current inbound.",
      ),
      message_id: optionalStringSchema(),
      emoji: optionalStringSchema("Unicode emoji; channels may also support custom emoji."),
      remove: optionalBooleanSchema(),
      trackToolCalls: optionalBooleanSchema(
        "Use the reacted message for this turn's status reaction lifecycle.",
      ),
      track_tool_calls: optionalBooleanSchema(),
      groupId: optionalStringSchema(),
    }),
    actions: [
      "react",
      "reactions",
      "read",
      "edit",
      "delete",
      "unsend",
      "pin",
      "unpin",
      "reply",
      "thread-create",
    ],
  },
  {
    build: () => ({
      output: Type.Optional(
        Type.Literal("file", {
          description:
            "For read/channel-list: save the complete JSON result to a private file; return path and bytes instead of inline content.",
        }),
      ),
    }),
    actions: ["read", "channel-list"],
  },
  {
    build: () => ({
      limit: optionalPositiveIntegerSchema({ description: "Maximum number of results to return." }),
      pageSize: optionalPositiveIntegerSchema(),
      pageToken: optionalStringSchema(),
      before: optionalStringSchema(),
      after: optionalStringSchema(),
      around: optionalStringSchema(),
      fromMe: optionalBooleanSchema(),
      includeArchived: optionalBooleanSchema(),
    }),
    actions: [
      "read",
      "reactions",
      "search",
      "thread-list",
      "channel-list",
      "channel-info",
      "list-pins",
      "event-list",
      "sticker-search",
      "emoji-list",
    ],
  },
  {
    build: () => ({ query: optionalStringSchema() }),
    actions: ["search", "sticker-search", "channel-list"],
  },
  { build: buildPollSchema, actions: ["poll", "poll-vote"] },
  { build: buildDiceSchema, actions: ["dice"] },
  {
    build: () => ({
      channelId: optionalStringSchema("Channel id filter."),
      chatId: optionalStringSchema("Chat id for chat metadata."),
      channelIds: Type.Optional(Type.Array(Type.String({ description: "Channel id filter." }))),
    }),
    actions: CONVERSATION_ID_ACTIONS,
  },
  {
    build: () => ({
      memberId: optionalStringSchema(),
      userId: optionalStringSchema(
        "member-info/moderation/participant user id; member-info uses userId, not target.",
      ),
      authorId: optionalStringSchema(),
      participant: optionalStringSchema(),
      includeMembers: optionalBooleanSchema(),
      members: optionalBooleanSchema(),
      scope: optionalStringSchema(),
      kind: optionalStringSchema(),
    }),
    actions: CONVERSATION_ID_ACTIONS.filter(
      (action) => action !== "topic-create" && action !== "topic-edit" && action !== "emoji-list",
    ),
  },
  {
    build: () => ({
      fileId: optionalStringSchema(),
      stickerId: Type.Optional(Type.Array(Type.String())),
    }),
    actions: [
      "sticker",
      "sticker-search",
      "sticker-upload",
      "emoji-upload",
      "download-file",
      "upload-file",
    ],
  },
  {
    build: () => ({
      threadName: optionalStringSchema(),
      autoArchiveMin: optionalPositiveIntegerSchema(),
      appliedTags: Type.Optional(Type.Array(Type.String())),
    }),
    actions: ["thread-create", "thread-list", "thread-reply"],
  },
  {
    build: () => ({
      eventName: optionalStringSchema(),
      eventType: optionalStringSchema(),
      startTime: optionalStringSchema(),
      endTime: optionalStringSchema(),
      desc: optionalStringSchema(),
      location: optionalStringSchema(),
      image: optionalStringSchema("Event cover image URL/path."),
    }),
    actions: ["event-create", "event-list"],
  },
  {
    build: () => ({
      reason: optionalStringSchema(),
    }),
    actions: ["timeout", "kick", "ban", "delete", "unsend"],
  },
  {
    build: () => ({
      name: optionalStringSchema(),
      parentId: optionalStringSchema(),
      topic: optionalStringSchema(),
    }),
    actions: [
      "channel-create",
      "channel-edit",
      "channel-move",
      "category-create",
      "category-edit",
      "category-delete",
      "topic-create",
      "topic-edit",
      "renameGroup",
      "setGroupIcon",
    ],
  },
  {
    build: () => ({
      activityType: optionalStringSchema(
        "Activity type: playing, streaming, listening, watching, competing, custom.",
      ),
      activityName: optionalStringSchema("Activity name shown in sidebar; ignored for custom."),
      activityUrl: optionalStringSchema("Streaming URL; streaming type only."),
      activityState: optionalStringSchema("State text; custom type uses as status text."),
      status: optionalStringSchema("Bot status: online, dnd, idle, invisible."),
    }),
    actions: ["set-presence", "set-profile", "voice-status"],
  },
];

export function buildMessageToolSchemaFromActions(
  actions: readonly string[],
  options: MessageToolSchemaOptions,
) {
  return messageToolSchemas({ actions, options });
}

const messageToolSchemas = createCachedToolSchema({
  key: ({ actions, options }: { actions: readonly string[]; options: MessageToolSchemaOptions }) =>
    JSON.stringify([
      actions,
      options.clawHub ?? null,
      options.includePresentation,
      options.includeDeliveryPin,
      options.includeBestEffort,
      options.extraProperties ? Type.Object(options.extraProperties) : null,
    ]),
  build: ({ actions, options }) => buildMessageToolSchema(actions, options),
});

function buildMessageToolSchema(actions: readonly string[], options: MessageToolSchemaOptions) {
  const schemaOptions = {
    ...options,
    includeTeamId: actions.some(
      (action) =>
        action === "channel-info" ||
        action === "channel-list" ||
        action === "channel-create" ||
        action === "conversation-open",
    ),
  };
  const properties: Record<string, TSchema> = {
    ...buildRoutingSchema(schemaOptions),
    ...buildSendSchema(schemaOptions),
    ...gatewayCallOptionSchemaProperties(),
  };
  const activeActions = new Set(actions);
  for (const group of MESSAGE_SCHEMA_GROUPS) {
    if (group.actions.some((action) => activeActions.has(action))) {
      Object.assign(properties, group.build());
    }
  }
  return Type.Object({
    action: stringEnum(actions, {
      description: "Action; send needs a send payload, not another action's fields.",
    }),
    ...properties,
    ...schemaOptions.extraProperties,
    final: Type.Optional(
      Type.Boolean({
        description:
          "Source send: false=progress, true=complete. Defaults: solo=final; direct embedded with a non-message tool=progress. React: true=whole reply (if only asked to react, even to an older message, add no text), else false/omit. Confirmed final ends turn.",
      }),
    ),
  });
}

export const MessageToolSchema = buildMessageToolSchemaFromActions(CHANNEL_MESSAGE_ACTION_NAMES, {
  includePresentation: true,
  includeDeliveryPin: true,
  includeBestEffort: false,
});
