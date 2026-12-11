import { clampTimerTimeoutMs } from "../../packages/normalization-core/src/number-coercion.js";
import { asNonArrayRecord } from "../../packages/normalization-core/src/record-coerce.js";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "../../packages/normalization-core/src/string-coerce.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig, ResolvedTtsPersona, TtsProvider } from "../config/types.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { compareSpeechProviderOrder } from "./provider-registry-core.js";
import {
  canonicalizeSpeechProviderId,
  getSpeechProvider,
  listSpeechProviders,
  normalizeSpeechProviderId,
} from "./provider-registry.js";
import { withSpeakerSelectionCompat } from "./speaker.js";
import type { SpeechProviderConfig } from "./tts-runtime-types.js";
import {
  DEFAULT_TTS_TIMEOUT_MS,
  asProviderConfig,
  normalizeConfiguredSpeechProviderId,
  readTtsPrefs as readPrefs,
  readTtsPrefsAsync,
  resolveModelOverridePolicy,
  resolveTtsPersonaFromPrefs,
  type ResolvedTtsConfig,
  type TtsUserPrefs,
} from "./tts-settings.js";
import {
  resolvePrimaryVoiceProviderCandidate,
  resolveSupportedVoiceModelRefs,
  resolveVoiceModelRefs,
  resolveVoiceProviderCandidates,
  voiceProviderSupportsModel,
  type VoiceModelRef,
  type VoiceProviderCandidate,
} from "./voice-models.js";

export type TtsProviderRegistry = {
  runtimeConfig?: OpenClawConfig;
  canonicalizeSpeechProviderId: typeof canonicalizeSpeechProviderId;
  getSpeechProvider: typeof getSpeechProvider;
  listSpeechProviders: typeof listSpeechProviders;
};

const defaultProviderRegistry: TtsProviderRegistry = {
  canonicalizeSpeechProviderId,
  getSpeechProvider,
  listSpeechProviders,
};

function resolveProviderRuntimeConfig(
  cfg: OpenClawConfig,
  registry: TtsProviderRegistry,
): OpenClawConfig {
  return registry.runtimeConfig ?? selectLiveRuntimeConfig(cfg);
}

function resolvePositiveTimeoutMs(timeoutMs: number | undefined): number | undefined {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? clampTimerTimeoutMs(timeoutMs)
    : undefined;
}

export function resolveSpeechProviderTimeoutMs(params: {
  timeoutMs?: number;
  config: ResolvedTtsConfig;
  provider: Pick<SpeechProviderPlugin, "defaultTimeoutMs">;
}): number {
  if (params.timeoutMs !== undefined) {
    return resolvePositiveTimeoutMs(params.timeoutMs) ?? params.config.timeoutMs;
  }
  if (params.config.timeoutMsSource !== "default") {
    return resolvePositiveTimeoutMs(params.config.timeoutMs) ?? DEFAULT_TTS_TIMEOUT_MS;
  }
  return resolvePositiveTimeoutMs(params.provider.defaultTimeoutMs) ?? params.config.timeoutMs;
}

function sortSpeechProvidersForAutoSelection(
  cfg?: OpenClawConfig,
  providers?: readonly SpeechProviderPlugin[],
  registry: TtsProviderRegistry = defaultProviderRegistry,
) {
  return (providers ?? registry.listSpeechProviders(cfg)).toSorted(compareSpeechProviderOrder);
}

function canonicalizeSpeechProviderIdFromInventory(
  providerId: string | undefined,
  cfg?: OpenClawConfig,
  providers?: readonly SpeechProviderPlugin[],
): string | undefined {
  const normalized = normalizeSpeechProviderId(providerId);
  if (!normalized) {
    return undefined;
  }
  if (!providers) {
    return canonicalizeSpeechProviderId(providerId, cfg);
  }
  const inventoryProvider = findInventoryProvider(providers, normalized);
  // A prepared inventory can omit voice-model-only providers. Preserve the
  // registry's public alias contract on misses instead of exposing an alias.
  return inventoryProvider?.id ?? canonicalizeSpeechProviderId(providerId, cfg) ?? normalized;
}

function findInventoryProvider(providers: readonly SpeechProviderPlugin[], providerId: string) {
  const normalized = normalizeSpeechProviderId(providerId);
  return providers.find(
    (provider) =>
      normalizeSpeechProviderId(provider.id) === normalized ||
      provider.aliases?.some((alias) => normalizeSpeechProviderId(alias) === normalized),
  );
}

