import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { ChatAccountSelectionSchema, ModelAuthProfileIdSchema } from "./model-account-selection.js";
import {
  GatewayAgentRuntimeSchema,
  GatewayCompletionRouteSchema,
  GatewayContextWindowOptionSchema,
  GatewayThinkingLevelOptionSchema,
} from "./model-runtime-options.js";
import { NonEmptyString } from "./primitives.js";
import { CyberAccessProgramSchema } from "./sessions-row.js";

export const ModelsListParamsSchema = Type.Object(
  {
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
    recordingTarget: Type.Optional(
      closedObject({
        provider: NonEmptyString,
        model: NonEmptyString,
        agentRuntime: Type.Optional(NonEmptyString),
      }),
    ),
    authProfileId: Type.Optional(ModelAuthProfileIdSchema),
    provider: Type.Optional(NonEmptyString),
    includeDetails: Type.Optional(Type.Boolean()),
    includeProviderCapabilities: Type.Optional(Type.Boolean()),
    includeDefaultModels: Type.Optional(Type.Boolean()),
    preparedOnly: Type.Optional(Type.Boolean()),
    refresh: Type.Optional(Type.Boolean()),
    view: Type.Optional(
      Type.Union([
        Type.Literal("default"),
        Type.Literal("configured"),
        Type.Literal("provider-config"),
        Type.Literal("all"),
      ]),
    ),
  },
  {
    additionalProperties: false,
    allOf: [
      {
        not: {
          properties: { preparedOnly: { const: true }, refresh: { const: true } },
          required: ["preparedOnly", "refresh"],
        },
      },
      { not: { required: ["sessionKey", "authProfileId"] } },
      { not: { required: ["sessionKey", "recordingTarget"] } },
    ],
  },
);

const ModelUnavailableReasonSchema = Type.Union([
  Type.Literal("missing-auth"),
  Type.Literal("auth-failed"),
  Type.Literal("cooldown"),
  Type.Literal("unsupported-runtime"),
]);

const ModelServiceTierObservationSchema = closedObject({
  requestedTier: NonEmptyString,
  responseTier: Type.Optional(NonEmptyString),
});

const ModelRuntimeProperties = {
  available: Type.Optional(Type.Boolean()),
  manualSelectionAllowed: Type.Optional(Type.Boolean()),
  unavailableReason: Type.Optional(ModelUnavailableReasonSchema),
  unavailableUntil: Type.Optional(Type.Integer({ minimum: 0 })),
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  contextTokens: Type.Optional(Type.Integer({ minimum: 1 })),
  local: Type.Optional(Type.Boolean()),
  contextWindows: Type.Optional(Type.Array(GatewayContextWindowOptionSchema)),
  contextWindowDefault: Type.Optional(NonEmptyString),
  reasoning: Type.Optional(Type.Boolean()),
  thinkingLevels: Type.Optional(Type.Array(GatewayThinkingLevelOptionSchema)),
  thinkingDefault: Type.Optional(NonEmptyString),
  effectiveFastMode: Type.Optional(
    Type.Union([Type.Boolean(), Type.Literal("auto"), Type.Literal("ultrafast")]),
  ),
  serviceTiers: Type.Optional(Type.Array(NonEmptyString)),
  availableAccessPrograms: Type.Optional(
    closedObject({ cyber: Type.Array(CyberAccessProgramSchema) }),
  ),
  cyberAccessProgramDefault: Type.Optional(CyberAccessProgramSchema),
  supportsFastMode: Type.Optional(Type.Boolean()),
  supportsServiceTierRecovery: Type.Optional(Type.Boolean()),
  serviceTierObservation: Type.Optional(ModelServiceTierObservationSchema),
  serviceTierObservations: Type.Optional(Type.Array(ModelServiceTierObservationSchema)),
  supportsTools: Type.Optional(Type.Boolean()),
  input: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("text"),
        Type.Literal("image"),
        Type.Literal("audio"),
        Type.Literal("video"),
        Type.Literal("document"),
      ]),
    ),
  ),
};

export const ModelRuntimeChoiceSchema = closedObject({
  agentRuntime: GatewayAgentRuntimeSchema,
  ...ModelRuntimeProperties,
});

const ModelFamilyString = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
});

export const ProviderPresentationSchema = closedObject({
  providerName: Type.Optional(NonEmptyString),
  providerIcon: Type.Optional(
    Type.Union([
      closedObject({ source: Type.Literal("builtin"), name: NonEmptyString }),
      closedObject({ source: Type.Literal("asset"), url: NonEmptyString }),
    ]),
  ),
});

export type ProviderPresentation = Static<typeof ProviderPresentationSchema>;

