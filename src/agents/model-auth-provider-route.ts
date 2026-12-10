import {
  findConfiguredProviderModel,
  projectModelProviderConfig,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";
import {
  resolveProviderIdForAuth,
  type ProviderAuthAliasLookupParams,
} from "./provider-auth-aliases.js";

type ModelProviderAuthConfigParams = ProviderAuthAliasLookupParams & {
  provider: string;
  modelId?: string;
  modelBaseUrl?: unknown;
};

export function resolveModelProviderAuthConfig(
  params: ModelProviderAuthConfigParams & { config: OpenClawConfig },
): OpenClawConfig;
export function resolveModelProviderAuthConfig(
  params: ModelProviderAuthConfigParams,
): OpenClawConfig | undefined;
/** Endpoint-conditioned aliases follow the selected model before any auth state mutation. */
export function resolveModelProviderAuthConfig(
  params: ModelProviderAuthConfigParams,
): OpenClawConfig | undefined {
  let modelBaseUrl = params.modelBaseUrl;
  if (modelBaseUrl == null && params.modelId) {
    const configured = resolveMergedModelProviderConfig(params.config, params.provider);
    if (configured?.models?.some((model) => model.baseUrl?.trim())) {
      modelBaseUrl = findConfiguredProviderModel(
        configured,
        params.provider,
        params.modelId,
        createProviderModelCatalogIdNormalizer(params.provider, params.metadataSnapshot),
      )?.baseUrl?.trim();
    }
  }
  if (typeof modelBaseUrl !== "string" || !modelBaseUrl) {
    return params.config;
  }
  const config = projectModelProviderConfig(params.config, params.provider, {
    baseUrl: modelBaseUrl,
  });
  return resolveProviderIdForAuth(params.provider, params) ===
    resolveProviderIdForAuth(params.provider, { ...params, config })
    ? params.config
    : config;
}
