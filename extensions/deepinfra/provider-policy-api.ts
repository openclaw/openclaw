import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-types";

export function normalizeConfig(params: {
  provider: string;
  providerConfig: ModelProviderConfig;
}): ModelProviderConfig {
  return params.providerConfig;
}
