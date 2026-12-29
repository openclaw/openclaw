import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { ErrorShapeSchema } from "./error-shape.js";
import {
  ControlUiLinkReaderDescriptorSchema,
  ControlUiPluginTabSchema,
  ControlUiPluginWidgetKindSchema,
} from "./plugins.js";
import {
  GatewayClientIdSchema,
  GatewayClientModeSchema,
  NonEmptyString,
  UserProfileIdSchema,
} from "./primitives.js";
import { SessionVisibilitySchema } from "./sessions-sharing-values.js";
import { SnapshotSchema, StateVersionSchema } from "./snapshot.js";
import { stringLiteralUnion } from "./string-literal-union.js";
import { WorkerAdmissionHandshakeSchema } from "./worker-admission.js";

export { GATEWAY_SERVER_CAPS } from "../server-capabilities.js";
export { ErrorShapeSchema, type ErrorShape } from "./error-shape.js";

export const TickEventSchema = closedObject({
  ts: Type.Integer({ minimum: 0 }),
});

export const ShutdownEventSchema = closedObject({
  reason: NonEmptyString,
  restartExpectedMs: Type.Optional(Type.Integer({ minimum: 0 })),
  updateRunId: Type.Optional(NonEmptyString),
});

export const ModelCatalogRevisionSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" });

export const ModelCatalogTargetSchema = Type.Union([
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
  }),
  closedObject({
    agentId: Type.Optional(NonEmptyString),
    shortId: NonEmptyString,
    slugHint: Type.Optional(NonEmptyString),
  }),
]);

export const ConnectParamsSchema = closedObject({
  minProtocol: Type.Integer({ minimum: 1 }),
  maxProtocol: Type.Integer({ minimum: 1 }),
  client: closedObject({
    id: GatewayClientIdSchema,
    displayName: Type.Optional(NonEmptyString),
    version: NonEmptyString,
    buildId: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
    platform: NonEmptyString,
    deviceFamily: Type.Optional(NonEmptyString),
    modelIdentifier: Type.Optional(NonEmptyString),
    timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    mode: GatewayClientModeSchema,
    instanceId: Type.Optional(NonEmptyString),
  }),
  caps: Type.Optional(Type.Array(NonEmptyString, { default: [] })),
  includeSessionMessageBodies: Type.Optional(Type.Boolean()),
  commands: Type.Optional(Type.Array(NonEmptyString)),
  computerUse: Type.Optional(Type.Unknown()),
  /** @deprecated Accepted for the shipped v1 node-host envelope; current hosts use runner inventory. */
  workerRuns: Type.Optional(WorkerAdmissionHandshakeSchema),
  permissions: Type.Optional(Type.Record(NonEmptyString, Type.Boolean())),
  pathEnv: Type.Optional(Type.String()),
  role: Type.Optional(NonEmptyString),
  scopes: Type.Optional(Type.Array(NonEmptyString)),
  modelCatalog: Type.Optional(ModelCatalogTargetSchema),
  knownModelCatalogRevision: Type.Optional(
    Type.Union([Type.Literal(""), ModelCatalogRevisionSchema]),
  ),
  device: Type.Optional(
    closedObject({
      id: NonEmptyString,
      publicKey: NonEmptyString,
      signature: NonEmptyString,
      signedAt: Type.Integer({ minimum: 0 }),
      nonce: NonEmptyString,
    }),
  ),
  auth: Type.Optional(
    closedObject({
      token: Type.Optional(Type.String()),
      bootstrapToken: Type.Optional(Type.String()),
      deviceToken: Type.Optional(Type.String()),
      password: Type.Optional(Type.String()),
      approvalRuntimeToken: Type.Optional(Type.String()),
      agentRuntimeIdentityToken: Type.Optional(Type.String()),
    }),
  ),
  locale: Type.Optional(Type.String()),
  userAgent: Type.Optional(Type.String()),
});

const HelloFeatureCatalogRevisionSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" });

const DesktopOnboardingTimeout = Type.Optional(
  Type.Integer({ minimum: 1, maximum: 2_147_000_000 }),
);

