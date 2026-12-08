import { sanitizeConfiguredModelProviderRequest } from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { queryOllamaModelShowInfo } from "./provider-models.js";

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

export function queryRequestedModel(
  baseUrl: string,
  params: {
    modelId: string;
    providerConfig: ModelProviderConfig;
    showApiKey?: string;
  },
) {
  return queryOllamaModelShowInfo(
    baseUrl,
    params.modelId,
    ollamaModelRequestOptions(params.providerConfig, params.showApiKey),
  );
}