function normalizeSpeechVoiceModelConfig(
  config: unknown,
  providers: readonly SpeechProviderPlugin[],
) {
  const refs = resolveVoiceModelRefs(config);
  const policy = resolveModelOverridePolicy(undefined);
  const models = refs.map((ref) => {
    const original = `${ref.provider}/${ref.model}`;
    const provider = findInventoryProvider(providers, ref.provider);
    if (!provider?.parseDirectiveToken || voiceProviderSupportsModel(provider, ref.model)) {
      return original;
    }
    try {
      const parsed = provider.parseDirectiveToken({
        key: "model",
        value: ref.model,
        selectedProvider: provider.id,
        policy,
      });
      const model = parsed.handled
        ? (normalizeOptionalString(parsed.overrides?.modelId) ??
          normalizeOptionalString(parsed.overrides?.model))
        : undefined;
      return model ? `${ref.provider}/${model}` : original;
    } catch {
      return original;
    }
  });
  return { primary: models[0], fallbacks: models.slice(1), timeoutMs: refs[0]?.timeoutMs };
}

function resolveConfiguredSpeechVoiceModelRefs(
  cfg: OpenClawConfig | undefined,
  providers?: readonly SpeechProviderPlugin[],
  registry: TtsProviderRegistry = defaultProviderRegistry,
): VoiceModelRef[] {
  const effectiveCfg = cfg ? resolveProviderRuntimeConfig(cfg, registry) : undefined;
  const inventory = sortSpeechProvidersForAutoSelection(effectiveCfg, providers, registry);
  return resolveSupportedVoiceModelRefs({
    config: normalizeSpeechVoiceModelConfig(effectiveCfg?.agents?.defaults?.voiceModel, inventory),
    providers: inventory,
  });
}

export function resolvePersonaProviderConfig(
  persona: ResolvedTtsPersona | undefined,
  providerId: string,
): SpeechProviderConfig | undefined {
  if (!persona?.providers) {
    return undefined;
  }
  const normalized = normalizeConfiguredSpeechProviderId(providerId) ?? providerId;
  if (Object.hasOwn(persona.providers, normalized)) {
    return persona.providers[normalized];
  }
  if (Object.hasOwn(persona.providers, providerId)) {
    return persona.providers[providerId];
  }
  return undefined;
}

export function mergeProviderConfigWithPersona(params: {
  providerConfig: SpeechProviderConfig;
  persona?: ResolvedTtsPersona;
  providerId: string;
  isModelFallback?: boolean;
}): {
  providerConfig: SpeechProviderConfig;
  personaProviderConfig?: SpeechProviderConfig;
  personaBinding: "applied" | "missing" | "none";
} {
  if (!params.persona) {
    return { providerConfig: params.providerConfig, personaBinding: "none" };
  }
  const personaProviderConfig = resolvePersonaProviderConfig(params.persona, params.providerId);
  if (!personaProviderConfig) {
    return { providerConfig: params.providerConfig, personaBinding: "missing" };
  }
  return {
    providerConfig: {
      ...params.providerConfig,
      ...personaProviderConfig,
      ...(params.isModelFallback
        ? { model: params.providerConfig.model, modelId: params.providerConfig.modelId }
        : {}),
    },
    personaProviderConfig,
    personaBinding: "applied",
  };
}

