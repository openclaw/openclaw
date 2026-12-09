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

export const WizardStartParamsSchema = closedObject({
  mode: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote")])),
  workspace: Type.Optional(Type.String()),
  installDaemon: Type.Optional(Type.Boolean()),
  // "setup" (default) runs full onboarding; "channels" runs the guided
  // channel-setup flow (openclaw channels add) over the same step protocol.
  flow: Type.Optional(Type.Union([Type.Literal("setup"), Type.Literal("channels")])),
  // Preselected channel id for flow "channels" (e.g. "telegram").
  channel: Type.Optional(NonEmptyString),
});

const McpBrowserLogin = { sessionId: NonEmptyString, serverName: NonEmptyString };

export const McpAuthLoginParamsSchema = Type.Union([
  closedObject(McpBrowserLogin),
  closedObject({
    ...McpBrowserLogin,
    // Only a browser card has an originating conversation. Settings and CLI have none.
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

/** Clears the shared operator OAuth credentials of one MCP server. */
export const McpAuthLogoutParamsSchema = closedObject({
  serverName: NonEmptyString,
});

export const WizardAnswerSchema = closedObject({
  stepId: NonEmptyString,
  value: Type.Optional(Type.Unknown()),
});

/** Advances a wizard session, with an answer when the previous step requested input. */
export const WizardNextParamsSchema = closedObject({
  sessionId: NonEmptyString,
  answer: Type.Optional(WizardAnswerSchema),
});

/** Cancels a wizard or closes input when its client view is discarded. */
export const WizardCancelParamsSchema = closedObject({
  sessionId: NonEmptyString,
  closeInput: Type.Optional(Type.Boolean()),
});

export const WizardStatusParamsSchema = closedObject({
  sessionId: NonEmptyString,
});

const PrivateSetupViewerSessionId = Type.String({ minLength: 1, maxLength: 128 });
export const WizardPrivateSetupViewerParamsSchema = Type.Union([
  closedObject({
    sessionId: PrivateSetupViewerSessionId,
    operation: Type.Union([Type.Literal("open"), Type.Literal("read"), Type.Literal("close")]),
  }),
  closedObject({
    sessionId: PrivateSetupViewerSessionId,
    operation: Type.Literal("write"),
    // noVNC flushes at most 10 KiB at a time; no free-form input or locations.
    data: Type.String({
      minLength: 4,
      maxLength: 16_384,
      pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
    }),
  }),
]);
export type WizardPrivateSetupViewerParams = Static<typeof WizardPrivateSetupViewerParamsSchema>;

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
  // Typed sign-in failure reason (ProviderAuthFailureReason) on progress reported while the
  // step stays open, such as a browser refusal; clients show it with its recovery.
  reason: Type.Optional(NonEmptyString),
  format: Type.Optional(Type.Union([Type.Literal("plain")])),
  options: Type.Optional(Type.Array(WizardStepOptionSchema)),
  initialValue: Type.Optional(Type.Unknown()),
  placeholder: Type.Optional(Type.String()),
  sensitive: Type.Optional(Type.Boolean()),
  executor: Type.Optional(Type.Union([Type.Literal("gateway"), Type.Literal("client")])),
  externalUrl: Type.Optional(Type.String()),
  deviceCode: Type.Optional(WizardDeviceCodeSchema),
  /** An interactive RFB view on this wizard's issuing Control UI connection. */
  privateSetupViewer: Type.Optional(PrivateSetupViewerSessionId),
});

/** Channel/account pair the channels flow actually configured. */
const WizardConfiguredAccountSchema = closedObject({
  channel: NonEmptyString,
  accountId: NonEmptyString,
});

const WizardResultFields = {
  done: Type.Boolean(),
  step: Type.Optional(WizardStepSchema),
  status: Type.Optional(WizardRunStatusSchema),
  error: Type.Optional(Type.String()),
  // Typed provider sign-in failure reason (ProviderAuthFailureReason) on an error result;
  // clients pick their one recovery action from it.
  reason: Type.Optional(NonEmptyString),
  // What the flow actually configured; set on the terminal result of
  // wizard.start flow "channels" sessions so clients run channel-specific
  // completion (e.g. WhatsApp QR linking for the right account) from the
  // real outcome rather than the preselection.
  channels: Type.Optional(Type.Array(NonEmptyString)),
  accounts: Type.Optional(Type.Array(WizardConfiguredAccountSchema)),
  // Exact model prepared by provider-owned setup. Clients must still run the
  // live activation step before presenting the route as ready.
  preparedModelRef: Type.Optional(NonEmptyString),
  // Report the exact model activation and distinguish catalog-only verification
  // from an activation proven by a turn.
  modelActivation: Type.Optional(
    closedObject({
      modelRef: NonEmptyString,
      modelName: Type.Optional(NonEmptyString),
      verification: Type.Optional(Type.Literal("catalog")),
      modelTarget: Type.Optional(Type.Literal("utility")),
      gatewayRestartRequired: Type.Optional(Type.Literal(true)),
    }),
  ),
  // Only a finalized activation rejection may release recovery. Generic terminal
  // errors can follow committed writes; the top-level error retains their detail.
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

/** Minimal status poll result used when the client does not need the next step. */
export const WizardStatusResultSchema = closedObject({
  status: WizardRunStatusSchema,
  error: Type.Optional(Type.String()),
});

// Wire types derive directly from local schema consts so public d.ts graphs never
// pull in the ProtocolSchemas registry.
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
