import { normalizeResolvedPricing, omitNullRequestHeaders } from "@openclaw/llm-core";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { MODEL_APIS } from "../../config/model-config-vocabulary.js";
import { resolveMergedModelProviderModels } from "../../config/model-provider-config.js";
import {
  modelOutputLimitSource,
  recordModelOutputLimit,
  hasDefaultedReasoning,
  projectModelThinkingDefaults,
} from "../../config/model-provider-rows.js";
import { projectOmlxModelDefaults } from "../../config/omlx-model-defaults.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../../config/types.js";
import { normalizeGoogleApiBaseUrl } from "../../infra/google-api-base-url.js";
import type { Api } from "../../llm/types.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { isStringOption } from "../../utils/string-readers.js";
import { DEFAULT_CONTEXT_TOKENS, resolveRuntimeContextWindow } from "../defaults.js";
import { isSecretRefHeaderValueMarker } from "../model-auth-markers.js";
import { configuredLocalService } from "../provider-local-service-target.js";
import { attachModelProviderLocalService } from "../provider-local-service.js";
import {
  attachModelProviderRequestRouteFacts,
  attachModelProviderRequestTransport,
  resolveProviderRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "../provider-request-config.js";

export type InlineModelEntry = Omit<ModelDefinitionConfig, "api" | "contextWindow" | "input"> & {
  api?: Api;
  contextWindow?: number;
  input?: ReturnType<typeof resolveProviderModelInput>;
  provider: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  reasoningSource?: "default";
  maxTokensSource?: ProviderRuntimeModel["maxTokensSource"];
};

export type InlineProviderConfig = {
  name?: string;
  baseUrl?: string;
  api?: ModelDefinitionConfig["api"];
  models?: ModelDefinitionConfig[];
  maxTokens?: ModelProviderConfig["maxTokens"];
  params?: ModelProviderConfig["params"];
  headers?: unknown;
  authHeader?: boolean;
  timeoutSeconds?: ModelProviderConfig["timeoutSeconds"];
  request?: ModelProviderConfig["request"];
  localService?: ModelProviderConfig["localService"];
};

export function normalizeResolvedTransportApi(
  api: unknown,
): ModelDefinitionConfig["api"] | undefined {
  return isStringOption(api, MODEL_APIS) ? api : undefined;
}

export function sanitizeModelHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [headerName, headerValue] of Object.entries(headers)) {
    if (typeof headerValue !== "string" || isSecretRefHeaderValueMarker(headerValue)) {
      continue;
    }
    next[headerName] = headerValue;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function isLegacyFoundryVisionModelCandidate(params: {
  provider?: string;
  modelId?: string;
  modelName?: string;
}): boolean {
  if (normalizeOptionalLowercaseString(params.provider) !== "microsoft-foundry") {
    return false;
  }
  const normalizedCandidates = [params.modelId, params.modelName]
    .map((value) => normalizeOptionalLowercaseString(value))
    .filter((value): value is string => Boolean(value));
  return normalizedCandidates.some(
    (candidate) =>
      ["gpt-", "o1", "o3", "o4"].some((prefix) => candidate.startsWith(prefix)) ||
      candidate === "computer-use-preview",
  );
}

export function resolveProviderModelInput(params: {
  provider?: string;
  modelId?: string;
  modelName?: string;
  input?: unknown;
  fallbackInput?: unknown;
}): Array<"text" | "image"> {
  const resolvedInput = Array.isArray(params.input) ? params.input : params.fallbackInput;
  const normalizedInput = Array.isArray(resolvedInput)
    ? resolvedInput.filter((item): item is "text" | "image" => item === "text" || item === "image")
    : [];
  if (
    normalizedInput.length > 0 &&
    !normalizedInput.includes("image") &&
    isLegacyFoundryVisionModelCandidate(params)
  ) {
    return ["text", "image"];
  }
  return normalizedInput.length > 0 ? normalizedInput : ["text"];
}

export function buildInlineProviderModels(
  providers: Record<string, InlineProviderConfig>,
  options: { providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps; useListing?: boolean } = {},
): InlineModelEntry[] {
  return Object.entries(providers).flatMap(([providerId, entry]) => {
    const trimmed = providerId.trim();
    if (!trimmed) {
      return [];
    }
    const providerHeaders = sanitizeModelHeaders(entry?.headers);
    const providerRequest = sanitizeConfiguredModelProviderRequest(entry?.request);
    const models = resolveMergedModelProviderModels({
      models: projectOmlxModelDefaults(trimmed, entry, options.useListing === true).models,
      normalizeModelId: (modelId) => modelId.trim(),
    });
    return Array.from(models.values(), (model) => {
      const api = normalizeResolvedTransportApi(model.api ?? entry?.api);
      const configuredBaseUrl = model.baseUrl ?? entry?.baseUrl;
      const baseUrl =
        api === "google-generative-ai"
          ? normalizeGoogleApiBaseUrl(configuredBaseUrl)
          : configuredBaseUrl;
      const modelHeaders = sanitizeModelHeaders(model.headers);
      const requestConfig = resolveProviderRequestConfig({
        provider: trimmed,
        api: api ?? model.api,
        baseUrl,
        ...(options.providerMetadataOwners
          ? { providerMetadataOwners: options.providerMetadataOwners }
          : {}),
        providerHeaders,
        modelHeaders,
        authHeader: entry?.authHeader,
        request: providerRequest,
        capability: "llm",
        transport: "stream",
      });
      const { input, ...configuredRow } = projectModelThinkingDefaults(model, trimmed, entry);
      const maxTokens = model.maxTokens ?? entry?.maxTokens;
      const outputLimit = modelOutputLimitSource(
        model.maxTokens !== undefined ? model : entry,
        { api: requestConfig.api ?? api, baseUrl: requestConfig.baseUrl ?? baseUrl },
        options.providerMetadataOwners,
      );
      const runtimeModel = attachModelProviderRequestRouteFacts(
        attachModelProviderLocalService(
          attachModelProviderRequestTransport(
            {
              ...configuredRow,
              ...(hasDefaultedReasoning(model) ? { reasoningSource: "default" as const } : {}),
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(outputLimit.maxTokens !== undefined
                ? { maxTokensSource: outputLimit.source ?? ("configured" as const) }
                : {}),
              ...(normalizeProviderId(trimmed) === "omlx" && input === undefined
                ? {}
                : {
                    input: resolveProviderModelInput({
                      provider: trimmed,
                      modelId: model.id,
                      modelName: model.name,
                      input,
                    }),
                  }),
              provider: trimmed,
              baseUrl: requestConfig.baseUrl ?? baseUrl,
              api: requestConfig.api ?? model.api,
              headers: omitNullRequestHeaders(requestConfig.headers),
            },
            providerRequest,
          ),
          configuredLocalService(entry),
        ),
        options.providerMetadataOwners,
      );
      return recordModelOutputLimit(
        runtimeModel,
        modelOutputLimitSource(model.maxTokens !== undefined ? model : entry),
      );
    });
  });
}

export function completeInlineProviderModel(
  model: InlineModelEntry,
  providerConfig: ModelProviderConfig,
): ProviderRuntimeModel {
  return recordModelOutputLimit(
    {
      ...model,
      name: model.name || model.id,
      input: model.input ?? ["text"],
      api: model.api ?? providerConfig.api ?? "openai-responses",
      baseUrl: model.baseUrl ?? "",
      reasoning: model.reasoning ?? false,
      cost: model.cost ?? normalizeResolvedPricing({}),
      contextWindow: resolveRuntimeContextWindow(model),
      ...(model.contextWindow === undefined ? { contextWindowSource: "synthetic" as const } : {}),
      contextTokens: model.contextTokens,
      maxTokens: model.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
      ...(providerConfig.authHeader !== undefined ? { authHeader: providerConfig.authHeader } : {}),
    },
    modelOutputLimitSource(model),
  );
}
