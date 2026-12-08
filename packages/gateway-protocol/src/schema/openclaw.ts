import type { Static } from "typebox";
import { Type } from "typebox";
import {
  SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_CHARS,
  SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_ITEMS,
  SYSTEM_AGENT_PLUGIN_ID_MAX_CHARS,
  SYSTEM_AGENT_PLUGIN_NAME_MAX_CHARS,
  SYSTEM_AGENT_SETTING_PATH_MAX_SEGMENTS,
  SYSTEM_AGENT_SETTING_SEGMENT_MAX_CHARS,
} from "../system-agent-context.js";
import { closedObject } from "./closed-object.js";
import { NonEmptyString, StoreSecretRefSchema } from "./primitives.js";
import {
  SetupInferenceActivationRecoverySchema,
  SetupInferenceActivationRejectionSchema,
  SetupInferenceFailureStatusSchema,
} from "./setup-inference.js";
import { withSince } from "./since.js";
import { stringLiteralUnion } from "./string-literal-union.js";
import { WizardAnswerSchema, WizardStartResultSchema, WizardStepSchema } from "./wizard.js";

export {
  SystemAgentSetupAutoParamsSchema,
  SystemAgentSetupAutoCandidateSchema,
  SystemAgentSetupAutoResultSchema,
  type SystemAgentSetupAutoParams,
  type SystemAgentSetupAutoCandidate,
  type SystemAgentSetupAutoResult,
} from "./setup-inference.js";

export const SystemAgentWizardCancelSchema = closedObject({
  /** The visible step this action belongs to; stale controls must not affect a newer step. */
  stepId: NonEmptyString,
});

const PluginCapabilityNamesSchema = Type.Optional(
  Type.Array(Type.String({ minLength: 1, maxLength: SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_CHARS }), {
    maxItems: SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_ITEMS,
  }),
);

/**
 * OpenClaw chat lets clients (macOS app onboarding, future UIs) hold the
 * setup/repair conversation over the gateway. The gateway live-tests the
 * configured inference route before creating a session. Omitting `message`
 * returns the welcome/greeting for a verified fresh session without input.
 */
export const SystemAgentChatParamsSchema = closedObject({
  sessionId: NonEmptyString,
  /** Free-text input for conversational and text-only clients. */
  message: Type.Optional(Type.String()),
  /** Typed answer from a client rendering the current `WizardStep`. */
  wizardAnswer: Type.Optional(WizardAnswerSchema),
  /** Direct client control for cancelling the currently rendered hosted wizard. */
  wizardCancel: Type.Optional(SystemAgentWizardCancelSchema),
  /** Seeds a purpose-specific first greeting for a fresh conversation. */
  welcomeVariant: Type.Optional(stringLiteralUnion(["onboarding", "new-agent"])),
  /** Drop any in-flight approval/wizard state and start the session over. */
  reset: Type.Optional(Type.Boolean()),
  /** Ephemeral Control UI location hint for interpreting the current user turn. */
  context: Type.Optional(
    closedObject({
      page: Type.String({
        minLength: 1,
        maxLength: 64,
        pattern: "^[A-Za-z0-9/_-]{1,64}$",
      }),
      plugin: Type.Optional(
        closedObject({
          id: Type.String({
            minLength: 1,
            maxLength: SYSTEM_AGENT_PLUGIN_ID_MAX_CHARS,
            pattern: "^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,127}$",
          }),
          name: Type.String({ minLength: 1, maxLength: SYSTEM_AGENT_PLUGIN_NAME_MAX_CHARS }),
          installed: Type.Optional(Type.Boolean()),
          declared: Type.Optional(
            closedObject({
              tools: PluginCapabilityNamesSchema,
              providers: PluginCapabilityNamesSchema,
              channels: PluginCapabilityNamesSchema,
              contracts: PluginCapabilityNamesSchema,
              skills: PluginCapabilityNamesSchema,
              mcpServers: PluginCapabilityNamesSchema,
              incomplete: Type.Optional(Type.Boolean()),
            }),
          ),
          setting: Type.Optional(
            closedObject({
              path: Type.Array(
                Type.String({ minLength: 1, maxLength: SYSTEM_AGENT_SETTING_SEGMENT_MAX_CHARS }),
                { minItems: 1, maxItems: SYSTEM_AGENT_SETTING_PATH_MAX_SEGMENTS },
              ),
              label: Type.String({ minLength: 1, maxLength: SYSTEM_AGENT_PLUGIN_NAME_MAX_CHARS }),
            }),
          ),
        }),
      ),
    }),
  ),
  /** Host-only regular-agent delegation context. Never model-authored. */
  delegation: Type.Optional(
    closedObject({
      agentId: Type.Optional(NonEmptyString),
      sessionKey: Type.Optional(NonEmptyString),
      turnSourceChannel: Type.Optional(NonEmptyString),
      turnSourceTo: Type.Optional(NonEmptyString),
      turnSourceAccountId: Type.Optional(NonEmptyString),
      turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
    }),
  ),
});

