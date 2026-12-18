import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { sanitizeConfiguredModelProviderRequest } from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { isHostedOllamaCloud, OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaModelDefinition,
  capLocalOllamaModelContext,
  hasOllamaModelShowInfo,
  queryOllamaModelShowInfo,
  toDynamicOllamaModel,
} from "./provider-models.js";

export function ollamaModelRequestOptions(config?: ModelProviderConfig, apiKey?: string) {
  const headers = config?.headers;
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(headers
      ? {
          headers: omitNullRequestHeaders(
            sanitizeConfiguredModelProviderRequest({ headers })?.headers,
          ),
        }
      : {}),
  };
}

export async function resolveRequestedDynamicOllamaModel(params: {
  provider: string;
  providerConfig: ModelProviderConfig;
  modelId: string;
  showApiKey?: string;
  listedParameterCount?: number;
  excludedFromChat?: boolean;
  capContextTokens?: boolean;
}): Promise<ProviderRuntimeModel | undefined> {
  const showBaseUrl = readProviderBaseUrl(params.providerConfig) ?? OLLAMA_DEFAULT_BASE_URL;
  const showInfo = await queryOllamaModelShowInfo(
    showBaseUrl,
    params.modelId,
    ollamaModelRequestOptions(params.providerConfig, params.showApiKey),
  );
  // A count alone cannot reverse a task exclusion from the same server.
  // A fresh explicit completion capability can.
  if (
    !hasOllamaModelShowInfo(showInfo) ||
    (showInfo.capabilities !== undefined && !showInfo.capabilities.includes("completion")) ||
    (params.excludedFromChat && !showInfo.capabilities?.includes("completion"))
  ) {
    return undefined;
  }
  const definition = buildOllamaModelDefinition(
    params.modelId,
    showInfo.contextWindow,
    showInfo.capabilities,
    {
      ...showInfo,
      // A successful /show can omit size even when the server listed the
      // same model under its implicit :latest tag. Keep the requested wire ID.
      parameterCount: showInfo.parameterCount ?? params.listedParameterCount,
      remote: isHostedOllamaCloud(showBaseUrl),
    },
  );
  const model = params.capContextTokens
    ? capLocalOllamaModelContext(definition, showBaseUrl)
    : definition;
  return toDynamicOllamaModel({
    provider: params.provider,
    providerConfig: params.providerConfig,
    model,
  });
}
