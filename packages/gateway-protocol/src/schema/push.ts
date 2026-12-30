import type { Static } from "typebox";
import { Type } from "typebox";
import type { SchemaContract } from "../schema-contract.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

const ApnsEnvironmentSchema = Type.String({ enum: ["sandbox", "production"] });

export const PushTestParamsSchema = closedObject({
  nodeId: NonEmptyString,
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  environment: Type.Optional(ApnsEnvironmentSchema),
});

export const PushTestResultSchema = closedObject({
  ok: Type.Boolean(),
  status: Type.Integer(),
  apnsId: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  tokenSuffix: Type.String(),
  topic: Type.String(),
  environment: ApnsEnvironmentSchema,
  transport: Type.String({ enum: ["direct", "relay"] }),
});

const WebPushKeysSchema = closedObject({
  p256dh: Type.String({ minLength: 1, maxLength: 512 }),
  auth: Type.String({ minLength: 1, maxLength: 512 }),
});

export const WebPushNotificationCategorySchema = Type.String({
  enum: [
    "approval-requested",
    "agent-finished",
    "agent-question",
    "human-mentioned",
    "scheduled-task-finished",
    "scheduled-task-failed",
    "account-security",
  ],
});

export const WebPushDetailLevelSchema = Type.String({
  enum: ["private", "identified", "detailed"],
});

export const NotificationSessionScopeSchema = Type.String({
  enum: ["involving-me", "all"],
});

const WebPushCategoryPreferencesSchema = closedObject({
  approvalRequested: Type.Boolean(),
  agentFinished: Type.Boolean(),
  agentQuestion: Type.Boolean(),
  humanMentioned: Type.Optional(Type.Boolean()),
  scheduledTaskFinished: Type.Optional(Type.Boolean()),
  scheduledTaskFailed: Type.Boolean(),
  accountSecurity: Type.Optional(Type.Boolean()),
});

const WebPushQuietHoursSchema = closedObject({
  enabled: Type.Boolean(),
  startMinute: Type.Integer({ minimum: 0, maximum: 1439 }),
  endMinute: Type.Integer({ minimum: 0, maximum: 1439 }),
  timeZone: Type.String({ minLength: 1, maxLength: 128 }),
});

export const WebPushNotificationPreferencesSchema = closedObject({
  categories: WebPushCategoryPreferencesSchema,
  detailLevel: WebPushDetailLevelSchema,
  sessionScope: Type.Optional(NotificationSessionScopeSchema),
  quietHours: WebPushQuietHoursSchema,
  agentIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 }),
});

const WebPushUserScheduledTaskFinishedPatchSchema = closedObject({
  categories: closedObject({
    scheduledTaskFinished: Type.Boolean(),
  }),
});

export const WebPushNotificationPreferencesInputSchema = Type.Union([
  WebPushNotificationPreferencesSchema,
  WebPushUserScheduledTaskFinishedPatchSchema,
]);

const WebPushDeviceCategoryPreferencesSchema = closedObject({
  approvalRequested: Type.Optional(Type.Boolean()),
  agentFinished: Type.Optional(Type.Boolean()),
  agentQuestion: Type.Optional(Type.Boolean()),
  humanMentioned: Type.Optional(Type.Boolean()),
  scheduledTaskFinished: Type.Optional(Type.Boolean()),
  scheduledTaskFailed: Type.Optional(Type.Boolean()),
  accountSecurity: Type.Optional(Type.Boolean()),
});

const WebPushDeviceCategoryPreferencesInputSchema = closedObject({
  approvalRequested: Type.Optional(Type.Boolean()),
  agentFinished: Type.Optional(Type.Boolean()),
  agentQuestion: Type.Optional(Type.Boolean()),
  humanMentioned: Type.Optional(Type.Boolean()),
  scheduledTaskFinished: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  scheduledTaskFailed: Type.Optional(Type.Boolean()),
  accountSecurity: Type.Optional(Type.Boolean()),
});

