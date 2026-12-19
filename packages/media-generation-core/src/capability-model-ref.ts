import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type CapabilityModelProviderCandidate = {
  id: string;
  aliases?: readonly string[];
  defaultModel?: string | null;
  models?: readonly string[];
};

export type CapabilityModelRef = {
  provider: string;
  model: string;
};

type ProviderIdNormalizer = (value: string) => string | undefined;

function normalizeProviderForMatch(
  value: string | undefined,
  normalizeProviderId: ProviderIdNormalizer | undefined,
): string | undefined {
  const normalized = normalizeOptionalString(value);
  return normalized && normalizeProviderId ? normalizeProviderId(normalized) : normalized;
}

/** Orders configured provider defaults, keeping the preferred provider and aliases first. */
export function buildCapabilityProviderDefaultRefs(params: {
  providers: readonly CapabilityModelProviderCandidate[];
  preferredProvider: string;
  normalizeProviderId?: ProviderIdNormalizer;
}): string[] {
  const defaults = new Map<string, { ref: string; aliases: readonly string[] }>();
  for (const provider of params.providers) {
    const providerId = normalizeOptionalString(provider.id);
    const modelId = normalizeOptionalString(provider.defaultModel);
    if (!providerId || !modelId || defaults.has(providerId)) {
      continue;
    }
    defaults.set(providerId, {
      ref: `${providerId}/${modelId}`,
      aliases: provider.aliases ?? [],
    });
  }

  const preferred = normalizeProviderForMatch(params.preferredProvider, params.normalizeProviderId);
  const prioritized: string[] = [];
  const remaining: string[] = [];
  // Preserve the original default string sort's UTF-16 ordering.
  for (const [providerId, entry] of [...defaults].toSorted(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const matchesPreferred =
      preferred !== undefined &&
      (normalizeProviderForMatch(providerId, params.normalizeProviderId) === preferred ||
        entry.aliases.some(
          (alias) => normalizeProviderForMatch(alias, params.normalizeProviderId) === preferred,
        ));
    (matchesPreferred ? prioritized : remaining).push(entry.ref);
  }
  return [...prioritized, ...remaining];
}

/** Finds a provider by id or alias using the caller's provider-id normalization rules. */
export function findCapabilityProviderById<T extends CapabilityModelProviderCandidate>(params: {
  providers: readonly T[];
  providerId?: string;
  normalizeProviderId?: ProviderIdNormalizer;
}): T | undefined {
  const selectedProvider = normalizeProviderForMatch(params.providerId, params.normalizeProviderId);
  if (!selectedProvider) {
    return undefined;
  }
  return params.providers.find((provider) => {
    const providerId = normalizeProviderForMatch(provider.id, params.normalizeProviderId);
    return (
      providerId === selectedProvider ||
      (provider.aliases ?? []).some(
        (alias) =>
          normalizeProviderForMatch(alias, params.normalizeProviderId) === selectedProvider,
      )
    );
  });
}

/** Resolves a bare model name to the provider that advertises it for this capability. */
export function resolveCapabilityProviderModelOnlyRef(params: {
  providers: readonly CapabilityModelProviderCandidate[];
  raw?: string;
  requireUniqueProvider?: boolean;
}): CapabilityModelRef | null {
  const model = normalizeOptionalString(params.raw);
  if (!model) {
    return null;
  }
  let match: CapabilityModelRef | null = null;
  for (const candidate of params.providers) {
    const models = [candidate.defaultModel, ...(candidate.models ?? [])];
    if (!models.some((entry) => normalizeOptionalString(entry) === model)) {
      continue;
    }
    if (match && match.provider !== candidate.id) {
      throw new Error(
        `Multiple providers list ${model}. Choose a provider/model reference such as ${match.provider}/${model} or ${candidate.id}/${model}.`,
      );
    }
    match = { provider: candidate.id, model };
    if (!params.requireUniqueProvider) {
      break;
    }
  }
  return match;
}

/** Resolves provider/model refs first, then falls back to model-only catalog matching. */
export function resolveCapabilityModelRefForProviders(params: {
  providers: readonly CapabilityModelProviderCandidate[];
  raw?: string;
  requireUniqueProvider?: boolean;
  parseModelRef: (raw: string | undefined) => CapabilityModelRef | null;
  normalizeProviderId?: ProviderIdNormalizer;
}): CapabilityModelRef | null {
  const raw = normalizeOptionalString(params.raw);
  if (!raw) {
    return null;
  }
  const parsed = params.parseModelRef(raw);
  if (
    parsed &&
    findCapabilityProviderById({
      providers: params.providers,
      providerId: parsed.provider,
      normalizeProviderId: params.normalizeProviderId,
    })
  ) {
    return parsed;
  }
  return (
    resolveCapabilityProviderModelOnlyRef({
      providers: params.providers,
      requireUniqueProvider: params.requireUniqueProvider,
      raw,
    }) ?? parsed
  );
}
