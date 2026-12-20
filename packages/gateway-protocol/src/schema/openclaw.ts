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
import { NonEmptyString } from "./primitives.js";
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

export const FirstRunWelcomeStartParamsSchema = closedObject({
  sessionKey: NonEmptyString,
});

export const FirstRunWelcomeParamsSchema = closedObject({
  localMacCards: Type.Optional(Type.Boolean()),
});

export const SystemAgentWizardCancelSchema = closedObject({
  stepId: NonEmptyString,
});

const PluginCapabilityNamesSchema = Type.Optional(
  Type.Array(Type.String({ minLength: 1, maxLength: SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_CHARS }), {
    maxItems: SYSTEM_AGENT_PLUGIN_CAPABILITY_MAX_ITEMS,
  }),
);

export const SystemAgentChatParamsSchema = closedObject({
  sessionId: NonEmptyString,
  message: Type.Optional(Type.String()),
  reviewPending: Type.Optional(
    Type.Union([
      Type.Literal("inspect"),
      closedObject({
        proposalId: NonEmptyString,
        decision: stringLiteralUnion(["allow-once", "deny"]),
      }),
    ]),
  ),
  wizardAnswer: Type.Optional(WizardAnswerSchema),
  wizardCancel: Type.Optional(SystemAgentWizardCancelSchema),
  welcomeVariant: Type.Optional(stringLiteralUnion(["onboarding", "new-agent"])),
  reset: Type.Optional(Type.Boolean()),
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

export const SystemAgentChatQuestionSchema = closedObject({
  id: NonEmptyString,
  header: NonEmptyString,
  question: NonEmptyString,
  options: Type.Array(
    closedObject({
      label: NonEmptyString,
      description: Type.Optional(Type.String()),
      recommended: Type.Optional(Type.Boolean()),
      reply: Type.Optional(NonEmptyString),
    }),
    { minItems: 2, maxItems: 4 },
  ),
  isOther: Type.Optional(Type.Boolean()),
  skipAction: Type.Optional(Type.Literal("exit")),
});

export const SystemAgentChatResultSchema = closedObject({
  sessionId: NonEmptyString,
  reply: NonEmptyString,
  optionalWelcome: Type.Optional(Type.Boolean()),
  sensitive: Type.Optional(Type.Boolean()),
  wizardInputPending: Type.Optional(Type.Boolean()),
  action: Type.Union([Type.Literal("none"), Type.Literal("open-agent"), Type.Literal("exit")]),
  handoff: Type.Optional(closedObject({ kind: Type.Literal("model-accounts") })),
  agentDraft: Type.Optional(Type.Literal("hatch")),
  agentId: Type.Optional(NonEmptyString),
  needsApproval: Type.Optional(Type.Boolean()),
  proposalId: Type.Optional(NonEmptyString),
  question: Type.Optional(SystemAgentChatQuestionSchema),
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

export const SystemAgentSetupDetectParamsSchema = closedObject({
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
      brandId: Type.Optional(NonEmptyString),
      label: NonEmptyString,
      detail: Type.String(),
      modelRef: NonEmptyString,
      modelTarget: Type.Optional(Type.Literal("utility")),
      recommended: Type.Boolean(),
      credentials: Type.Optional(Type.Boolean()),
      icon: Type.Optional(SetupInferenceHttpsUrl),
      website: Type.Optional(SetupInferenceHttpsUrl),
    }),
  ),
  unavailableCandidates: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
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
  manualProviders: Type.Array(
    closedObject({
      id: NonEmptyString,
      modelTarget: Type.Optional(Type.Literal("utility")),
      brandId: Type.Optional(NonEmptyString),
      groupLabel: Type.Optional(NonEmptyString),
      label: NonEmptyString,
      hint: Type.Optional(Type.String()),
      icon: Type.Optional(SetupInferenceHttpsUrl),
      website: Type.Optional(SetupInferenceHttpsUrl),
    }),
  ),
  authOptions: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        modelTarget: Type.Optional(Type.Literal("utility")),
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
  prepareOptions: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        modelTarget: Type.Optional(Type.Literal("utility")),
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
        brandId: Type.Optional(NonEmptyString),
        label: NonEmptyString,
        hint: NonEmptyString,
        website: SetupInferenceHttpsUrl,
        icon: SetupInferenceHttpsUrl,
      }),
    ),
  ),
  nativeSessionCatalogs: Type.Optional(
    Type.Array(
      closedObject({
        pluginId: NonEmptyString,
        label: NonEmptyString,
        detail: Type.Optional(Type.String()),
      }),
    ),
  ),
  nativeSessionCatalogPreferenceRequired: Type.Optional(Type.Boolean()),
  workspace: NonEmptyString,
  codexAppServerDetected: Type.Optional(Type.Boolean()),
  configuredModel: Type.Optional(Type.String()),
  setupModel: Type.Optional(Type.String()),
  utilityModel: Type.Optional(Type.String()),
  setupComplete: Type.Boolean(),
});

export const SystemAgentSetupVerifyParamsSchema = closedObject({
  modelTarget: Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("utility")])),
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
  agentId: Type.Optional(NonEmptyString),
  kind: Type.Union([...SetupInferenceKind.anyOf, Type.Literal("api-key")]),
  modelRef: Type.Optional(NonEmptyString),
  authChoice: Type.Optional(Type.String()),
  apiKey: Type.Optional(Type.String()),
  workspace: Type.Optional(Type.String()),
  nativeSessionCatalogsEnabled: Type.Optional(Type.Boolean()),
});

export const SystemAgentSetupActivateStartParamsSchema = closedObject({
  ...SystemAgentSetupActivateParamsSchema.properties,
  sessionId: NonEmptyString,
});
export const SystemAgentSetupActivateStartResultSchema = WizardStartResultSchema;

export const SystemAgentSetupActivateResultSchema = closedObject({
  ok: Type.Boolean(),
  modelRef: Type.Optional(Type.String()),
  modelTarget: Type.Optional(Type.Literal("utility")),
  latencyMs: Type.Optional(Type.Number()),
  lines: Type.Optional(Type.Array(Type.String())),
  gatewayRestartRequired: Type.Optional(Type.Literal(true)),
  status: Type.Optional(SetupInferenceStatus),
  error: Type.Optional(Type.String()),
  disposition: Type.Optional(SetupInferenceActivationRejectionSchema.properties.disposition),
  activationRecovery: Type.Optional(SetupInferenceActivationRecoverySchema),
});

export const SystemAgentSetupAuthStartParamsSchema = closedObject({
  expectedOwnerId: Type.Optional(withSince("2026.9.9", Type.String({ minLength: 1 }))),
  modelTarget: Type.Optional(Type.Literal("utility")),
  sessionId: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
  authChoice: NonEmptyString,
  selectModel: Type.Optional(Type.Literal(true)),
  workspace: Type.Optional(Type.String()),
  nativeSessionCatalogsEnabled: Type.Optional(Type.Boolean()),
});

export const SystemAgentSetupAuthStartResultSchema = WizardStartResultSchema;

export const SystemAgentSetupRuntimeStartParamsSchema = closedObject({
  sessionId: NonEmptyString,
  agentId: NonEmptyString,
  runtimeId: NonEmptyString,
  configPatch: Type.Record(Type.String(), Type.Unknown()),
});
export const SystemAgentSetupRuntimeStartResultSchema = WizardStartResultSchema;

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
