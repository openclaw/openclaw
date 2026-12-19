import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
} from "../config/types.tools.js";

export type ProviderRequestContextParams = {
  cfg: OpenClawConfig;
  entry: MediaUnderstandingModelConfig;
  config?: MediaUnderstandingConfig;
  providerId: string;
};

export function resolveProviderRequestEndpoint(params: ProviderRequestContextParams) {
  const providerConfig = findNormalizedProviderValue(
    params.cfg.models?.providers,
    params.providerId,
  );
  const baseUrl = params.entry.baseUrl ?? params.config?.baseUrl ?? providerConfig?.baseUrl;
  return { providerConfig, baseUrl };
}
