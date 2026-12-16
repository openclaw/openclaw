import {
  buildManifestModelProviderConfig,
  type ProviderCatalogContext,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const KIMI_PROVIDER_ID = "kimi";
const KIMI_CODING_CATALOG = manifest.modelCatalog.providers.kimi;
const KIMI_MODEL_ALIASES = new Map(
  Object.entries(manifest.modelIdNormalization.providers.kimi.aliases),
);

export const KIMI_CODING_BASE_URL = KIMI_CODING_CATALOG.baseUrl;
export const KIMI_CODING_DEFAULT_MODEL_ID = KIMI_CODING_CATALOG.defaultModel;
export const KIMI_CODING_LEGACY_MODEL_IDS = ["kimi-code", "k2p5"] as const;

export function buildKimiCodingProvider(
  manifestModelDefaults?: ProviderCatalogContext["manifestModelDefaults"],
): ModelProviderConfig {
  return buildManifestModelProviderConfig({
    providerId: KIMI_PROVIDER_ID,
    catalog: KIMI_CODING_CATALOG,
    manifestModelDefaults,
  });
}

export function normalizeKimiCodingModelId(modelId: string): string {
  return KIMI_MODEL_ALIASES.get(modelId) ?? modelId;
}
