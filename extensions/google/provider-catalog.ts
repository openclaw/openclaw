import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-model-metadata";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { GOOGLE_MODEL_DEFAULTS } from "./model-profiles/defaults.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const GOOGLE_VERTEX_BASE_URL = "https://{location}-aiplatform.googleapis.com";
const declaredCatalog = manifest.modelCatalog.providers.google;
// Decision-only rows have no conversational token budget or chat transport.
export const GOOGLE_GEMINI_MANIFEST_PROVIDER = buildManifestModelProviderConfig({
  providerId: "google",
  catalog: {
    ...declaredCatalog,
    models: declaredCatalog.models.filter((model) => model.inference?.chat !== false),
  },
});
const GOOGLE_GEMINI_TEXT_MODELS = GOOGLE_GEMINI_MANIFEST_PROVIDER.models;
export const GOOGLE_GEMINI_TEXT_MODEL_BY_ID = new Map(
  GOOGLE_GEMINI_TEXT_MODELS.map((model) => [model.id, model]),
);
export const GOOGLE_GEMINI_TEXT_MODEL_IDS: ReadonlySet<string> = new Set(
  GOOGLE_GEMINI_TEXT_MODEL_BY_ID.keys(),
);

function requireGoogleManifestCost(): NonNullable<ModelDefinitionConfig["cost"]> {
  const cost = GOOGLE_GEMINI_TEXT_MODELS[0]?.cost;
  if (!cost) {
    throw new Error("Google manifest model catalog must declare a cost for its first model");
  }
  return cost;
}

export const GOOGLE_GEMINI_COST = requireGoogleManifestCost();

export function buildGoogleStaticCatalogProvider(
  defaults?: ProviderCatalogContext["manifestModelDefaults"],
): ModelProviderConfig {
  const modelDefaults = defaults?.models ?? GOOGLE_MODEL_DEFAULTS;
  return {
    ...GOOGLE_GEMINI_MANIFEST_PROVIDER,
    models: GOOGLE_GEMINI_TEXT_MODELS.map((model) => {
      const entry = modelDefaults.find((item) => item.id === model.id);
      return {
        ...model,
        input: [...model.input, "video"],
        ...(entry && { compat: { ...model.compat, ...entry.compat } }),
      };
    }),
  };
}

export function buildGoogleVertexStaticCatalogProvider(): ModelProviderConfig {
  return {
    baseUrl: GOOGLE_VERTEX_BASE_URL,
    api: "google-vertex",
    models: GOOGLE_GEMINI_TEXT_MODELS,
  };
}