function resolveLazyProviderConfig(
  config: ResolvedTtsConfig,
  providerId: string,
  effectiveCfg: OpenClawConfig | undefined,
  voiceModel?: VoiceModelRef,
  provider?: SpeechProviderPlugin,
  registry: TtsProviderRegistry = defaultProviderRegistry,
  isModelFallback = false,
): SpeechProviderConfig {
  const canonical =
    normalizeConfiguredSpeechProviderId(providerId) ?? normalizeLowercaseStringOrEmpty(providerId);
  const existing = voiceModel ? undefined : config.providerConfigs[canonical];
  if (existing && !effectiveCfg) {
    return existing;
  }
  const rawBaseConfig = config.rawConfig as Record<string, unknown> | undefined;
  const rawProviders = asNonArrayRecord(config.rawConfig?.providers);
  const rawConfig = asProviderConfig(rawProviders[canonical] ?? rawBaseConfig?.[canonical]);
  const resolvedProvider = provider ?? registry.getSpeechProvider(canonical, effectiveCfg);
  let hasRawProviderConfig =
    Object.hasOwn(rawProviders, canonical) ||
    (rawBaseConfig ? Object.hasOwn(rawBaseConfig, canonical) : false);
  let rawProviderConfig = rawProviders[canonical] ?? rawBaseConfig?.[canonical];
  if (!hasRawProviderConfig) {
    for (const alias of resolvedProvider?.aliases ?? []) {
      const normalizedAlias = normalizeSpeechProviderId(alias);
      if (!normalizedAlias) {
        continue;
      }
      if (Object.hasOwn(rawProviders, normalizedAlias)) {
        hasRawProviderConfig = true;
        rawProviderConfig = rawProviders[normalizedAlias];
        break;
      }
      if (rawBaseConfig && Object.hasOwn(rawBaseConfig, normalizedAlias)) {
        hasRawProviderConfig = true;
        rawProviderConfig = rawBaseConfig[normalizedAlias];
        break;
      }
    }
  }
  const applyVoiceModelToProviderConfig = (
    providerConfig: SpeechProviderConfig,
  ): SpeechProviderConfig => {
    const selectedProvider =
      resolvedProvider ?? registry.getSpeechProvider(canonical, effectiveCfg);
    const selectedVoiceModel = voiceModel
      ? voiceProviderSupportsModel(selectedProvider, voiceModel.model)
        ? voiceModel
        : undefined
      : resolveSupportedVoiceModelRefs({
          config: normalizeSpeechVoiceModelConfig(
            effectiveCfg?.agents?.defaults?.voiceModel,
            selectedProvider ? [selectedProvider] : [],
          ),
          providers: selectedProvider ? [selectedProvider] : [],
          providerId: canonical,
        })[0];
    if (!selectedVoiceModel) {
      return providerConfig;
    }
    const hasExplicitModel =
      normalizeOptionalString(providerConfig.model) ||
      normalizeOptionalString(providerConfig.modelId);
    if (hasExplicitModel && !isModelFallback) {
      return providerConfig;
    }
    return {
      ...providerConfig,
      model: selectedVoiceModel.model,
      modelId: selectedVoiceModel.model,
    };
  };
  const compatRawProviderConfig = applyVoiceModelToProviderConfig(
    asProviderConfig(rawProviderConfig),
  );
  const shouldInjectCanonicalProviderConfig =
    hasRawProviderConfig || Boolean(voiceModel) || Object.keys(rawProviders).length === 0;
  const rawConfigForProvider = {
    ...rawBaseConfig,
    providers: shouldInjectCanonicalProviderConfig
      ? {
          ...rawProviders,
          [canonical]: compatRawProviderConfig,
        }
      : rawProviders,
    ...(shouldInjectCanonicalProviderConfig ? { [canonical]: compatRawProviderConfig } : {}),
  };
  const next =
    effectiveCfg && resolvedProvider?.resolveConfig
      ? withSpeakerSelectionCompat(
          resolvedProvider.resolveConfig({
            cfg: effectiveCfg,
            rawConfig: rawConfigForProvider,
            timeoutMs: resolveSpeechProviderTimeoutMs({ config, provider: resolvedProvider }),
          }),
        )
      : applyVoiceModelToProviderConfig(rawConfig);
  if (!voiceModel) {
    config.providerConfigs[canonical] = next;
  }
  return next;
}

export function getResolvedSpeechProviderConfig(
  config: ResolvedTtsConfig,
  providerId: string,
  cfg?: OpenClawConfig,
): SpeechProviderConfig {
  const effectiveCfg = cfg
    ? resolveProviderRuntimeConfig(cfg, defaultProviderRegistry)
    : config.sourceConfig;
  const canonical =
    defaultProviderRegistry.canonicalizeSpeechProviderId(providerId, effectiveCfg) ??
    normalizeConfiguredSpeechProviderId(providerId) ??
    normalizeLowercaseStringOrEmpty(providerId);
  return resolveLazyProviderConfig(config, canonical, effectiveCfg);
}

export function getResolvedSpeechProviderConfigForVoiceModel(params: {
  config: ResolvedTtsConfig;
  provider: SpeechProviderPlugin;
  cfg: OpenClawConfig;
  voiceModel?: VoiceModelRef;
  isModelFallback?: boolean;
  registry?: TtsProviderRegistry;
}): SpeechProviderConfig {
  const registry = params.registry ?? defaultProviderRegistry;
  return resolveLazyProviderConfig(
    params.config,
    params.provider.id,
    resolveProviderRuntimeConfig(params.cfg, registry),
    params.voiceModel,
    params.provider,
    registry,
    params.isModelFallback,
  );
}

