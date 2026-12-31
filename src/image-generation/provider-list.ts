import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ImageGenerationProvider } from "./provider-types.js";

export function imageProviderForListing(
  provider: ImageGenerationProvider,
  cfg: OpenClawConfig = {},
): ImageGenerationProvider {
  const resolve = provider.resolveModelAlias;
  if (!resolve || !provider.models) {
    return provider;
  }
  return { ...provider, models: [...new Set(provider.models.map((model) => resolve(model, cfg)))] };
}
