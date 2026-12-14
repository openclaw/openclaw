import { formatLiteralProviderPrefixedModelRef } from "../agents/model-ref-shared.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { t } from "../wizard/i18n/index.js";

export function formatKeepCurrentModelLabel(params: {
  configuredRaw?: string;
  configuredLabel: string;
  resolvedKey: string;
}): string {
  return params.configuredRaw
    ? t("wizard.model.keepCurrent", { value: params.configuredLabel })
    : t("wizard.model.keepCurrentDefault", { value: params.resolvedKey });
}

export function formatModelRefLabel(params: {
  provider: string;
  model: string;
  key: string;
  literalPrefixProviders: Set<string>;
}): string {
  const providerId = normalizeProviderId(params.provider);
  const modelId = params.model.trim().toLowerCase();
  return providerId &&
    params.literalPrefixProviders.has(providerId) &&
    modelId.startsWith(`${providerId}/`)
    ? formatLiteralProviderPrefixedModelRef(params.provider, params.key)
    : params.key;
}