/**
 * Structured choice attached to a chat reply. Card-capable clients render the
 * options and send back `reply` (default: `label`) as the next message; text
 * clients ignore this and use the reply prose, which always stands alone.
 */
export const SystemAgentChatQuestionSchema = closedObject({
  id: NonEmptyString,
  header: NonEmptyString,
  question: NonEmptyString,
  options: Type.Array(
    closedObject({
      label: NonEmptyString,
      description: Type.Optional(Type.String()),
      recommended: Type.Optional(Type.Boolean()),
      /** Message text a client sends when this option is chosen; defaults to label. */
      reply: Type.Optional(NonEmptyString),
    }),
    { minItems: 2, maxItems: 4 },
  ),
  /** Free-text answers are also accepted for this question. */
  isOther: Type.Optional(Type.Boolean()),
  /** Client-owned action for the visible skip control; omitted means send a reply. */
  skipAction: Type.Optional(Type.Literal("exit")),
});

/** One OpenClaw reply; `action` tells clients about conversation handoffs. */
export const SystemAgentChatResultSchema = closedObject({
  sessionId: NonEmptyString,
  reply: NonEmptyString,
  /** Passive caretaker welcome that a purpose-specific view may replace. Notices stay visible. */
  optionalWelcome: Type.Optional(Type.Boolean()),
  /** The next reply is a hosted-wizard secret and clients must mask its input/echo. */
  sensitive: Type.Optional(Type.Boolean()),
  /** The hosted wizard will consume the next message as its current step answer. */
  wizardInputPending: Type.Optional(Type.Boolean()),
  action: Type.Union([
    Type.Literal("none"),
    // The user asked to talk to their agent; clients should move to their
    // normal agent chat surface.
    Type.Literal("open-agent"),
    Type.Literal("exit"),
  ]),
  /** Optional navigation only; the destination obtains its own human authorization. */
  handoff: Type.Optional(closedObject({ kind: Type.Literal("model-accounts") })),
  /** Optional localized-draft intent for an `open-agent` handoff. */
  agentDraft: Type.Optional(Type.Literal("hatch")),
  /** Destination agent for a specific `open-agent` handoff. */
  agentId: Type.Optional(NonEmptyString),
  needsApproval: Type.Optional(Type.Boolean()),
  proposalId: Type.Optional(NonEmptyString),
  question: Type.Optional(SystemAgentChatQuestionSchema),
  /**
   * The awaited wizard step in full. `question` above is a lossy card projection
   * of the same step, so control-capable clients render this instead.
   */
  step: Type.Optional(WizardStepSchema),
});

export const SystemAgentChatHistoryParamsSchema = closedObject({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })),
});

export const SystemAgentChatHistoryTurnSchema = closedObject({
  role: stringLiteralUnion(["user", "assistant"]),
  text: Type.String(),
  at: Type.Number(),
});

export const SystemAgentChatHistoryResultSchema = closedObject({
  turns: Type.Array(SystemAgentChatHistoryTurnSchema),
});

export const SystemChangeKindSchema = stringLiteralUnion([
  "operation",
  "config-write",
  "external-edit",
]);

export const SystemChangeSourceSchema = stringLiteralUnion([
  "system-agent",
  "doctor",
  "config-rpc",
  "cli",
  "plugin-install",
  "external",
  "unknown",
]);

export const SystemChangeEntrySchema = closedObject({
  id: NonEmptyString,
  at: Type.Number(),
  kind: SystemChangeKindSchema,
  source: SystemChangeSourceSchema,
  summary: Type.String(),
  changedPaths: Type.Optional(Type.Array(Type.String())),
  invalid: Type.Optional(Type.Boolean()),
  opaqueChange: Type.Optional(Type.Boolean()),
});

export const SystemChangesListParamsSchema = closedObject({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  beforeCursor: Type.Optional(NonEmptyString),
});

export const SystemChangesListResultSchema = closedObject({
  entries: Type.Array(SystemChangeEntrySchema),
  nextCursor: Type.Optional(NonEmptyString),
});

