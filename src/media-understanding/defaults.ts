import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  normalizeMediaExecutionProviderId,
  normalizeMediaProviderId,
} from "../../packages/media-understanding-common/src/provider-id.js";
import type { OpenClawConfig } from "../config/types.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { listImageCapableConfiguredProviders } from "./config-provider-models.js";
import {
  resolveAutoMediaKeyProvidersFromRegistry,
  resolveDefaultMediaModelFromRegistry,
} from "./provider-registry-metadata.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import type { MediaUnderstandingCapability } from "./types.js";
export { CLI_OUTPUT_MAX_BUFFER } from "./defaults.constants.js";

const registriesByManifest = new WeakMap<
  PluginManifestRegistry,
  Map<string, MediaUnderstandingProvider>
>();

function buildMediaUnderstandingManifestMetadataRegistry(
  cfg?: OpenClawConfig,
  workspaceDir?: string,
  metadataSnapshot?: PluginMetadataSnapshot | null,
): Map<string, MediaUnderstandingProvider> {
  if (metadataSnapshot === null) {
    return new Map();
  }
  const snapshot =
    metadataSnapshot ??
    loadManifestMetadataSnapshot({
      config: cfg,
      env: process.env,
      ...(workspaceDir ? { workspaceDir } : {}),
    });
  const cached = registriesByManifest.get(snapshot.manifestRegistry);
  if (cached) {
    return cached;
  }
  const registry = new Map<string, MediaUnderstandingProvider>();
  for (const plugin of snapshot.plugins) {
    const declaredProviders = new Set(
      (plugin.contracts?.mediaUnderstandingProviders ?? []).map((providerId) =>
        normalizeMediaProviderId(providerId),
      ),
    );
    for (const [providerId, metadata] of Object.entries(
      plugin.mediaUnderstandingProviderMetadata ?? {},
    )) {
      const normalizedProviderId = normalizeMediaProviderId(providerId);
      if (!normalizedProviderId || !declaredProviders.has(normalizedProviderId)) {
        continue;
      }
      registry.set(normalizedProviderId, {
        id: normalizedProviderId,
        capabilities: metadata.capabilities,
        defaultModels: metadata.defaultModels,
        autoPriority: metadata.autoPriority,
        nativeDocumentInputs: metadata.nativeDocumentInputs,
        documentModels: metadata.documentModels,
      });
    }
  }
  registriesByManifest.set(snapshot.manifestRegistry, registry);
  return registry;
}

function resolveConfiguredImageProviderModel(params: {
  cfg?: OpenClawConfig;
  providerId: string;
}): string | undefined {
  const normalizedProviderId = normalizeMediaProviderId(params.providerId);
  for (const [providerKey, providerCfg] of Object.entries(params.cfg?.models?.providers ?? {})) {
    if (normalizeMediaProviderId(providerKey) !== normalizedProviderId) {
      continue;
    }
    const match = (providerCfg.models ?? []).find(
      (model) => Boolean(normalizeOptionalString(model.id)) && model.input?.includes("image"),
    );
    return normalizeOptionalString(match?.id);
  }
  return undefined;
}

function resolveConfiguredImageProviderIds(cfg?: OpenClawConfig): string[] {
  return uniqueStrings(
    listImageCapableConfiguredProviders(cfg).map(normalizeMediaExecutionProviderId),
  );
}

function isExecutionAliasProvider(providerId: string): boolean {
  return normalizeMediaProviderId(providerId) !== providerId;
}

export function resolveDefaultMediaModel(params: {
  providerId: string;
  capability: MediaUnderstandingCapability;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot | null;
  providerRegistry?: Map<string, MediaUnderstandingProvider>;
  includeConfiguredImageModels?: boolean;
}): string | undefined {
  if (!params.providerRegistry && params.includeConfiguredImageModels !== false) {
    const configuredImageModel =
      params.capability === "image"
        ? resolveConfiguredImageProviderModel({
            cfg: params.cfg,
            providerId: params.providerId,
          })
        : undefined;
    if (configuredImageModel) {
      return configuredImageModel;
    }
  }
  const registry =
    params.providerRegistry ??
    buildMediaUnderstandingManifestMetadataRegistry(
      params.cfg,
      params.workspaceDir,
      params.metadataSnapshot,
    );
  return resolveDefaultMediaModelFromRegistry({
    providerId: params.providerId,
    capability: params.capability,
    providerRegistry: registry,
  });
}

export function resolveAutoMediaKeyProviders(params: {
  capability: MediaUnderstandingCapability;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot | null;
  providerRegistry?: Map<string, MediaUnderstandingProvider>;
}): string[] {
  const registry =
    params.providerRegistry ??
    buildMediaUnderstandingManifestMetadataRegistry(
      params.cfg,
      params.workspaceDir,
      params.metadataSnapshot,
    );
  const prioritized = resolveAutoMediaKeyProvidersFromRegistry({
    capability: params.capability,
    providerRegistry: registry,
  });
  if (params.providerRegistry || params.capability !== "image") {
    return prioritized;
  }
  const configured = resolveConfiguredImageProviderIds(params.cfg);
  for (const providerId of configured.filter(isExecutionAliasProvider)) {
    const canonicalIndex = prioritized.indexOf(normalizeMediaProviderId(providerId));
    if (canonicalIndex >= 0) {
      prioritized.splice(canonicalIndex, 0, providerId);
    } else {
      prioritized.unshift(providerId);
    }
  }
  for (const providerId of configured.filter((id) => !isExecutionAliasProvider(id))) {
    prioritized.push(providerId);
  }
  return uniqueStrings(prioritized);
}

export function providerSupportsNativePdfDocument(params: {
  providerId: string;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
}): boolean {
  const registry = buildMediaUnderstandingManifestMetadataRegistry(params.cfg, params.workspaceDir);
  const provider = registry.get(normalizeMediaProviderId(params.providerId));
  return provider?.nativeDocumentInputs?.includes("pdf") ?? false;
}

export function resolveDocumentMediaModel(params: {
  providerId: string;
  mode: "textExtraction" | "image";
  cfg?: OpenClawConfig;
  workspaceDir?: string;
}): string | false | undefined {
  const registry = buildMediaUnderstandingManifestMetadataRegistry(params.cfg, params.workspaceDir);
  const provider = registry.get(normalizeMediaProviderId(params.providerId));
  const value = provider?.documentModels?.pdf?.[params.mode];
  if (value === false) {
    return false;
  }
  return normalizeOptionalString(value);
}