export const WebPushDevicePreferencesSchema = closedObject({
  enabled: Type.Boolean(),
  label: Type.String({ maxLength: 80 }),
  categories: Type.Optional(WebPushDeviceCategoryPreferencesSchema),
  detailLevel: Type.Optional(WebPushDetailLevelSchema),
  sessionScope: Type.Optional(NotificationSessionScopeSchema),
  quietHours: Type.Optional(WebPushQuietHoursSchema),
  agentIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 }),
  ),
});

const WebPushDeviceFullPreferencesInputSchema = closedObject({
  enabled: Type.Boolean(),
  label: Type.String({ maxLength: 80 }),
  categories: Type.Optional(WebPushDeviceCategoryPreferencesInputSchema),
  detailLevel: Type.Optional(WebPushDetailLevelSchema),
  sessionScope: Type.Optional(NotificationSessionScopeSchema),
  quietHours: Type.Optional(WebPushQuietHoursSchema),
  agentIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 }),
  ),
});

const WebPushDeviceScheduledTaskFinishedPatchSchema = closedObject({
  categories: closedObject({
    scheduledTaskFinished: Type.Union([Type.Boolean(), Type.Null()]),
  }),
});

export const WebPushDevicePreferencesInputSchema = Type.Union([
  WebPushDeviceFullPreferencesInputSchema,
  WebPushDeviceScheduledTaskFinishedPatchSchema,
]);

export const WebPushVapidPublicKeyParamsSchema = closedObject({});

export const WebPushSubscribeParamsSchema = closedObject({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" }),
  keys: WebPushKeysSchema,
});

export const WebPushUnsubscribeParamsSchema = closedObject({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" }),
});

export const WebPushTestParamsSchema = closedObject({
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
});

export const WebPushPreferencesGetParamsSchema = closedObject({
  endpoint: Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://" }),
});

const WebPushPreferencesEndpointSchema = Type.String({
  minLength: 1,
  maxLength: 2048,
  pattern: "^https://",
});

export const WebPushPreferencesSetParamsSchema = Type.Union([
  closedObject({
    endpoint: WebPushPreferencesEndpointSchema,
    scope: Type.Literal("user"),
    preferences: WebPushNotificationPreferencesInputSchema,
  }),
  closedObject({
    endpoint: WebPushPreferencesEndpointSchema,
    scope: Type.Literal("device"),
    preferences: WebPushDevicePreferencesInputSchema,
  }),
]);

export type WebPushVapidPublicKeyParams = Record<string, never>;
export type WebPushSubscribeParams = Static<typeof WebPushSubscribeParamsSchema>;
export type WebPushUnsubscribeParams = Static<typeof WebPushUnsubscribeParamsSchema>;
export type WebPushTestParams = SchemaContract<Static<typeof WebPushTestParamsSchema>>;
export type WebPushNotificationCategory = Static<typeof WebPushNotificationCategorySchema>;
export type WebPushDetailLevel = Static<typeof WebPushDetailLevelSchema>;
export type WebPushNotificationPreferences = Static<typeof WebPushNotificationPreferencesSchema>;
export type WebPushNotificationPreferencesInput = Static<
  typeof WebPushNotificationPreferencesInputSchema
>;
export type NotificationSessionScope = Static<typeof NotificationSessionScopeSchema>;
export type WebPushDevicePreferences = Static<typeof WebPushDevicePreferencesSchema>;
export type WebPushDeviceFullPreferencesInput = Static<
  typeof WebPushDeviceFullPreferencesInputSchema
>;
export type WebPushDevicePreferencesInput = Static<typeof WebPushDevicePreferencesInputSchema>;
export type WebPushPreferencesGetParams = Static<typeof WebPushPreferencesGetParamsSchema>;
export type WebPushPreferencesSetParams = Static<typeof WebPushPreferencesSetParamsSchema>;

export type PushTestParams = Static<typeof PushTestParamsSchema>;
export type PushTestResult = Static<typeof PushTestResultSchema>;
