import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { DEEPSEEK_BASE_URL, DEEPSEEK_MODEL_CATALOG } from "./models.js";

export function buildDeepSeekProvider(
  defaults?: ProviderCatalogContext["manifestModelDefaults"],
): ModelProviderConfig {
  return {
    baseUrl: DEEPSEEK_BASE_URL,
    api: "openai-completions",
    models: defaults
      ? DEEPSEEK_MODEL_CATALOG.map((model) => {
          const captured = defaults.models.find((entry) => entry.id === model.id);
          // Preserve the host's captured origin while standalone rows stay plain values.
          return captured ? { ...model, compat: { ...model.compat, ...captured.compat } } : model;
        })
      : DEEPSEEK_MODEL_CATALOG,
  };
}
