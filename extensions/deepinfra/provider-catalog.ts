import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  buildSingleProviderApiKeyCatalog,
  type ProviderCatalogContext,
  type ProviderCatalogResult,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { DEEPINFRA_BASE_URL } from "./media-models.js";
import { discoverDeepInfraModels } from "./provider-models.js";

export async function buildDeepInfraProvider(options?: {
  hasApiKey?: boolean;
  config?: ProviderCatalogContext["config"];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  discoveryMode?: "strict";
}): Promise<ModelProviderConfig> {
  const models = await discoverDeepInfraModels({
    ...options,
    discoveryMode: options?.discoveryMode ?? "advisory",
  });
  return {
    baseUrl: DEEPINFRA_BASE_URL,
    api: "openai-completions",
    models,
  };
}

export function buildDeepInfraApiKeyCatalog(
  ctx: ProviderCatalogContext,
): Promise<ProviderCatalogResult> {
  return runLiveProviderCatalog({
    providerId: "deepinfra",
    run: () =>
      buildSingleProviderApiKeyCatalog({
        ctx,
        providerId: "deepinfra",
        buildProvider: () =>
          buildDeepInfraProvider({
            hasApiKey: true,
            discoveryMode: "strict",
            config: ctx.config,
            signal: ctx.signal,
            env: ctx.env,
            agentDir: ctx.agentDir,
          }),
      }),
  });
}
