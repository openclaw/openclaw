import { resolveOpenAICompletionsCompat } from "@openclaw/ai/internal/openai-completions-compat";
import { extractToolSchemaModelCompat } from "@openclaw/ai/internal/tool-schema";
import {
  modelTransportRoutesPhysicallyMatch,
  normalizeModelTransportBaseUrl,
} from "../agents/model-compat-catalog.js";
import { resolveProviderRequestCapabilities } from "../agents/provider-attribution.js";
import { getModelProviderRequestRouteFacts } from "../agents/provider-request-config.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { Model } from "../llm/types.js";
import type { PluginMetadataSnapshotOwnerMaps } from "./plugin-metadata-snapshot.types.js";
// Tool-schema compat predicates moved into @openclaw/ai (agent-tools-parameter-schema);
// re-export so existing core/plugin callers keep one canonical import site.
export { resolveUnsupportedToolSchemaKeywords } from "@openclaw/ai/internal/tool-schema";

export function extractModelCompat(
  modelOrCompat: { compat?: unknown } | ModelCompatConfig | undefined,
): ModelCompatConfig | undefined {
  return extractToolSchemaModelCompat(modelOrCompat);
}

/** @deprecated Provider-owned model compat helper; do not use from third-party plugins. */
export function applyModelCompatPatch<T extends { compat?: ModelCompatConfig }>(
  model: T,
  patch: Partial<ModelCompatConfig> & Record<string, unknown>,
): T {
  const nextCompat = { ...model.compat, ...patch } as ModelCompatConfig;
  const currentCompat = model.compat as (Record<string, unknown> & ModelCompatConfig) | undefined;
  if (
    model.compat &&
    Object.entries(patch).every(([key, value]) => currentCompat?.[key] === value)
  ) {
    return model;
  }
  return {
    ...model,
    compat: nextCompat,
  };
}

export function hasToolSchemaProfile(
  modelOrCompat: { compat?: unknown } | ModelCompatConfig | undefined,
  profile: string,
): boolean {
  return extractModelCompat(modelOrCompat)?.toolSchemaProfile === profile;
}

export function resolveToolCallArgumentsEncoding(
  modelOrCompat: { compat?: unknown } | ModelCompatConfig | undefined,
): ModelCompatConfig["toolCallArgumentsEncoding"] | undefined {
  return extractModelCompat(modelOrCompat)?.toolCallArgumentsEncoding;
}

function isOpenAiCompletionsModel(model: Model): model is Model<"openai-completions">;
function isOpenAiCompletionsModel(model: ModelProviderConfig): boolean;
function isOpenAiCompletionsModel(model: Model | ModelProviderConfig): boolean {
  return model.api === "openai-completions";
}

export function needsServingContextDiscovery(provider: ModelProviderConfig): boolean {
  return (
    provider.auth === "none" &&
    isOpenAiCompletionsModel(provider) &&
    Boolean(provider.baseUrl) &&
    provider.models?.some(
      (model) =>
        model.contextWindow === undefined && modelTransportRoutesPhysicallyMatch(provider, model),
    )
  );
}

export function normalizeModelCompat(
  model: Model,
  providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps,
): Model {
  const baseUrl = model.baseUrl ?? "";

  const normalized = normalizeModelTransportBaseUrl(model.api, baseUrl);
  if (normalized !== baseUrl) {
    return { ...model, baseUrl: normalized };
  }

  if (!isOpenAiCompletionsModel(model)) {
    return model;
  }

  const compat = model.compat ?? undefined;
  if (!baseUrl) {
    return model;
  }
  const resolvedProviderMetadataOwners =
    providerMetadataOwners ?? getModelProviderRequestRouteFacts(model)?.providerMetadataOwners;
  // Metadata supplies its capability resolver explicitly; only execution facades
  // install the transport host, which would pull runtime into plugin discovery.
  const resolved = resolveOpenAICompletionsCompat(model, (input) =>
    resolveProviderRequestCapabilities({
      ...input,
      ...(resolvedProviderMetadataOwners
        ? { providerMetadataOwners: resolvedProviderMetadataOwners }
        : {}),
    }),
  );
  if (
    resolved.supportsDeveloperRole &&
    resolved.supportsUsageInStreaming &&
    resolved.supportsStrictMode
  ) {
    return model;
  }
  const patch = {
    ...(compat?.supportsDeveloperRole === undefined
      ? { supportsDeveloperRole: resolved.supportsDeveloperRole }
      : {}),
    ...(compat?.supportsUsageInStreaming === undefined
      ? { supportsUsageInStreaming: resolved.supportsUsageInStreaming }
      : {}),
    ...(compat?.supportsStrictMode === undefined
      ? { supportsStrictMode: resolved.supportsStrictMode }
      : {}),
  };
  if (Object.keys(patch).length === 0) {
    return model;
  }

  return {
    ...model,
    compat: { ...compat, ...patch },
  } as typeof model;
}
