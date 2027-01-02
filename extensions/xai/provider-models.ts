import type {
  ProviderResolveDynamicModelContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import { normalizeModelCompat } from "openclaw/plugin-sdk/provider-model-shared";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  buildXaiCatalogModels,
  resolveXaiForwardCompatDefinition,
  XAI_BASE_URL,
} from "./model-definitions.js";
import { normalizeXaiModelId, XAI_GROK_5_BETA } from "./model-id.js";
import { resolveXaiBundledModelForRoute } from "./provider-routing.js";
import { applyXaiRuntimeModelCompat } from "./runtime-model-compat.js";

const XAI_MODERN_MODEL_PREFIXES = buildXaiCatalogModels().map(({ id }) => id);

export function isModernXaiModel(modelId: string): boolean {
  const normalized = normalizeXaiModelId(modelId.trim());
  const lower = normalizeOptionalLowercaseString(normalized) ?? "";
  if (!lower || lower.includes("multi-agent")) {
    return false;
  }
  return (
    lower === XAI_GROK_5_BETA ||
    lower.startsWith("grok-4.20") ||
    XAI_MODERN_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

export function resolveXaiForwardCompatModel(params: {
  providerId: string;
  ctx: ProviderResolveDynamicModelContext;
}) {
  const bundled = resolveXaiForwardCompatDefinition(params.ctx.modelId);
  if (!bundled) {
    return undefined;
  }
  const baseUrl = normalizeOptionalString(params.ctx.providerConfig?.baseUrl) ?? XAI_BASE_URL;
  const definition = resolveXaiBundledModelForRoute(bundled, baseUrl);
  return applyXaiRuntimeModelCompat(
    normalizeModelCompat({
      id: definition.id,
      name: definition.name,
      api: params.ctx.providerConfig?.api ?? "openai-responses",
      provider: params.providerId,
      baseUrl,
      reasoning: definition.reasoning,
      input: definition.input,
      cost: definition.cost,
      contextWindow: definition.contextWindow,
      maxTokens: definition.maxTokens,
    } as ProviderRuntimeModel),
  );
}
