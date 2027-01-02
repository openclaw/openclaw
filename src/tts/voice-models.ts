import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString as normalizeLowercaseString,
  normalizeOptionalString as normalizeString,
} from "@openclaw/normalization-core/string-coerce";

export type VoiceModelRef = {
  provider: string;
  model: string;
  timeoutMs?: number;
};

export type VoiceModelProvider = {
  id: string;
  aliases?: readonly string[];
  label?: string;
  defaultModel?: string | null;
  models?: readonly string[];
};

export type VoiceProviderCandidate = {
  provider: string;
  voiceModel?: VoiceModelRef;
};

function parseVoiceModelRef(value: unknown): VoiceModelRef | undefined {
  const parsed = typeof value === "string" ? parseModelCatalogRef(value) : null;
  return parsed ? { provider: parsed.provider, model: parsed.modelId } : undefined;
}

export function providerMatchesId(provider: VoiceModelProvider, providerId?: string): boolean {
  const normalized = normalizeLowercaseString(providerId);
  return Boolean(
    normalized &&
    [provider.id, ...(provider.aliases ?? [])].some(
      (id) => normalizeLowercaseString(id) === normalized,
    ),
  );
}

export function voiceProviderSupportsModel(
  provider: VoiceModelProvider | undefined,
  model: unknown,
): boolean {
  if (!provider) {
    return false;
  }
  const normalizedModel = normalizeString(model);
  return [provider.defaultModel, ...(provider.models ?? [])].some(
    (candidate) => normalizeString(candidate) === normalizedModel,
  );
}

export function resolveVoiceModelRefs(config: unknown): VoiceModelRef[] {
  if (typeof config === "string") {
    const parsed = parseVoiceModelRef(config);
    return parsed ? [parsed] : [];
  }
  const voiceModel = asOptionalRecord(config);
  if (!voiceModel) {
    return [];
  }
  const timeoutMs = floorPositiveFiniteNumber(voiceModel.timeoutMs);
  const refs: VoiceModelRef[] = [];
  const addRef = (value: unknown) => {
    const parsed = parseVoiceModelRef(value);
    if (parsed) {
      refs.push({ ...parsed, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    }
  };
  addRef(voiceModel.primary);
  if (Array.isArray(voiceModel.fallbacks)) {
    for (const fallback of voiceModel.fallbacks) {
      addRef(fallback);
    }
  }
  return refs;
}

export function resolveSupportedVoiceModelRefs(params: {
  config: unknown;
  providers: readonly VoiceModelProvider[];
  providerId?: string;
}): VoiceModelRef[] {
  return resolveVoiceModelRefs(params.config).flatMap((ref) => {
    const provider = params.providers.find((entry) => providerMatchesId(entry, ref.provider));
    if (!provider || (params.providerId && !providerMatchesId(provider, params.providerId))) {
      return [];
    }
    return voiceProviderSupportsModel(provider, ref.model)
      ? [{ ...ref, provider: provider.id }]
      : [];
  });
}

export function getVoiceProviderConfig<TConfig extends Record<string, unknown>>(params: {
  providerConfigs: Record<string, TConfig | undefined>;
  provider: VoiceModelProvider;
  configuredProviderId?: string;
}): TConfig {
  const candidates = [
    normalizeString(params.configuredProviderId),
    params.provider.id,
    ...(params.provider.aliases ?? []),
  ].filter((key): key is string => Boolean(key));
  const configuredKeys = Object.keys(params.providerConfigs);
  for (const candidate of candidates) {
    if (Object.hasOwn(params.providerConfigs, candidate)) {
      return params.providerConfigs[candidate] ?? ({} as TConfig);
    }
    const normalizedCandidate = normalizeLowercaseString(candidate);
    const matchingKey = configuredKeys.find(
      (key) => normalizeLowercaseString(key) === normalizedCandidate,
    );
    if (matchingKey) {
      return params.providerConfigs[matchingKey] ?? ({} as TConfig);
    }
  }
  return {} as TConfig;
}
