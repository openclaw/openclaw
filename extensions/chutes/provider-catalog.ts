import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { CHUTES_BASE_URL, CHUTES_MODEL_CATALOG, discoverChutesModels } from "./models.js";

export function buildStaticChutesProvider(): ModelProviderConfig {
  return {
    baseUrl: CHUTES_BASE_URL,
    api: "openai-completions",
    models: CHUTES_MODEL_CATALOG,
  };
}

export async function buildChutesProvider(
  accessToken?: string,
  options: { config?: OpenClawConfig; discoveryMode?: "strict" } = {},
): Promise<ModelProviderConfig> {
  return {
    baseUrl: CHUTES_BASE_URL,
    api: "openai-completions",
    models: await discoverChutesModels(accessToken, options),
  };
}
