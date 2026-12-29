import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ImageGenerationProvider } from "../image-generation/provider-types.js";
import { withAcquiredPluginCapabilityProviders } from "../plugins/capability-provider-acquisition.js";
import { createMediaProviderRegistry } from "./provider-registry.js";

export const {
  listProviders: listImageGenerationProviders,
  getProvider: getImageGenerationProvider,
} = createMediaProviderRegistry("imageGenerationProviders");

export const {
  listProviders: listMusicGenerationProviders,
  getProvider: getMusicGenerationProvider,
} = createMediaProviderRegistry("musicGenerationProviders");

export const {
  listProviders: listVideoGenerationProviders,
  getProvider: getVideoGenerationProvider,
} = createMediaProviderRegistry("videoGenerationProviders");

export function withImageGenerationProviders<T>(
  cfg: OpenClawConfig,
  run: (providers: ImageGenerationProvider[]) => T | Promise<T>,
): Promise<T> {
  return withAcquiredPluginCapabilityProviders({ key: "imageGenerationProviders", cfg }, run);
}
