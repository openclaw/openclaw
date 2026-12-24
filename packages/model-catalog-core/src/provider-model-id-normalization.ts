import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { parseModelCatalogRef } from "./model-catalog-refs.js";
import {
  normalizeGooglePreviewModelId,
  normalizeHostedGoogleModelId,
  normalizeTogetherModelId,
} from "./provider-model-id-normalize.js";

export type ManifestModelIdNormalizationProvider = {
  aliases?: Record<string, string>;
  stripPrefixes?: string[];
  prefixWhenBare?: string;
  prefixWhenBareAfterAliasStartsWith?: {
    modelPrefix: string;
    prefix: string;
  }[];
};

export type ManifestModelIdNormalizationRecord = {
  modelIdNormalization?: {
    providers?: Record<string, ManifestModelIdNormalizationProvider>;
  };
};

let currentManifestModelIdNormalizationPolicies:
  | ReadonlyMap<string, ManifestModelIdNormalizationProvider>
  | undefined;

export function collectManifestModelIdNormalizationPolicies(
  plugins: readonly ManifestModelIdNormalizationRecord[],
): Map<string, ManifestModelIdNormalizationProvider> {
  const policies = new Map<string, ManifestModelIdNormalizationProvider>();
  for (const plugin of plugins) {
    for (const [provider, policy] of Object.entries(plugin.modelIdNormalization?.providers ?? {})) {
      policies.set(normalizeLowercaseStringOrEmpty(provider), policy);
    }
  }
  return policies;
}

/** Replace the process-local manifest normalization policy snapshot. */
export function setCurrentManifestModelIdNormalizationPolicies(
  policies: ReadonlyMap<string, ManifestModelIdNormalizationProvider> | undefined,
): void {
  currentManifestModelIdNormalizationPolicies = policies;
}

/** Join a provider prefix and model id with exactly one slash. */
function formatPrefixedModelId(prefix: string, modelId: string): string {
  return `${prefix.replace(/\/+$/u, "")}/${modelId.replace(/^\/+/u, "")}`;
}

function resolveModelAlias(aliases: Record<string, string> | undefined, model: string): string {
  const key = normalizeLowercaseStringOrEmpty(model);
  return aliases && Object.hasOwn(aliases, key) ? (aliases[key] ?? model) : model;
}

export function stripSelfProviderModelPrefix(provider: string, model: string): string {
  const prefix = `${normalizeLowercaseStringOrEmpty(provider)}/`;
  const trimmed = model.trim();
  return normalizeLowercaseStringOrEmpty(trimmed).startsWith(prefix)
    ? trimmed.slice(prefix.length)
    : model;
}

export function normalizeProviderModelIdWithPolicies(params: {
  provider: string;
  policies: ReadonlyMap<string, ManifestModelIdNormalizationProvider>;
  context: {
    modelId: string;
  };
}): string | undefined {
  const policy = params.policies.get(normalizeLowercaseStringOrEmpty(params.provider));
  if (!policy) {
    return undefined;
  }

  let modelId = params.context.modelId.trim();
  if (!modelId) {
    return modelId;
  }

  for (const prefix of policy.stripPrefixes ?? []) {
    const normalizedPrefix = normalizeLowercaseStringOrEmpty(prefix);
    if (normalizedPrefix && normalizeLowercaseStringOrEmpty(modelId).startsWith(normalizedPrefix)) {
      modelId = modelId.slice(normalizedPrefix.length);
      break;
    }
  }

  modelId = resolveModelAlias(policy.aliases, modelId);

  if (!modelId.includes("/")) {
    for (const rule of policy.prefixWhenBareAfterAliasStartsWith ?? []) {
      if (normalizeLowercaseStringOrEmpty(modelId).startsWith(rule.modelPrefix.toLowerCase())) {
        return formatPrefixedModelId(rule.prefix, modelId);
      }
    }
    if (policy.prefixWhenBare) {
      return formatPrefixedModelId(policy.prefixWhenBare, modelId);
    }
  }

  return modelId;
}

