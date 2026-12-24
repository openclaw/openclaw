import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { MINIMAX_API_BASE_URL, buildMinimaxApiModelDefinition } from "./model-definitions.js";
import { MINIMAX_TEXT_MODEL_ORDER } from "./provider-models.js";
import { DEEPSEEK_FLASH_MODEL_ID } from "./thinking.js";

export function resolveMinimaxCatalogBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = URL.parse(env.MINIMAX_API_HOST?.trim() ?? "");
  if (!url) {
    return MINIMAX_API_BASE_URL;
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  if (basePath.endsWith("/anthropic")) {
    return `${url.origin}${basePath}`;
  }
  return `${url.origin}/anthropic`;
}

export function buildMinimaxProvider(env?: NodeJS.ProcessEnv): ModelProviderConfig {
  return {
    baseUrl: resolveMinimaxCatalogBaseUrl(env),
    api: "anthropic-messages",
    authHeader: true,
    models: MINIMAX_TEXT_MODEL_ORDER.map(buildMinimaxApiModelDefinition),
  };
}

// Seed for strict account discovery only: these rows enrich account listings that include them.
export function buildMinimaxDiscoveryProvider(env?: NodeJS.ProcessEnv): ModelProviderConfig {
  const provider = buildMinimaxProvider(env);
  return {
    ...provider,
    models: [...provider.models, buildMinimaxApiModelDefinition(DEEPSEEK_FLASH_MODEL_ID)],
  };
}
