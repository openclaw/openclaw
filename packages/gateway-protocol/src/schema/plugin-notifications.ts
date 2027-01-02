import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { MentionPluginPageSchema } from "./human-mentions.js";

export const PLUGIN_NOTIFICATION_LIST_MAX_ITEMS = 200;
export const PLUGIN_NOTIFICATION_TITLE_MAX_LENGTH = 120;
export const PLUGIN_NOTIFICATION_BODY_MAX_LENGTH = 280;

const PluginNotificationIdSchema = Type.String({ minLength: 1, maxLength: 256 });
const PluginNotificationTimestampSchema = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});

export const PluginNotificationKindSchema = Type.String({ enum: ["action", "info"] });

export const PluginNotificationItemSchema = closedObject({
  id: PluginNotificationIdSchema,
  pluginName: Type.String({ minLength: 1, maxLength: 128 }),
  kind: PluginNotificationKindSchema,
  title: Type.String({ minLength: 1, maxLength: PLUGIN_NOTIFICATION_TITLE_MAX_LENGTH }),
  body: Type.Optional(
    Type.String({ minLength: 1, maxLength: PLUGIN_NOTIFICATION_BODY_MAX_LENGTH }),
  ),
  page: MentionPluginPageSchema,
  sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  agentId: Type.Optional(PluginNotificationIdSchema),
  alertedAt: PluginNotificationTimestampSchema,
  expiresAt: Type.Optional(PluginNotificationTimestampSchema),
});

const PluginNotificationVersionProperties = {
  gatewayInstanceId: PluginNotificationIdSchema,
  revision: PluginNotificationTimestampSchema,
};

export const PluginNotificationsListParamsSchema = closedObject({});
export const PluginNotificationsListResultSchema = closedObject({
  ...PluginNotificationVersionProperties,
  items: Type.Array(PluginNotificationItemSchema, {
    maxItems: PLUGIN_NOTIFICATION_LIST_MAX_ITEMS,
  }),
  mutedPlugins: Type.Array(
    closedObject({
      id: PluginNotificationIdSchema,
      name: Type.String({ minLength: 1, maxLength: 256 }),
    }),
  ),
});
export const PluginNotificationsDismissParamsSchema = closedObject({
  ids: Type.Array(PluginNotificationIdSchema, {
    maxItems: PLUGIN_NOTIFICATION_LIST_MAX_ITEMS,
    uniqueItems: true,
  }),
});
export const PluginNotificationsMuteParamsSchema = closedObject({
  pluginId: PluginNotificationIdSchema,
  muted: Type.Boolean(),
});
export const PluginNotificationsChangedEventSchema = closedObject(
  PluginNotificationVersionProperties,
);

export type PluginNotificationItem = Static<typeof PluginNotificationItemSchema>;
export type PluginNotificationsListParams = Static<typeof PluginNotificationsListParamsSchema>;
export type PluginNotificationsListResult = Static<typeof PluginNotificationsListResultSchema>;
export type PluginNotificationsDismissParams = Static<
  typeof PluginNotificationsDismissParamsSchema
>;
export type PluginNotificationsMuteParams = Static<typeof PluginNotificationsMuteParamsSchema>;
export type PluginNotificationsChangedEvent = Static<typeof PluginNotificationsChangedEventSchema>;
