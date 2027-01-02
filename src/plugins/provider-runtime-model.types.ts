import type { ModelCatalogContextWindowOption } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelDataMediaInputConfig as ModelMediaInputConfig } from "../../packages/llm-core/src/model-data.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { Model, OpenAIResponsesCompat } from "../llm/types.js";
import type { ProviderThinkingProfile } from "./provider-thinking.types.js";

export type ProviderRuntimeModel = Omit<Model, "compat"> & {
  compat?: ModelCompatConfig &
    Pick<OpenAIResponsesCompat, "supportedServiceTiers" | "retryOnServiceTierNotAllowed"> & {
      secretEgress?: { apiKeyEnv: ReadonlySet<string>; apiKeyHeader?: string };
    };
  contextWindows?: ModelCatalogContextWindowOption[];
  contextWindowDefault?: string;
  contextTokens?: number;
  contextWindowSource?: "synthetic";
  maxTokensSource?: "configured" | "discovered";
  params?: Record<string, unknown>;
  requestTimeoutMs?: number;
  toolSearchMode?: "tools" | false;
  compactionThinkingDefault?: NonNullable<ProviderThinkingProfile["defaultLevel"]>;
  mediaInput?: ModelMediaInputConfig;
};
