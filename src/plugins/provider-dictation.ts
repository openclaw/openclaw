import type { ProviderPlugin } from "./provider-plugin.types.js";

export function resolveProviderDictationApi(
  factory: ProviderPlugin["createStreamFn"],
  model: { api?: string; provider: string; baseUrl?: string },
): string | undefined {
  if (!factory) {
    return model.api;
  }
  if ("customStreamApis" in factory && Array.isArray(factory.customStreamApis)) {
    return factory.customStreamApis.includes(model.api) ? undefined : model.api;
  }
  const select = "dictationAudioApi" in factory ? factory.dictationAudioApi : undefined;
  return typeof select === "function" && select(model) === model.api ? model.api : undefined;
}