/**
 * The one provider-choice order. A user choice is taken without a readiness check: `/tts` prefs,
 * the active persona's provider when it is registered, `tts.provider`, then the first registered
 * `agents.defaults.voiceModel` provider. Otherwise each provider in automatic order is offered for a
 * readiness check; the caller takes the first ready one, else `config.provider`.
 */
function* ttsProviderChoices(
  config: ResolvedTtsConfig,
  prefs: TtsUserPrefs,
  registry: TtsProviderRegistry = defaultProviderRegistry,
): Generator<{ chosen: TtsProvider } | { candidate: SpeechProviderPlugin }, void> {
  const effectiveCfg = config.sourceConfig;
  const prefsProvider =
    registry.canonicalizeSpeechProviderId(prefs.tts?.provider) ??
    normalizeConfiguredSpeechProviderId(prefs.tts?.provider);
  if (prefsProvider) {
    yield { chosen: prefsProvider };
    return;
  }
  const activePersona = resolveTtsPersonaFromPrefs(config, prefs);
  const personaProvider =
    registry.canonicalizeSpeechProviderId(activePersona?.provider, effectiveCfg) ??
    normalizeConfiguredSpeechProviderId(activePersona?.provider);
  if (personaProvider && registry.getSpeechProvider(personaProvider, effectiveCfg)) {
    yield { chosen: personaProvider };
    return;
  }
  if (config.providerSource === "config") {
    yield { chosen: normalizeConfiguredSpeechProviderId(config.provider) ?? config.provider };
    return;
  }
  const voiceProvider = resolveConfiguredSpeechVoiceModelRefs(effectiveCfg, undefined, registry)[0]
    ?.provider;
  if (voiceProvider && registry.getSpeechProvider(voiceProvider, effectiveCfg)) {
    yield { chosen: voiceProvider };
    return;
  }
  for (const provider of sortSpeechProvidersForAutoSelection(effectiveCfg, undefined, registry)) {
    yield { candidate: provider };
  }
}

/** Sync readiness, for the deprecated sync facades until their 2026-12-31 removal. */
export function resolveTtsProvider(config: ResolvedTtsConfig, prefsPath: string): TtsProvider {
  for (const choice of ttsProviderChoices(config, readPrefs(prefsPath))) {
    if ("chosen" in choice) {
      return choice.chosen;
    }
    const id = choice.candidate.id;
    if (isSpeechProviderConfigured(config, id, config.sourceConfig, defaultProviderRegistry)) {
      return id;
    }
  }
  return config.provider;
}

export async function resolveTtsProviderAsync(
  config: ResolvedTtsConfig,
  prefsPath: string,
  registry: TtsProviderRegistry = defaultProviderRegistry,
  prefs?: TtsUserPrefs,
): Promise<TtsProvider> {
  const userPrefs = prefs ?? (await readTtsPrefsAsync(prefsPath));
  for (const choice of ttsProviderChoices(config, userPrefs, registry)) {
    if ("chosen" in choice) {
      return choice.chosen;
    }
    const { candidate } = choice;
    if (await isSpeechProviderConfiguredAsync(config, candidate, config.sourceConfig, registry)) {
      return candidate.id;
    }
  }
  return config.provider;
}

/** Readiness already probed for every provider, as Gateway status does for its provider list. */
export function resolvePreparedTtsProvider(params: {
  config: ResolvedTtsConfig;
  prefs: TtsUserPrefs;
  configuredByProvider: ReadonlyMap<string, boolean>;
}): TtsProvider {
  for (const choice of ttsProviderChoices(params.config, params.prefs)) {
    if ("chosen" in choice) {
      return choice.chosen;
    }
    if (params.configuredByProvider.get(choice.candidate.id) === true) {
      return choice.candidate.id;
    }
  }
  return params.config.provider;
}

export function resolveTtsProviderOrder(
  primary: TtsProvider,
  cfg?: OpenClawConfig,
  providers?: readonly SpeechProviderPlugin[],
): TtsProvider[] {
  const effectiveCfg = cfg ? selectLiveRuntimeConfig(cfg) : undefined;
  const normalizedPrimary =
    canonicalizeSpeechProviderIdFromInventory(primary, effectiveCfg, providers) ?? primary;
  const ordered = new Set<TtsProvider>([normalizedPrimary]);
  for (const ref of resolveVoiceModelRefs(effectiveCfg?.agents?.defaults?.voiceModel)) {
    const provider =
      canonicalizeSpeechProviderIdFromInventory(ref.provider, effectiveCfg, providers) ??
      ref.provider;
    ordered.add(provider);
  }
  for (const provider of sortSpeechProvidersForAutoSelection(effectiveCfg, providers)) {
    ordered.add(provider.id);
  }
  return [...ordered];
}