export function normalizeBuiltInProviderModelId(provider: string, model: string): string {
  const normalizedProvider = normalizeLowercaseStringOrEmpty(provider);
  if (
    normalizedProvider === "google" ||
    normalizedProvider === "google-gemini-cli" ||
    normalizedProvider === "google-vertex"
  ) {
    return normalizeGooglePreviewModelId(model);
  }
  if (normalizedProvider === "openrouter" || normalizedProvider === "nvidia") {
    const trimmed = model.trim();
    return trimmed && !trimmed.includes("/") ? `${normalizedProvider}/${trimmed}` : model;
  }
  if (normalizedProvider === "anthropic") {
    // Mirror the Anthropic manifest aliases for callers that skip manifest normalization.
    const anthropicAliases: Record<string, string> = {
      fable: "claude-fable-5-1",
      "fable-5": "claude-fable-5",
      "fable-5.1": "claude-fable-5-1",
      "fable-5-1": "claude-fable-5-1",
      haiku: "claude-haiku-5-5",
      "haiku-5.5": "claude-haiku-5-5",
      "haiku-5-5": "claude-haiku-5-5",
      "opus-5.6": "claude-opus-5-6",
      "opus-5-6": "claude-opus-5-6",
      "opus-5.5": "claude-opus-5-5",
      "opus-5-5": "claude-opus-5-5",
      "opus-5": "claude-opus-5",
      opus: "claude-opus-5-6",
      "opus-4.8": "claude-opus-4-8",
      "opus-4.7": "claude-opus-4-7",
      "opus-4.6": "claude-opus-4-6",
      "mythos-5": "claude-mythos-5",
      "sonnet-5.6": "claude-sonnet-5-6",
      "sonnet-5-6": "claude-sonnet-5-6",
      "sonnet-5.5": "claude-sonnet-5-5",
      "sonnet-5-5": "claude-sonnet-5-5",
      "sonnet-5": "claude-sonnet-5",
      sonnet: "claude-sonnet-5-6",
      "sonnet-4.6": "claude-sonnet-4-6",
    };
    const providerModel = stripSelfProviderModelPrefix(normalizedProvider, model);
    return resolveModelAlias(anthropicAliases, providerModel);
  }
  if (normalizedProvider === "vercel-ai-gateway") {
    const vercelAliases: Record<string, string> = {
      "opus-4.6": "claude-opus-4-6",
      "sonnet-5": "claude-sonnet-5",
      sonnet: "claude-sonnet-4-6",
      "sonnet-4.6": "claude-sonnet-4-6",
    };
    const aliased = resolveModelAlias(vercelAliases, model);
    return normalizeLowercaseStringOrEmpty(aliased).startsWith("claude-")
      ? `anthropic/${aliased}`
      : aliased;
  }
  if (normalizedProvider === "huggingface") {
    const prefix = "huggingface/";
    return normalizeLowercaseStringOrEmpty(model).startsWith(prefix)
      ? model.slice(prefix.length)
      : model;
  }
  if (normalizedProvider === "xai") {
    const xaiAliases: Record<string, string> = {
      "grok-4.3-latest": "grok-4.3",
      "grok-4.5-latest": "grok-4.5",
      "grok-build-latest": "grok-4.5",
      "grok-4-fast-reasoning": "grok-4-fast",
      "grok-4-1-fast-reasoning": "grok-4-1-fast",
    };
    return resolveModelAlias(xaiAliases, model);
  }
  if (normalizedProvider === "together") {
    return normalizeTogetherModelId(model);
  }
  return model;
}

export function normalizeStaticProviderModelIdWithPolicies(
  provider: string,
  model: string,
  policies?: ReadonlyMap<string, ManifestModelIdNormalizationProvider>,
): string {
  const normalizedProvider = normalizeLowercaseStringOrEmpty(provider);
  const manifestModelId = policies
    ? (normalizeProviderModelIdWithPolicies({
        provider: normalizedProvider,
        policies,
        context: {
          modelId: model,
        },
      }) ?? model)
    : model;
  return normalizeBuiltInProviderModelId(normalizedProvider, manifestModelId);
}

/** Normalize a configured provider/model catalog reference using current policies. */
export function normalizeConfiguredProviderCatalogModelId(
  provider: string,
  model: string,
  policies = currentManifestModelIdNormalizationPolicies,
): string {
  const providerModel = normalizeStaticProviderModelIdWithPolicies(provider, model, policies);
  return normalizeConfiguredProviderCatalogModelRef(providerModel);
}

/** Normalize embedded Google model aliases inside provider/model catalog refs. */
export function normalizeConfiguredProviderCatalogModelRef(providerModel: string): string {
  if (providerModel.startsWith("google/")) {
    return normalizeHostedGoogleModelId(providerModel);
  }
  const parsed = parseModelCatalogRef(providerModel);
  if (!parsed?.modelId.startsWith("google/")) {
    return providerModel;
  }
  const normalizedModelId = normalizeHostedGoogleModelId(parsed.modelId);
  return normalizedModelId === parsed.modelId
    ? providerModel
    : `${parsed.provider}/${normalizedModelId}`;
}