/**
 * Structured first-run inference setup for GUI clients: detect reusable AI
 * access (CLI logins, env keys, existing config), then activate one choice.
 * Activation live-tests the candidate and persists it only on success, so a
 * client can walk the ladder candidate-by-candidate without ever leaving a
 * broken default model behind. `openclaw.setup.options` takes the same params
 * and returns the same result shape from config and manifests alone, without
 * candidates or install suggestions, so clients can offer known choices first.
 */
export const SystemAgentSetupDetectParamsSchema = closedObject({
  /** Agent whose model, credentials, and workspace are being inspected. */
  agentId: Type.Optional(NonEmptyString),
});

const ProviderAutoSetupInferenceKind = Type.TemplateLiteral("provider-auto:${string}", {
  pattern: "^provider-auto:.+$",
});
const SavedAuthSetupInferenceKind = Type.TemplateLiteral("saved-auth:${string}", {
  pattern: "^saved-auth:.+$",
});

const SetupInferenceHttpsUrl = Type.String({
  minLength: 1,
  maxLength: 2048,
  pattern: "^https://",
});

const SetupInferenceKind = Type.Union([
  Type.Literal("existing-model"),
  Type.Literal("openai-api-key"),
  Type.Literal("anthropic-api-key"),
  Type.Literal("claude-cli"),
  Type.Literal("codex-cli"),
  Type.Literal("gemini-cli"),
  ProviderAutoSetupInferenceKind,
  SavedAuthSetupInferenceKind,
]);

const SetupInferenceStatus = Type.Union([
  Type.Literal("ok"),
  ...SetupInferenceFailureStatusSchema.anyOf,
]);

export const SystemAgentSetupDetectResultSchema = closedObject({
  candidates: Type.Array(
    closedObject({
      kind: SetupInferenceKind,
      /** Canonical provider identity for clients with bundled brand artwork. */
      brandId: Type.Optional(NonEmptyString),
      label: NonEmptyString,
      detail: Type.String(),
      modelRef: NonEmptyString,
      modelTarget: Type.Optional(Type.Literal("utility")),
      recommended: Type.Boolean(),
      /** true: verified; false: definitively logged out; absent: unknown. */
      credentials: Type.Optional(Type.Boolean()),
      icon: Type.Optional(SetupInferenceHttpsUrl),
      website: Type.Optional(SetupInferenceHttpsUrl),
    }),
  ),
  unavailableCandidates: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        /** Canonical provider identity for clients with bundled brand artwork. */
        brandId: Type.Optional(NonEmptyString),
        label: NonEmptyString,
        detail: Type.String(),
        reason: NonEmptyString,
        authOptionId: Type.Optional(NonEmptyString),
        manualProviderId: Type.Optional(NonEmptyString),
        icon: Type.Optional(SetupInferenceHttpsUrl),
        website: Type.Optional(SetupInferenceHttpsUrl),
      }),
    ),
  ),
  /** Text-inference key/token methods exposed by the Gateway provider registry. */
  manualProviders: Type.Array(
    closedObject({
      /** Opaque provider-auth choice sent back during activation. */
      id: NonEmptyString,
      modelTarget: Type.Optional(Type.Literal("utility")),
      /** Canonical provider identity for clients with bundled brand artwork. */
      brandId: Type.Optional(NonEmptyString),
      secretNames: Type.Optional(withSince("2026.12", Type.Array(NonEmptyString))),
      /** Provider family shown above the specific credential method. */
      groupLabel: Type.Optional(NonEmptyString),
      label: NonEmptyString,
      hint: Type.Optional(Type.String()),
      icon: Type.Optional(SetupInferenceHttpsUrl),
      website: Type.Optional(SetupInferenceHttpsUrl),
    }),
  ),
  /** Provider-owned auth, managed-install, and custom-endpoint setup methods. */
  authOptions: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        modelTarget: Type.Optional(Type.Literal("utility")),
        /** Canonical provider identity for clients with bundled brand artwork. */
        brandId: Type.Optional(NonEmptyString),
        label: NonEmptyString,
        actionLabel: Type.Optional(NonEmptyString),
        hint: Type.Optional(Type.String()),
        groupLabel: Type.Optional(Type.String()),
        icon: Type.Optional(SetupInferenceHttpsUrl),
        website: Type.Optional(SetupInferenceHttpsUrl),
        kind: stringLiteralUnion(["oauth", "device-code", "install", "custom"]),
        featured: Type.Boolean(),
      }),
    ),
  ),
  /** Provider-owned app-guided local model setup methods. */
  prepareOptions: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        modelTarget: Type.Optional(Type.Literal("utility")),
        /** Canonical provider identity for clients with bundled brand artwork. */
        brandId: Type.Optional(NonEmptyString),
        label: NonEmptyString,
        hint: Type.Optional(Type.String()),
        actionLabel: Type.Optional(NonEmptyString),
        icon: Type.Optional(SetupInferenceHttpsUrl),
        website: Type.Optional(SetupInferenceHttpsUrl),
      }),
    ),
  ),
  recommendedInstalls: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        /** Canonical provider or tool identity for bundled client artwork. */
        brandId: Type.Optional(NonEmptyString),
        label: NonEmptyString,
        hint: NonEmptyString,
        website: SetupInferenceHttpsUrl,
        icon: SetupInferenceHttpsUrl,
      }),
    ),
  ),
  /** Native provider conversation catalogs available on this Gateway host. */
  nativeSessionCatalogs: Type.Optional(
    Type.Array(
      closedObject({
        pluginId: NonEmptyString,
        label: NonEmptyString,
        detail: Type.Optional(Type.String()),
      }),
    ),
  ),
  /** Fresh setup needs an explicit native-conversation catalog choice. */
  nativeSessionCatalogPreferenceRequired: Type.Optional(Type.Boolean()),
  workspace: NonEmptyString,
  codexAppServerDetected: Type.Optional(Type.Boolean()),
  configuredModel: Type.Optional(Type.String()),
  setupModel: Type.Optional(Type.String()),
  utilityModel: Type.Optional(Type.String()),
  setupComplete: Type.Boolean(),
});