export const ModelChoiceSchema = closedObject({
  id: NonEmptyString,
  name: NonEmptyString,
  provider: NonEmptyString,
  ...ProviderPresentationSchema.properties,
  alias: Type.Optional(NonEmptyString),
  family: Type.Optional(ModelFamilyString),
  listingValidUntil: Type.Optional(Type.Integer({ minimum: 0 })),
  listingValidForMs: Type.Optional(Type.Integer({ minimum: 0 })),
  tags: Type.Optional(Type.Array(NonEmptyString)),
  ...ModelRuntimeProperties,
  agentRuntime: Type.Optional(GatewayAgentRuntimeSchema),
  apiKeySupported: Type.Optional(Type.Boolean()),
  runtimeChoices: Type.Optional(Type.Array(ModelRuntimeChoiceSchema, { maxItems: 8 })),
  defaultModelRuntimes: Type.Optional(
    closedObject({
      base: ModelRuntimeChoiceSchema,
      alternatives: Type.Array(ModelRuntimeChoiceSchema, { maxItems: 8 }),
    }),
  ),
  recommended: Type.Optional(Type.Boolean()),
});

export const ModelCatalogProviderOutcomeSchema = closedObject({
  provider: NonEmptyString,
  profileId: Type.Optional(NonEmptyString),
  unlistedConfiguredModelIds: Type.Optional(Type.Array(NonEmptyString)),
  status: Type.Union([
    Type.Literal("ready"),
    Type.Literal("auth-rejected"),
    Type.Literal("unavailable"),
  ]),
});

export const ModelsListResultSchema = closedObject({
  models: Type.Array(ModelChoiceSchema),
  providerPresentations: Type.Optional(Type.Record(NonEmptyString, ProviderPresentationSchema)),
  supportsSessionModelSelection: Type.Optional(Type.Boolean()),
  sessionModelRevision: Type.Optional(NonEmptyString),
  recording: Type.Optional(closedObject({ supported: Type.Boolean(), revision: NonEmptyString })),
  modelSelectionPolicy: Type.Optional(
    closedObject({
      restricted: Type.Literal(true),
      defaultModel: Type.Union([NonEmptyString, Type.Null()]),
    }),
  ),
  decisionModels: Type.Optional(
    Type.Array(
      closedObject({
        id: NonEmptyString,
        provider: NonEmptyString,
        name: NonEmptyString,
        pluginId: NonEmptyString,
        capabilities: Type.Optional(
          closedObject({
            questionTypes: Type.Array(
              Type.Union([Type.Literal("boolean"), Type.Literal("choice"), Type.Literal("score")]),
              { minItems: 1, maxItems: 3, uniqueItems: true },
            ),
            maxQuestions: Type.Optional(
              Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            ),
            maxChoiceAlternatives: Type.Optional(
              Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            ),
            maxScoreLevels: Type.Optional(
              Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            ),
            maxInputTokens: Type.Optional(
              Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            ),
            inputTokenScope: Type.Optional(
              Type.Union([
                Type.Literal("encoded-question"),
                Type.Literal("state-plus-each-criterion"),
              ]),
            ),
            requiresBooleanCriteria: Type.Optional(Type.Boolean()),
            confidence: Type.Optional(
              Type.Union([Type.Literal("provider-specific"), Type.Literal("none")]),
            ),
          }),
        ),
      }),
    ),
  ),
  defaultModels: Type.Optional(
    closedObject({
      automaticUtilityModel: Type.Union([NonEmptyString, Type.Null()]),
      utilityRuntime: Type.Optional(GatewayCompletionRouteSchema),
    }),
  ),
  utilityModel: Type.Optional(
    Type.Union([
      closedObject({
        modelRef: NonEmptyString,
        source: Type.Union([Type.Literal("config"), Type.Literal("provider-default")]),
      }),
      closedObject({
        modelRef: Type.Null(),
        source: Type.Union([Type.Literal("disabled"), Type.Literal("none")]),
      }),
    ]),
  ),
  refreshFailed: Type.Optional(Type.Boolean()),
  refreshFailures: Type.Optional(
    Type.Array(
      closedObject({
        acquisition: Type.Union([Type.Literal("provider"), Type.Literal("native")]),
        provider: Type.Optional(NonEmptyString),
      }),
    ),
  ),
  pendingProviders: Type.Optional(Type.Array(NonEmptyString)),
  accountSelection: Type.Optional(ChatAccountSelectionSchema),
  providerOutcomes: Type.Optional(Type.Array(ModelCatalogProviderOutcomeSchema)),
});

export type ModelChoice = Static<typeof ModelChoiceSchema>;
export type ModelRuntimeChoice = Static<typeof ModelRuntimeChoiceSchema>;
export type ModelCatalogProviderOutcome = Static<typeof ModelCatalogProviderOutcomeSchema>;
export type ModelsListResult = Static<typeof ModelsListResultSchema>;
export type ModelsListParams = Static<typeof ModelsListParamsSchema>;