export function resolveTtsProviderCandidates(
  primary: TtsProvider,
  cfg?: OpenClawConfig,
  registry: TtsProviderRegistry = defaultProviderRegistry,
): VoiceProviderCandidate[] {
  const effectiveCfg = cfg ? resolveProviderRuntimeConfig(cfg, registry) : undefined;
  const normalizedPrimary = registry.canonicalizeSpeechProviderId(primary, effectiveCfg) ?? primary;
  const providers = sortSpeechProvidersForAutoSelection(effectiveCfg, undefined, registry);
  return resolveVoiceProviderCandidates({
    primaryProvider: normalizedPrimary,
    providers,
    voiceModelConfig: normalizeSpeechVoiceModelConfig(
      effectiveCfg?.agents?.defaults?.voiceModel,
      providers,
    ),
  });
}

export function resolvePrimaryTtsProviderCandidate(
  primary: TtsProvider,
  cfg?: OpenClawConfig,
  registry: TtsProviderRegistry = defaultProviderRegistry,
): VoiceProviderCandidate {
  const effectiveCfg = cfg ? resolveProviderRuntimeConfig(cfg, registry) : undefined;
  const providers = sortSpeechProvidersForAutoSelection(effectiveCfg, undefined, registry);
  return resolvePrimaryVoiceProviderCandidate({
    primaryProvider: registry.canonicalizeSpeechProviderId(primary, effectiveCfg) ?? primary,
    providers,
    voiceModelConfig: normalizeSpeechVoiceModelConfig(
      effectiveCfg?.agents?.defaults?.voiceModel,
      providers,
    ),
  });
}

/** @deprecated Use isTtsProviderConfiguredAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export function isTtsProviderConfigured(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg?: OpenClawConfig,
): boolean {
  warnPluginSdkDeprecation({
    family: "tts",
    method: "isTtsProviderConfigured",
    replacement: "isTtsProviderConfiguredAsync",
  });
  return isSpeechProviderConfigured(config, provider, cfg, defaultProviderRegistry);
}

function resolveSpeechProviderConfiguration(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg: OpenClawConfig | undefined,
  registry: TtsProviderRegistry,
) {
  const effectiveCfg = cfg ? resolveProviderRuntimeConfig(cfg, registry) : config.sourceConfig;
  const resolvedProvider =
    typeof provider === "string" ? registry.getSpeechProvider(provider, effectiveCfg) : provider;
  if (!resolvedProvider) {
    return undefined;
  }
  return {
    provider: resolvedProvider,
    context: {
      cfg: effectiveCfg,
      providerConfig: resolveLazyProviderConfig(
        config,
        resolvedProvider.id,
        effectiveCfg,
        undefined,
        resolvedProvider,
        registry,
      ),
      timeoutMs: resolveSpeechProviderTimeoutMs({ config, provider: resolvedProvider }),
    },
  };
}

function isSpeechProviderConfigured(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg: OpenClawConfig | undefined,
  registry: TtsProviderRegistry,
): boolean {
  try {
    const configured = resolveSpeechProviderConfiguration(config, provider, cfg, registry);
    return configured?.provider.isConfigured(configured.context) ?? false;
  } catch {
    // A broken provider must not hide other usable providers in selection or status.
    return false;
  }
}

export async function isTtsProviderConfiguredAsync(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg?: OpenClawConfig,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  return await isSpeechProviderConfiguredAsync(
    config,
    provider,
    cfg,
    defaultProviderRegistry,
    onError,
  );
}

async function isSpeechProviderConfiguredAsync(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg: OpenClawConfig | undefined,
  registry: TtsProviderRegistry,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  try {
    const configured = resolveSpeechProviderConfiguration(config, provider, cfg, registry);
    if (!configured) {
      return false;
    }
    if (!configured.provider.isConfiguredAsync) {
      warnPluginSdkDeprecation({
        family: "provider-sync-configuration",
        method: "SpeechProviderPlugin.isConfigured",
        replacement: "isConfiguredAsync",
      });
    }
    return (
      (await (configured.provider.isConfiguredAsync
        ? configured.provider.isConfiguredAsync(configured.context)
        : configured.provider.isConfigured(configured.context))) ?? false
    );
  } catch (error) {
    // Snapshot owners retain last-good readiness when a provider check fails.
    onError?.(error);
    return false;
  }
}
