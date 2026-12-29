import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { ChatSendSessionKeyString, NonEmptyString } from "./primitives.js";
import {
  SetupInferenceActivationRecoverySchema,
  SetupInferenceActivationRejectionSchema,
} from "./setup-inference.js";

const WizardRunStatusSchema = Type.Union([
  Type.Literal("running"),
  Type.Literal("done"),
  Type.Literal("cancelled"),
  Type.Literal("error"),
]);

export const desktopActions = ["setup", "test", "repair", "off"] as const;
const desktopOutcome = Type.Optional(
  Type.Enum(["unchanged", "saved", "off", "cleared", "unknown"]),
);
export const WizardStartParamsSchema = Type.Object(
  {
    mode: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote")])),
    workspace: Type.Optional(Type.String()),
    installDaemon: Type.Optional(Type.Boolean()),
    flow: Type.Optional(Type.Enum(["setup", "channels", "desktop"])),
    channel: Type.Optional(NonEmptyString),
    desktopAction: Type.Optional(Type.Enum([...desktopActions])),
  },
  {
    additionalProperties: false,
    allOf: [
      Type.Union([
        Type.Object(
          { flow: Type.Optional(Type.Enum(["setup", "channels"])) },
          { not: { required: ["desktopAction"] } },
        ),
        closedObject({
          flow: Type.Literal("desktop"),
          desktopAction: Type.Enum([...desktopActions]),
        }),
      ]),
    ],
  },
);

const McpBrowserLogin = { sessionId: NonEmptyString, serverName: NonEmptyString };

export const McpAuthLoginParamsSchema = Type.Union([
  closedObject(McpBrowserLogin),
  closedObject({
    ...McpBrowserLogin,
    sessionKey: ChatSendSessionKeyString,
    agentId: NonEmptyString,
  }),
  closedObject({
    serverName: NonEmptyString,
    callbackUrl: Type.Optional(NonEmptyString),
  }),
]);

const McpAuthLoginLinkResultSchema = Type.Union([
  closedObject({
    status: Type.Union([Type.Literal("authorized"), Type.Literal("expired")]),
    serverName: NonEmptyString,
  }),
  closedObject({
    status: Type.Literal("redirect"),
    serverName: NonEmptyString,
    authorizationUrl: NonEmptyString,
    redirectUrl: NonEmptyString,
    usesPublicOrigin: Type.Boolean(),
  }),
]);

export const McpAuthLogoutParamsSchema = closedObject({
  serverName: NonEmptyString,
});

export const WizardAnswerSchema = closedObject({
  stepId: NonEmptyString,
  value: Type.Optional(Type.Unknown()),
});

export const WizardNextParamsSchema = closedObject({
  sessionId: NonEmptyString,
  answer: Type.Optional(WizardAnswerSchema),
});

export const WizardCancelParamsSchema = closedObject({
  sessionId: NonEmptyString,
  closeInput: Type.Optional(Type.Boolean()),
});

export const WizardStatusParamsSchema = closedObject({
  sessionId: NonEmptyString,
});

const WizardStepOptionSchema = closedObject({
  value: Type.Unknown(),
  label: NonEmptyString,
  hint: Type.Optional(Type.String()),
});

const WizardDeviceCodeSchema = closedObject({
  code: NonEmptyString,
  expiresInMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 })),
  message: Type.Optional(Type.String()),
});

export const WizardStepSchema = closedObject({
  id: NonEmptyString,
  type: Type.Union([
    Type.Literal("note"),
    Type.Literal("select"),
    Type.Literal("text"),
    Type.Literal("confirm"),
    Type.Literal("multiselect"),
    Type.Literal("progress"),
    Type.Literal("action"),
  ]),
  title: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  progressMessage: Type.Optional(Type.String()),
  reason: Type.Optional(NonEmptyString),
  format: Type.Optional(Type.Union([Type.Literal("plain")])),
  options: Type.Optional(Type.Array(WizardStepOptionSchema)),
  initialValue: Type.Optional(Type.Unknown()),
  placeholder: Type.Optional(Type.String()),
  sensitive: Type.Optional(Type.Boolean()),
  executor: Type.Optional(Type.Union([Type.Literal("gateway"), Type.Literal("client")])),
  externalUrl: Type.Optional(Type.String()),
  deviceCode: Type.Optional(WizardDeviceCodeSchema),
});

const WizardConfiguredAccountSchema = closedObject({
  channel: NonEmptyString,
  accountId: NonEmptyString,
});

const WizardResultFields = {
  desktopOutcome,
  done: Type.Boolean(),
  step: Type.Optional(WizardStepSchema),
  status: Type.Optional(WizardRunStatusSchema),
  error: Type.Optional(Type.String()),
  reason: Type.Optional(NonEmptyString),
  channels: Type.Optional(Type.Array(NonEmptyString)),
  accounts: Type.Optional(Type.Array(WizardConfiguredAccountSchema)),
  preparedModelRef: Type.Optional(NonEmptyString),
  modelActivation: Type.Optional(
    closedObject({
      modelRef: NonEmptyString,
      modelName: Type.Optional(NonEmptyString),
      modelTarget: Type.Optional(Type.Literal("utility")),
      gatewayRestartRequired: Type.Optional(Type.Literal(true)),
    }),
  ),
  activationRejection: Type.Optional(SetupInferenceActivationRejectionSchema),
  activationRecovery: Type.Optional(SetupInferenceActivationRecoverySchema),
};

export const WizardNextResultSchema = closedObject(WizardResultFields);

export const WizardStartResultSchema = closedObject({
  sessionId: NonEmptyString,
  ...WizardResultFields,
});

export const McpAuthLoginResultSchema = Type.Union([
  WizardStartResultSchema,
  McpAuthLoginLinkResultSchema,
]);

export const WizardStatusResultSchema = closedObject({
  desktopOutcome,
  status: WizardRunStatusSchema,
  error: Type.Optional(Type.String()),
});

export type WizardStartParams = Static<typeof WizardStartParamsSchema>;
export type McpAuthLoginParams = Static<typeof McpAuthLoginParamsSchema>;
export type McpAuthLoginLinkResult = Static<typeof McpAuthLoginLinkResultSchema>;
export type McpAuthLoginResult = Static<typeof McpAuthLoginResultSchema>;
export type McpAuthLogoutParams = Static<typeof McpAuthLogoutParamsSchema>;
export type WizardAnswer = Static<typeof WizardAnswerSchema>;
export type WizardNextParams = Static<typeof WizardNextParamsSchema>;
export type WizardCancelParams = Static<typeof WizardCancelParamsSchema>;
export type WizardStatusParams = Static<typeof WizardStatusParamsSchema>;
export type WizardStep = Static<typeof WizardStepSchema>;
export type WizardNextResult = Static<typeof WizardNextResultSchema>;
export type WizardStartResult = Static<typeof WizardStartResultSchema>;
export type WizardStatusResult = Static<typeof WizardStatusResultSchema>;