/** Live verification of the Gateway's current default-agent inference route. */
export const SystemAgentSetupVerifyParamsSchema = closedObject({
  /** Primary verification must not fall back to setup-only utility inference. */
  modelTarget: Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("utility")])),
  /** Agent whose configured inference route is being verified. */
  agentId: Type.Optional(NonEmptyString),
});

export const SystemAgentSetupVerifyResultSchema = Type.Union([
  closedObject({
    ok: Type.Literal(true),
    modelRef: NonEmptyString,
    modelTarget: Type.Optional(Type.Literal("utility")),
    latencyMs: Type.Number(),
  }),
  closedObject({
    ok: Type.Literal(false),
    status: SetupInferenceFailureStatusSchema,
    error: NonEmptyString,
  }),
]);

export const SystemAgentSetupActivateParamsSchema = closedObject({
  modelTarget: Type.Optional(Type.Literal("utility")),
  /** Agent that owns the verified and persisted inference route. */
  agentId: Type.Optional(NonEmptyString),
  kind: Type.Union([...SetupInferenceKind.anyOf, Type.Literal("api-key")]),
  /** Exact detected model for this route; prevents detect/activate drift. */
  modelRef: Type.Optional(NonEmptyString),
  /** Manual step only: opaque provider-auth choice returned by detection. */
  authChoice: Type.Optional(Type.String()),
  /** Manual step only: an explicitly selected shared-store reference. */
  apiKeyRef: Type.Optional(withSince("2026.12", StoreSecretRefSchema)),
  /** Manual step only: the pasted API key or token; masked by clients, never echoed. */
  apiKey: Type.Optional(Type.String()),
  workspace: Type.Optional(Type.String()),
  /** Fresh-install opt-in for native provider conversation discovery. */
  nativeSessionCatalogsEnabled: Type.Optional(Type.Boolean()),
});

/** Starts interactive activation without moving artifact consent into the client. */
export const SystemAgentSetupActivateStartParamsSchema = closedObject({
  ...SystemAgentSetupActivateParamsSchema.properties,
  /** Client-generated so the session can be cancelled after a lost start reply. */
  sessionId: NonEmptyString,
});
export const SystemAgentSetupActivateStartResultSchema = WizardStartResultSchema;

export const SystemAgentSetupActivateResultSchema = closedObject({
  ok: Type.Boolean(),
  /** Present on success: the model ref that answered the live test. */
  modelRef: Type.Optional(Type.String()),
  modelTarget: Type.Optional(Type.Literal("utility")),
  latencyMs: Type.Optional(Type.Number()),
  /** Human-readable setup summary lines (workspace, model, gateway). */
  lines: Type.Optional(Type.Array(Type.String())),
  /** The committed config requires clients to reconnect after a Gateway restart. */
  gatewayRestartRequired: Type.Optional(Type.Literal(true)),
  /** Present on failure: coarse bucket for client copy + docs links. */
  status: Type.Optional(SetupInferenceStatus),
  error: Type.Optional(Type.String()),
  /** Owner-recorded rejection, not a claim that preparation had no persistent effects. */
  disposition: Type.Optional(SetupInferenceActivationRejectionSchema.properties.disposition),
  activationRecovery: Type.Optional(SetupInferenceActivationRecoverySchema),
});

