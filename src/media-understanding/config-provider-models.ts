import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import type { OpenClawConfig } from "../config/types.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";

export function listImageCapableConfiguredProviders(cfg?: OpenClawConfig): string[] {
  return Object.entries(cfg?.models?.providers ?? {})
    .filter(
      ([id, provider]) =>
        id.trim() && (provider.models ?? []).some((model) => model.input?.includes("image")),
    )
    .map(([id]) => id);
}

export function resolveConfiguredMediaProviderCapabilities(
  provider: MediaUnderstandingProvider,
  cfg?: OpenClawConfig,
) {
  if (
    provider.inheritConfiguredImageCapability &&
    !provider.capabilities?.includes("image") &&
    listImageCapableConfiguredProviders(cfg).some(
      (id) => normalizeMediaProviderId(id) === normalizeMediaProviderId(provider.id),
    )
  ) {
    return [...(provider.capabilities ?? []), "image" as const];
  }
  return provider.capabilities;
}
