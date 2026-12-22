import type {
  ProviderRuntimeModel,
  ProviderAugmentModelCatalogContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { sanitizeConfiguredModelProviderRequest } from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { isHostedOllamaCloud, OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import { findAvailableOllamaModelName } from "./model-id.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaModelDefinition,
  type OllamaListing,
  ollamaRequestScope,
  resolveOllamaApiBase,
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

const OLLAMA_CONFIGURED_SHOW_CONCURRENCY = 4;
const OLLAMA_CONFIGURED_SHOW_MAX_MODELS = 8;
export function needsOllamaCatalogMetadata(
  entry: ProviderAugmentModelCatalogContext["entries"][number],
) {
  const hasContextLimit = entry.contextWindow !== undefined || entry.contextTokens !== undefined;
  return (
    !hasContextLimit ||
    entry.reasoning === undefined ||
    entry.input === undefined ||
    entry.compat === undefined ||
    entry.parameterCount === undefined
  );
}

export type ConfiguredOllamaProbe = {
  baseUrl: string;
  id: string;
  api?: ProviderAugmentModelCatalogContext["entries"][number]["api"];
  name?: string;
};
export async function probeConfiguredOllamaModels(params: {
  provider: string;
  providerConfig: ModelProviderConfig;
  models: readonly ConfiguredOllamaProbe[];
  showApiKey?: string;
  modelIdCatalog?: OllamaListing;
  capContextTokens?: boolean;
}) {
  const { providerConfig, models, showApiKey } = params;
  const entries: ProviderAugmentModelCatalogContext["entries"] = [];
  const apiBase = resolveOllamaApiBase(providerConfig.baseUrl);
  const listing = params.modelIdCatalog;
  // Discovery and configured probes can use different credentials even on
  // the same server. Only reuse exclusions for the same request scope.
  const exclusions =
    listing?.chatExclusions &&
    listing.baseUrl === apiBase &&
    listing.chatExclusions.requestScope ===
      ollamaRequestScope(apiBase, ollamaModelRequestOptions(providerConfig, showApiKey))
      ? new Set(listing.chatExclusions.modelIds)
      : undefined;
  const modelsToProbe = models.slice(0, OLLAMA_CONFIGURED_SHOW_MAX_MODELS);
  for (let index = 0; index < modelsToProbe.length; index += OLLAMA_CONFIGURED_SHOW_CONCURRENCY) {
    const batch = modelsToProbe.slice(index, index + OLLAMA_CONFIGURED_SHOW_CONCURRENCY);
    const rows = await Promise.all(
      batch.map(async (model) => {
        const listed =
          exclusions && listing
            ? listing.modelIds.includes(model.id)
              ? model.id
              : findAvailableOllamaModelName(model.id, listing.modelIds)
            : undefined;
        const requested = await resolveRequestedDynamicOllamaModel({
          provider: params.provider,
          providerConfig,
          modelId: model.id,
          showApiKey,
          excludedFromChat: listed !== undefined && exclusions?.has(listed),
          capContextTokens: params.capContextTokens,
        });
        return requested
          ? {
              id: requested.id,
              name: model.name ?? requested.name,
              provider: requested.provider,
              baseUrl: model.baseUrl,
              api: model.api ?? providerConfig.api,
              reasoning: requested.reasoning,
              input: requested.input,
              contextWindow: requested.contextWindow,
              contextTokens: requested.contextTokens,
              parameterCount: requested.parameterCount,
              thinkingLevelMap: requested.thinkingLevelMap,
              compat: requested.compat,
            }
          : undefined;
      }),
    );
    for (const row of rows) {
      if (row) {
        entries.push(row);
      }
    }
  }
  return entries;
}
