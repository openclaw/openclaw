import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const DevicePairListParamsSchema = closedObject({});

export const DevicePairApproveParamsSchema = closedObject({ requestId: NonEmptyString });

export const DevicePairRejectParamsSchema = closedObject({ requestId: NonEmptyString });

export const DevicePairRemoveParamsSchema = closedObject({ deviceId: NonEmptyString });

const DevicePairLabelString = Type.String({ minLength: 1, maxLength: 64 });

export const DevicePairRenameParamsSchema = closedObject({
  deviceId: NonEmptyString,
  label: DevicePairLabelString,
});

export const DeviceTokenRotateParamsSchema = closedObject({
  deviceId: NonEmptyString,
  role: NonEmptyString,
  scopes: Type.Optional(Type.Array(NonEmptyString)),
});

const withoutDeviceTokenRotateResultField = (field: "token" | "tokenDelivery"): TSchema =>
  ({ not: { required: [field] } }) as TSchema;

export const DeviceTokenRotateResultSchema = Type.Object(
  {
    deviceId: NonEmptyString,
    role: NonEmptyString,
    token: Type.Optional(NonEmptyString),
    scopes: Type.Array(NonEmptyString),
    rotatedAtMs: Type.Integer({ minimum: 0 }),
    tokenDelivery: Type.Optional(Type.String({ enum: ["in-band", "withheld-cross-device"] })),
  },
  {
    additionalProperties: false,
    // Keep one concrete object for generated clients while the wire schema
    allOf: [
      Type.Union([
        Type.Object({ token: NonEmptyString, tokenDelivery: Type.Literal("in-band") }),
        Type.Intersect([
          Type.Object({ tokenDelivery: Type.Literal("withheld-cross-device") }),
          withoutDeviceTokenRotateResultField("token"),
        ]),
        withoutDeviceTokenRotateResultField("tokenDelivery"),
      ]),
    ],
  },
);

export const DeviceTokenRevokeParamsSchema = closedObject({
  deviceId: NonEmptyString,
  role: NonEmptyString,
});

export const ScopeUpgradeRequestSchema = closedObject({
  scopes: Type.Array(NonEmptyString, { minItems: 1, maxItems: 8, uniqueItems: true }),
});

export const ScopeUpgradeWaitSchema = closedObject({ requestId: NonEmptyString });

export const ScopeUpgradeRegistrationSchema = closedObject({ requestId: NonEmptyString });

export const ScopeUpgradeApprovedSchema = closedObject({
  status: Type.Literal("approved"),
  requestId: NonEmptyString,
  deviceToken: NonEmptyString,
  scopes: Type.Array(NonEmptyString, { minItems: 1, maxItems: 8, uniqueItems: true }),
});

export const ScopeUpgradeRejectedSchema = closedObject({
  status: Type.Literal("rejected"),
  requestId: NonEmptyString,
});

export const ScopeUpgradeExpiredSchema = closedObject({
  status: Type.Literal("expired"),
  requestId: NonEmptyString,
});

export const ScopeUpgradeResultSchema = Type.Union([
  ScopeUpgradeApprovedSchema,
  ScopeUpgradeRejectedSchema,
  ScopeUpgradeExpiredSchema,
]);

export const DevicePairRequestedEventSchema = closedObject({
  requestId: NonEmptyString,
  deviceId: NonEmptyString,
  publicKey: NonEmptyString,
  displayName: Type.Optional(NonEmptyString),
  platform: Type.Optional(NonEmptyString),
  deviceFamily: Type.Optional(NonEmptyString),
  clientId: Type.Optional(NonEmptyString),
  clientMode: Type.Optional(NonEmptyString),
  browserOrigin: Type.Optional(NonEmptyString),
  role: Type.Optional(NonEmptyString),
  roles: Type.Optional(Type.Array(NonEmptyString)),
  scopes: Type.Optional(Type.Array(NonEmptyString)),
  remoteIp: Type.Optional(NonEmptyString),
  silent: Type.Optional(Type.Boolean()),
  isRepair: Type.Optional(Type.Boolean()),
  ts: Type.Integer({ minimum: 0 }),
});

const SetupIdSchema = Type.String({ minLength: 1, maxLength: 128 });

export const DevicePairResolvedEventSchema = closedObject({
  requestId: NonEmptyString,
  deviceId: NonEmptyString,
  decision: NonEmptyString,
  ts: Type.Integer({ minimum: 0 }),
});

export const DevicePairSetupCompletedEventSchema = closedObject({
  setupId: SetupIdSchema,
  deviceId: NonEmptyString,
  deviceName: Type.Optional(NonEmptyString),
  access: stringLiteralUnion(["full", "limited", "node"]),
  ts: Type.Integer({ minimum: 0 }),
});