/** Starts one provider-owned interactive login as a gateway wizard session. */
export const SystemAgentSetupAuthStartParamsSchema = closedObject({
  expectedOwnerId: Type.Optional(withSince("2026.9.9", Type.String({ minLength: 1 }))),
  modelTarget: Type.Optional(Type.Literal("utility")),
  /** Client-generated so cancellation remains possible if the start reply is lost. */
  sessionId: NonEmptyString,
  /** Agent that owns credentials and model selection created by this setup flow. */
  agentId: Type.Optional(NonEmptyString),
  authChoice: NonEmptyString,
  /** Opt in to selecting the verified model when models.authLogin starts AI Setup. */
  selectModel: Type.Optional(Type.Literal(true)),
  workspace: Type.Optional(Type.String()),
  /** Fresh-install opt-in for native provider conversation discovery. */
  nativeSessionCatalogsEnabled: Type.Optional(Type.Boolean()),
});

export const SystemAgentSetupAuthStartResultSchema = WizardStartResultSchema;

/** Enable a runtime with agent-scoped consent in the same config write. */
export const SystemAgentSetupRuntimeStartParamsSchema = closedObject({
  sessionId: NonEmptyString,
  agentId: NonEmptyString,
  runtimeId: NonEmptyString,
  configPatch: Type.Record(Type.String(), Type.Unknown()),
});
export const SystemAgentSetupRuntimeStartResultSchema = WizardStartResultSchema;

// Wire types derive directly from local schema consts so public d.ts graphs never
// pull in the ProtocolSchemas registry.
export type SystemAgentChatParams = Static<typeof SystemAgentChatParamsSchema>;
export type SystemAgentWizardCancel = Static<typeof SystemAgentWizardCancelSchema>;
export type SystemAgentChatQuestion = Static<typeof SystemAgentChatQuestionSchema>;
export type SystemAgentChatResult = Static<typeof SystemAgentChatResultSchema>;
export type SystemAgentChatHistoryParams = Static<typeof SystemAgentChatHistoryParamsSchema>;
export type SystemAgentChatHistoryTurn = Static<typeof SystemAgentChatHistoryTurnSchema>;
export type SystemAgentChatHistoryResult = Static<typeof SystemAgentChatHistoryResultSchema>;
export type SystemChangeEntry = Static<typeof SystemChangeEntrySchema>;
export type SystemChangeKind = Static<typeof SystemChangeKindSchema>;
export type SystemChangeSource = Static<typeof SystemChangeSourceSchema>;
export type SystemChangesListParams = Static<typeof SystemChangesListParamsSchema>;
export type SystemChangesListResult = Static<typeof SystemChangesListResultSchema>;
export type SystemAgentSetupDetectParams = Static<typeof SystemAgentSetupDetectParamsSchema>;
export type SystemAgentSetupDetectResult = Static<typeof SystemAgentSetupDetectResultSchema>;
export type SystemAgentSetupActivateParams = Static<typeof SystemAgentSetupActivateParamsSchema>;
export type SystemAgentSetupActivateResult = Static<typeof SystemAgentSetupActivateResultSchema>;
export type SystemAgentSetupVerifyParams = Static<typeof SystemAgentSetupVerifyParamsSchema>;
export type SystemAgentSetupVerifyResult = Static<typeof SystemAgentSetupVerifyResultSchema>;
export type SystemAgentSetupAuthStartParams = Static<typeof SystemAgentSetupAuthStartParamsSchema>;
export type SystemAgentSetupAuthStartResult = Static<typeof SystemAgentSetupAuthStartResultSchema>;

export type SystemAgentSetupActivateStartParams = Static<
  typeof SystemAgentSetupActivateStartParamsSchema
>;
export type SystemAgentSetupActivateStartResult = Static<
  typeof SystemAgentSetupActivateStartResultSchema
>;

export type SystemAgentSetupRuntimeStartParams = Static<
  typeof SystemAgentSetupRuntimeStartParamsSchema
>;
export type SystemAgentSetupRuntimeStartResult = Static<
  typeof SystemAgentSetupRuntimeStartResultSchema
>;
