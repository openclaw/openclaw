import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import {
  normalizeMediaExecutionProviderId,
  normalizeMediaProviderId,
} from "../../packages/media-understanding-common/src/provider-id.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";
import { stripRedundantProviderPrefix } from "../shared/model-key.js";
import type {
  MediaUnderstandingCapability,
  MediaUnderstandingCapabilityRegistry,
} from "./types.js";

const MEDIA_CAPABILITIES = ["audio", "image", "video"] as const;

function isMediaCapability(value: unknown): value is MediaUnderstandingCapability {
  return typeof value === "string" && (MEDIA_CAPABILITIES as readonly string[]).includes(value);
}

export function resolveConfiguredMediaEntryCapabilities(
  entry: MediaUnderstandingModelConfig,
): MediaUnderstandingCapability[] | undefined {
  if (!Array.isArray(entry.capabilities)) {
    return undefined;
  }
  const capabilities = entry.capabilities.filter(isMediaCapability);
  return capabilities.length > 0 ? capabilities : undefined;
}

export function resolveEffectiveMediaEntryCapabilities(params: {
  entry: MediaUnderstandingModelConfig;
  providerRegistry: MediaUnderstandingCapabilityRegistry;
}): MediaUnderstandingCapability[] | undefined {
  const configured = resolveConfiguredMediaEntryCapabilities(params.entry);
  if (configured) {
    return configured;
  }
  if ((params.entry.type ?? (params.entry.command ? "cli" : "provider")) === "cli") {
    return undefined;
  }
  const providerId = normalizeMediaProviderId(params.entry.provider ?? "");
  if (!providerId) {
    return undefined;
  }
  const provider = params.providerRegistry.get(providerId);
  return provider?.sharedEntryCapabilities === undefined
    ? provider?.capabilities
    : provider.sharedEntryCapabilities.filter((capability) =>
        provider.capabilities?.includes(capability),
      );
}

export function matchesImageEntryCapability(params: {
  entry: MediaUnderstandingModelConfig;
  providerRegistry: MediaUnderstandingCapabilityRegistry;
}): boolean {
  const capabilities = resolveEffectiveMediaEntryCapabilities(params);
  return capabilities?.includes("image") ?? false;
}

export function mediaModelMatchRank(
  provider: string,
  configuredModel: string | undefined,
  requestedModel: string,
): 0 | 1 | 2 {
  const model = configuredModel?.trim();
  const requested = requestedModel.trim();
  if (!model || !requested) {
    return 0;
  }
  const configured = stripRedundantProviderPrefix(provider, model);
  const wanted = stripRedundantProviderPrefix(provider, requested);
  if (configured === wanted) {
    return 2;
  }
  if (provider === "ollama" && (/:latest$/iu.test(configured) || /:latest$/iu.test(wanted))) {
    const ollama = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
      getOllamaLatestDedupeKey?: (name: string) => string;
    }>({ dirName: "ollama", artifactCandidates: ["provider-policy-api.js"] });
    if (
      typeof ollama?.getOllamaLatestDedupeKey === "function" &&
      ollama.getOllamaLatestDedupeKey(configured) === ollama.getOllamaLatestDedupeKey(wanted)
    ) {
      return 1;
    }
  }
  return normalizeConfiguredProviderCatalogModelId(provider, configured) ===
    normalizeConfiguredProviderCatalogModelId(provider, wanted)
    ? 1
    : 0;
}

export function preferredMediaModelRank(
  entry: MediaUnderstandingModelConfig,
  preferred: string,
  pinned = false,
): number {
  if (entry.type === "cli" || entry.command) {
    return preferred === `cli:${entry.command ?? ""}` ? 6 : 0;
  }
  const model = entry.model?.trim();
  if (!model) {
    return preferred === `provider:${entry.provider?.trim() ?? ""}` ? 6 : 0;
  }
  const configuredProvider = entry.provider?.trim() ?? "";
  if (preferred === `${configuredProvider}/${model}`) {
    return 6;
  }
  const provider = normalizeMediaExecutionProviderId(configuredProvider);
  const slash = preferred.indexOf("/");
  if (slash !== -1 && normalizeMediaExecutionProviderId(preferred.slice(0, slash)) === provider) {
    const match = mediaModelMatchRank(provider, model, preferred.slice(slash + 1));
    if (match) {
      return 3 + match;
    }
  }
  return !pinned && preferred === model ? 3 : mediaModelMatchRank(provider, model, preferred);
}
