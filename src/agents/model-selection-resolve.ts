import { type ModelRef, normalizeProviderId } from "./model-ref-shared.js";
import {
  buildModelAliasIndex,
  getModelRefStatus,
  resolveAllowedModelRefFromAliasIndex,
  resolveModelRefFromString,
} from "./model-selection-shared.js";

export {
  buildModelAliasIndex,
  getModelRefStatus,
  normalizeModelSelection,
  resolveConfiguredModelRef,
  resolveHooksGmailModel,
  resolveModelRefFromString,
} from "./model-selection-shared.js";

export function resolveModelAliasFromPair(
  params: Omit<Parameters<typeof resolveModelRefFromString>[0], "raw"> & {
    provider: string;
    model: string;
  },
): ModelRef | null {
  const bareAlias = resolveModelRefFromString({
    ...params,
    raw: params.model,
    defaultProvider: params.provider,
  });
  const providerAlias = resolveModelRefFromString({
    ...params,
    raw: `${params.provider}/${params.model}`,
  });
  if (providerAlias?.alias) {
    return providerAlias.ref;
  }
  const provider = normalizeProviderId(params.provider);
  return bareAlias?.alias &&
    (normalizeProviderId(bareAlias.ref.provider) === provider ||
      provider === normalizeProviderId(params.defaultProvider))
    ? bareAlias.ref
    : null;
}

export { resolveConfiguredModelFallbacks } from "./model-selection-config.js";

export function resolveAllowedModelRefCore(
  params: Omit<Parameters<typeof getModelRefStatus>[0], "ref"> & { raw: string },
): ReturnType<typeof resolveAllowedModelRefFromAliasIndex> {
  return resolveAllowedModelRefFromAliasIndex({
    ...params,
    aliasIndex: buildModelAliasIndex(params),
    getStatus: (ref) => getModelRefStatus({ ...params, ref }),
  });
}
