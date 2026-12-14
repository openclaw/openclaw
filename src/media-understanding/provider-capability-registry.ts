import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolvePluginCapabilityProvider } from "../plugins/capability-provider-runtime.js";
import {
  listImageCapableConfiguredProviders,
  resolveConfiguredMediaProviderCapabilities,
} from "./config-provider-models.js";
import { resolveConfiguredMediaEntryCapabilities } from "./entry-capabilities.js";
import type { MediaUnderstandingCapabilityRegistry } from "./types.js";

export function buildMediaUnderstandingCapabilityRegistry(
  cfg?: OpenClawConfig,
): MediaUnderstandingCapabilityRegistry {
  const registry: MediaUnderstandingCapabilityRegistry = new Map();
  const providerIds = new Set<string>();
  for (const entry of cfg?.tools?.media?.models ?? []) {
    if (
      typeof entry?.provider === "string" &&
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
      !resolveConfiguredMediaEntryCapabilities(entry)
    ) {
      const providerId = normalizeMediaProviderId(entry.provider);
      if (providerId) {
        providerIds.add(providerId);
      }
    }
  }
  for (const providerId of providerIds) {
    const provider = resolvePluginCapabilityProvider({
      key: "mediaUnderstandingProviders",
      providerId,
      cfg,
    });
    if (provider) {
      registry.set(normalizeMediaProviderId(provider.id), {
        capabilities: resolveConfiguredMediaProviderCapabilities(provider, cfg),
        sharedEntryCapabilities: provider.sharedEntryCapabilities,
      });
    }
  }
  for (const configuredId of listImageCapableConfiguredProviders(cfg)) {
    const providerId = normalizeMediaProviderId(configuredId);
    if (providerIds.has(providerId) && !registry.has(providerId)) {
      registry.set(providerId, { capabilities: ["image"] });
    }
  }
  return registry;
}