export const HelloOkSchema = closedObject({
  type: Type.Literal("hello-ok"),
  protocol: Type.Integer({ minimum: 1 }),
  server: closedObject({
    version: NonEmptyString,
    buildId: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
    commit: Type.Optional(Type.String({ pattern: "^[0-9a-f]{7,40}$" })),
    builtAt: Type.Optional(NonEmptyString),
    bootId: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
    controlUiBuildSource: Type.Optional(stringLiteralUnion(["bundled", "configured"])),
    connId: NonEmptyString,
  }),
  // Keep an object for native codegen; retain the compact wire constraints.
  features: Type.Object(
    {
      catalogRevision: Type.Optional(HelloFeatureCatalogRevisionSchema),
      catalogUnchanged: Type.Optional(Type.Literal(true)),
      methods: Type.Array(NonEmptyString),
      events: Type.Array(NonEmptyString),
      capabilities: Type.Optional(Type.Array(NonEmptyString)),
    },
    {
      additionalProperties: false,
      allOf: [
        Type.Union([
          closedObject({
            catalogRevision: Type.Optional(HelloFeatureCatalogRevisionSchema),
            catalogUnchanged: Type.Optional(Type.Never()),
            methods: Type.Array(NonEmptyString),
            events: Type.Array(NonEmptyString),
            capabilities: Type.Optional(Type.Array(NonEmptyString)),
          }),
          closedObject({
            catalogRevision: HelloFeatureCatalogRevisionSchema,
            catalogUnchanged: Type.Literal(true),
            methods: Type.Array(NonEmptyString, { maxItems: 0 }),
            events: Type.Array(NonEmptyString, { maxItems: 0 }),
            capabilities: Type.Optional(Type.Never()),
          }),
        ]),
      ],
    },
  ),
  snapshot: SnapshotSchema,
  controlUiUrl: Type.Optional(NonEmptyString),
  controlUiClawUrl: Type.Optional(NonEmptyString),
  controlUiBasePath: Type.Optional(NonEmptyString),
  controlUiTabs: Type.Optional(Type.Array(ControlUiPluginTabSchema)),
  controlUiWidgetKinds: Type.Optional(Type.Array(ControlUiPluginWidgetKindSchema)),
  controlUiLinkReaders: Type.Optional(Type.Array(ControlUiLinkReaderDescriptorSchema)),
  pluginSurfaceUrls: Type.Optional(Type.Record(NonEmptyString, NonEmptyString)),
  auth: closedObject({
    method: Type.Optional(
      stringLiteralUnion([
        "none",
        "token",
        "password",
        "tailscale",
        "device-token",
        "bootstrap-token",
        "trusted-proxy",
      ]),
    ),
    deviceToken: Type.Optional(NonEmptyString),
    recoveryMigrationAllowed: Type.Optional(Type.Literal(true)),
    recoveryScope: Type.Optional(NonEmptyString),
    role: NonEmptyString,
    scopes: Type.Array(NonEmptyString),
    roleAllowsAdmin: Type.Optional(Type.Boolean()),
    profileActivityViewerId: Type.Optional(Type.Union([UserProfileIdSchema, Type.Null()])),
    sessionCap: Type.Optional(stringLiteralUnion(["write", "suggest", "view", "invited", "none"])),
    issuedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    deviceTokens: Type.Optional(
      Type.Array(
        closedObject({
          deviceToken: NonEmptyString,
          role: NonEmptyString,
          scopes: Type.Array(NonEmptyString),
          issuedAtMs: Type.Integer({ minimum: 0 }),
        }),
      ),
    ),
  }),
  policy: closedObject({
    maxPayload: Type.Integer({ minimum: 1 }),
    maxBufferedBytes: Type.Integer({ minimum: 1 }),
    tickIntervalMs: Type.Integer({ minimum: 1 }),
    desktopOnboardingTimeouts: Type.Optional(
      closedObject({
        "desktop.mac-onboarding-status": DesktopOnboardingTimeout,
        "desktop.mac-onboarding-reconnect": DesktopOnboardingTimeout,
        "desktop.mac-onboarding-start": DesktopOnboardingTimeout,
        "desktop.mac-onboarding-next": DesktopOnboardingTimeout,
        "desktop.mac-onboarding-cancel": DesktopOnboardingTimeout,
        "desktop.mac-onboarding-cancel-reconnect": DesktopOnboardingTimeout,
      }),
    ),
    attachments: Type.Optional(
      closedObject({
        maxBytes: Type.Integer({ minimum: 1 }),
        maxImageBytes: Type.Integer({ minimum: 1 }),
        maxVideoUploadBytes: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
    ),
    allowedSessionVisibilities: Type.Optional(Type.Array(SessionVisibilitySchema)),
    hasMultipleSessionSharingIdentities: Type.Optional(Type.Boolean()),
  }),
});

export const RequestFrameSchema = closedObject({
  type: Type.Literal("req"),
  id: NonEmptyString,
  method: NonEmptyString,
  params: Type.Optional(Type.Unknown()),
  traceparent: Type.Optional(Type.String({ maxLength: 128 })),
  expectedProfileId: Type.Optional(UserProfileIdSchema),
});

export const ResponseFrameSchema = closedObject({
  type: Type.Literal("res"),
  id: NonEmptyString,
  ok: Type.Boolean(),
  payload: Type.Optional(Type.Unknown()),
  error: Type.Optional(ErrorShapeSchema),
});

export const EventFrameSchema = closedObject({
  type: Type.Literal("event"),
  event: NonEmptyString,
  payload: Type.Optional(Type.Unknown()),
  seq: Type.Optional(Type.Integer({ minimum: 0 })),
  stateVersion: Type.Optional(StateVersionSchema),
  recipientProfileId: Type.Optional(UserProfileIdSchema),
});

export const GatewayFrameSchema = Type.Union(
  [RequestFrameSchema, ResponseFrameSchema, EventFrameSchema],
  { discriminator: "type" },
);

export type ConnectParams = Static<typeof ConnectParamsSchema>;
export type HelloOk = Static<typeof HelloOkSchema>;
export type RequestFrame = Static<typeof RequestFrameSchema>;
export type ResponseFrame = Static<typeof ResponseFrameSchema>;
export type EventFrame = Static<typeof EventFrameSchema>;
export type GatewayFrame = Static<typeof GatewayFrameSchema>;

export type TickEvent = Static<typeof TickEventSchema>;
export type ShutdownEvent = Static<typeof ShutdownEventSchema>;