export const DevicePairSetupDeliveryUncertainEventSchema = DevicePairSetupCompletedEventSchema;

export const DevicePairSetupStatusParamsSchema = closedObject({
  setupId: SetupIdSchema,
});

export const DevicePairSetupStatusResultSchema = closedObject({
  completion: Type.Optional(DevicePairSetupCompletedEventSchema),
  deliveryUncertain: Type.Optional(DevicePairSetupDeliveryUncertainEventSchema),
});

const SetupCodeQrDataUrlSchema = Type.String({
  maxLength: 16_384,
  pattern: "^data:image/png;base64,",
});

export const DevicePairSetupCodeParamsSchema = closedObject({
  publicUrl: Type.Optional(NonEmptyString),
  preferRemoteUrl: Type.Optional(Type.Boolean()),
  includeQr: Type.Optional(Type.Boolean()),
  bootstrapProfile: Type.Optional(Type.String({ enum: ["limited", "node", "voice-node"] })),
  joinUrl: Type.Optional(Type.Literal(true)),
});

export const DevicePairSetupCodeResultSchema = closedObject({
  setupId: Type.Optional(SetupIdSchema),
  setupCode: NonEmptyString,
  joinUrl: Type.Optional(NonEmptyString),
  command: Type.Optional(NonEmptyString),
  serviceCommand: Type.Optional(NonEmptyString),
  installedCommand: Type.Optional(NonEmptyString),
  versionNote: Type.Optional(NonEmptyString),
  qrDataUrl: Type.Optional(SetupCodeQrDataUrlSchema),
  gatewayUrl: NonEmptyString,
  gatewayUrls: Type.Optional(
    Type.Array(NonEmptyString, { minItems: 2, maxItems: 8, uniqueItems: true }),
  ),
  auth: stringLiteralUnion(["token", "password", "trusted-proxy"]),
  urlSource: NonEmptyString,
  access: Type.Optional(stringLiteralUnion(["full", "limited", "node"])),
  accessDowngraded: Type.Optional(Type.Boolean()),
  expiresAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const DevicePairCodeParamsSchema = closedObject({
  code: Type.String({ minLength: 8, maxLength: 16 }),
  requestId: Type.Optional(NonEmptyString),
  decision: Type.Optional(stringLiteralUnion(["approve", "reject"])),
});

export const DevicePairCodeResultSchema = closedObject({
  status: stringLiteralUnion(["pending", "approved", "rejected"]),
  requestId: NonEmptyString,
  code: NonEmptyString,
  deviceId: NonEmptyString,
  remoteIp: Type.Optional(NonEmptyString),
  userAgent: Type.Optional(NonEmptyString),
  origin: Type.Optional(NonEmptyString),
  createdAtMs: Type.Integer({ minimum: 0 }),
  expiresAtMs: Type.Integer({ minimum: 0 }),
});

export type DevicePairListParams = Static<typeof DevicePairListParamsSchema>;
export type DevicePairApproveParams = Static<typeof DevicePairApproveParamsSchema>;
export type DevicePairRejectParams = Static<typeof DevicePairRejectParamsSchema>;
export type DevicePairRemoveParams = Static<typeof DevicePairRemoveParamsSchema>;
export type DevicePairCodeParams = Static<typeof DevicePairCodeParamsSchema>;
export type DevicePairCodeResult = Static<typeof DevicePairCodeResultSchema>;
export type DevicePairSetupCodeParams = Static<typeof DevicePairSetupCodeParamsSchema>;
export type DevicePairSetupCodeResult = Static<typeof DevicePairSetupCodeResultSchema>;
export type DevicePairSetupCompletedEvent = Static<typeof DevicePairSetupCompletedEventSchema>;
export type DevicePairSetupDeliveryUncertainEvent = Static<
  typeof DevicePairSetupDeliveryUncertainEventSchema
>;
export type DevicePairSetupStatusParams = Static<typeof DevicePairSetupStatusParamsSchema>;
export type DevicePairSetupStatusResult = Static<typeof DevicePairSetupStatusResultSchema>;
export type DevicePairRenameParams = Static<typeof DevicePairRenameParamsSchema>;
export type DeviceTokenRotateParams = Static<typeof DeviceTokenRotateParamsSchema>;
export type DeviceTokenRotateResult = Static<typeof DeviceTokenRotateResultSchema>;
export type DeviceTokenRevokeParams = Static<typeof DeviceTokenRevokeParamsSchema>;
export type ScopeUpgradeRequest = Static<typeof ScopeUpgradeRequestSchema>;
export type ScopeUpgradeWait = Static<typeof ScopeUpgradeWaitSchema>;
export type ScopeUpgradeRegistration = Static<typeof ScopeUpgradeRegistrationSchema>;
export type ScopeUpgradeResult = Static<typeof ScopeUpgradeResultSchema>;
