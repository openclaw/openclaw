import type { ModelInferenceCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import type { z } from "zod";
import type { ModelDataMediaInputConfig } from "../../packages/llm-core/src/model-data.js";
import type { RawModelCostConfig } from "../llm/types.js";
import type { AgentRuntimePolicyConfig } from "./types.agents-shared.js";
import type { ConfiguredModelProviderRequest } from "./types.provider-request.js";
import type { SecretInput } from "./types.secrets.js";
import type { ModelsConfigSchema } from "./zod-schema.core.js";
import type { ModelCompatConfig } from "./zod-schema.model-compat.js";

export type { ModelCompatConfig } from "./zod-schema.model-compat.js";

export {
  MODEL_APIS,
  MODEL_THINKING_FORMATS,
  isModelThinkingFormat,
  type ModelApi,
  type SupportedThinkingFormat,
} from "./model-config-vocabulary.js";

type ModelsSchemaInput = NonNullable<z.input<typeof ModelsConfigSchema>>;

type ModelProviderSchemaInput = NonNullable<ModelsSchemaInput["providers"]>[string];

type ModelDefinitionSchemaInput = NonNullable<ModelProviderSchemaInput["models"]>[number];

export type ModelMediaInputConfig = ModelDataMediaInputConfig;

export type ModelProviderAuthMode = NonNullable<ModelProviderSchemaInput["auth"]>;

export type ModelProviderIconConfig = NonNullable<ModelProviderSchemaInput["icon"]>;

export type ModelProviderLocalServiceConfig = NonNullable<ModelProviderSchemaInput["localService"]>;

export type ModelDefinitionConfig = Omit<
  ModelDefinitionSchemaInput,
  "reasoning" | "input" | "cost" | "maxTokens" | "agentRuntime" | "mediaInput" | "compat"
> & {
  inference?: ModelInferenceCapabilities;
  parameterCount?: number;
  family?: string;
  reasoning: boolean;
  input: NonNullable<ModelDefinitionSchemaInput["input"]>;
  cost: RawModelCostConfig;
  maxTokens: number;
  agentRuntime?: AgentRuntimePolicyConfig;
  compat?: ModelCompatConfig;
  mediaInput?: ModelMediaInputConfig;
  /**
   * Internal provenance: reasoning effort metadata (compat effort fields and
   * thinkingLevelMap) was copied from the provider's live model catalog rather
   * than authored in operator config. Runtime-refreshed provider capabilities
   * may replace those fields. Never parsed from user config; never projected
   * to clients.
   */
  catalogReasoningEfforts?: boolean;
};

export type ModelProviderConfig = Omit<
  ModelProviderSchemaInput,
  "baseUrl" | "models" | "apiKey" | "headers" | "request" | "agentRuntime"
> & {
  baseUrl: string;
  apiKey?: SecretInput;
  headers?: Record<string, SecretInput>;
  request?: ConfiguredModelProviderRequest;
  agentRuntime?: AgentRuntimePolicyConfig;
  models: ModelDefinitionConfig[];
};

export type ModelProviderDeclarationConfig = ModelProviderConfig;

export type ModelProviderConfigInput = Partial<ModelProviderConfig>;

export type BedrockDiscoveryConfig = {
  enabled?: boolean;
  region?: string;
  providerFilter?: string[];
  refreshInterval?: number;
  defaultContextWindow?: number;
  defaultMaxTokens?: number;
};

export type ModelsConfig = Omit<ModelsSchemaInput, "providers"> & {
  providers?: Record<string, ModelProviderConfig>;
};

export type ModelsConfigInput = Omit<ModelsConfig, "providers"> & {
  providers?: Record<string, ModelProviderConfigInput>;
};
