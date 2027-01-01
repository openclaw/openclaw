import { clampTimerTimeoutMs } from "../../packages/normalization-core/src/number-coercion.js";
import { asNonArrayRecord } from "../../packages/normalization-core/src/record-coerce.js";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "../../packages/normalization-core/src/string-coerce.js";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig, ResolvedTtsPersona, TtsProvider } from "../config/types.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { compareSpeechProviderOrder } from "./provider-registry-core.js";
import {
  canonicalizeSpeechProviderId,
  getSpeechProvider,
  listSpeechProviders,
  normalizeSpeechProviderId,
} from "./provider-registry.js";
import type { SpeechProviderConfiguredContext } from "./provider-types.js";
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
  const raw = asNonArrayRecord(config);
  const primary = resolveVoiceModelRefs(typeof config === "string" ? config : raw.primary)[0];
  const fallbacks = resolveVoiceModelRefs({ fallbacks: raw.fallbacks });
  const policy = resolveModelOverridePolicy(undefined);
  const normalizeRef = (ref: VoiceModelRef) => {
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
  };
  return {
    primary: primary ? normalizeRef(primary) : undefined,
    fallbacks: fallbacks.map(normalizeRef),
    timeoutMs: raw.timeoutMs,
  };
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
  provider: Pick<SpeechProviderPlugin, "id" | "aliases">,
): SpeechProviderConfig | undefined {
  if (!persona?.providers) {
    return undefined;
  }
  for (const providerId of [provider.id, ...(provider.aliases ?? [])]) {
    const normalized = normalizeConfiguredSpeechProviderId(providerId) ?? providerId;
    if (Object.hasOwn(persona.providers, normalized)) {
      return persona.providers[normalized];
    }
    if (Object.hasOwn(persona.providers, providerId)) {
      return persona.providers[providerId];
    }
  }
  return undefined;
}

export function mergeProviderConfigWithPersona(params: {
  providerConfig: SpeechProviderConfig;
  persona?: ResolvedTtsPersona;
  provider: SpeechProviderPlugin;
  isModelFallback?: boolean;
}): {
  providerConfig: SpeechProviderConfig;
  personaProviderConfig?: SpeechProviderConfig;
  personaBinding: "applied" | "missing" | "none";
} {
  if (!params.persona) {
    return { providerConfig: params.providerConfig, personaBinding: "none" };
  }
  const personaProviderConfig = resolvePersonaProviderConfig(params.persona, params.provider);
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

export function resolveSpeechProviderRawConfig(params: {
  rawConfig?: Record<string, unknown>;
  providerId: string;
  provider?: SpeechProviderPlugin;
  cfg?: OpenClawConfig;
  voiceModel?: VoiceModelRef;
  isModelFallback?: boolean;
}) {
  const { providerId, provider: selectedProvider, cfg, voiceModel, isModelFallback } = params;
  const canonical =
    normalizeConfiguredSpeechProviderId(providerId) ?? normalizeLowercaseStringOrEmpty(providerId);
  const rawBaseConfig = params.rawConfig;
  const rawProviders = asNonArrayRecord(rawBaseConfig?.providers);
  let hasRawProviderConfig =
    Object.hasOwn(rawProviders, canonical) ||
    (rawBaseConfig ? Object.hasOwn(rawBaseConfig, canonical) : false);
  let rawProviderConfig = rawProviders[canonical] ?? rawBaseConfig?.[canonical];
  if (!hasRawProviderConfig) {
    for (const alias of selectedProvider?.aliases ?? []) {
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
  const providerConfig = asProviderConfig(rawProviderConfig);
  const selectedVoiceModel = voiceModel
    ? voiceProviderSupportsModel(selectedProvider, voiceModel.model)
      ? voiceModel
      : undefined
    : resolveSupportedVoiceModelRefs({
        config: normalizeSpeechVoiceModelConfig(
          cfg?.agents?.defaults?.voiceModel,
          selectedProvider ? [selectedProvider] : [],
        ),
        providers: selectedProvider ? [selectedProvider] : [],
        providerId: canonical,
      })[0];
  const hasExplicitModel =
    normalizeOptionalString(providerConfig.model) ||
    normalizeOptionalString(providerConfig.modelId);
  const appliedVoiceModel = !hasExplicitModel || isModelFallback ? selectedVoiceModel : undefined;
  const compatRawProviderConfig = appliedVoiceModel
    ? {
        ...providerConfig,
        model: appliedVoiceModel.model,
        modelId: appliedVoiceModel.model,
      }
    : providerConfig;
  const voiceModelApplied = Boolean(appliedVoiceModel);
  const shouldInjectCanonicalProviderConfig =
    hasRawProviderConfig ||
    Boolean(voiceModel) ||
    voiceModelApplied ||
    Object.keys(rawProviders).length === 0;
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
  return {
    rawConfig: rawConfigForProvider,
    providerConfig: compatRawProviderConfig,
    voiceModelApplied,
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
  onConfigError?: (voiceModelApplied: boolean) => void,
): { providerConfig: SpeechProviderConfig; voiceModelApplied: boolean } {
  const canonical =
    normalizeConfiguredSpeechProviderId(providerId) ?? normalizeLowercaseStringOrEmpty(providerId);
  const existing = voiceModel ? undefined : config.providerConfigs[canonical];
  if (existing && !effectiveCfg) {
    return { providerConfig: existing, voiceModelApplied: false };
  }
  const resolvedProvider = provider ?? registry.getSpeechProvider(canonical, effectiveCfg);
  const prepared = resolveSpeechProviderRawConfig({
    rawConfig: config.rawConfig as Record<string, unknown> | undefined,
    providerId: canonical,
    provider: resolvedProvider,
    cfg: effectiveCfg,
    voiceModel,
    isModelFallback,
  });
  let next: SpeechProviderConfig;
  try {
    next =
      effectiveCfg && resolvedProvider?.resolveConfig
        ? withSpeakerSelectionCompat(
            resolvedProvider.resolveConfig({
              cfg: effectiveCfg,
              rawConfig: prepared.rawConfig,
              timeoutMs: resolveSpeechProviderTimeoutMs({ config, provider: resolvedProvider }),
            }),
          )
        : prepared.providerConfig;
  } catch (error) {
    onConfigError?.(prepared.voiceModelApplied);
    throw error;
  }
  if (!voiceModel) {
    config.providerConfigs[canonical] = next;
  }
  return { providerConfig: next, voiceModelApplied: prepared.voiceModelApplied };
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
  return resolveLazyProviderConfig(config, canonical, effectiveCfg).providerConfig;
}

export function getResolvedSpeechProviderConfigForVoiceModel(params: {
  config: ResolvedTtsConfig;
  provider: SpeechProviderPlugin;
  cfg: OpenClawConfig;
  voiceModel?: VoiceModelRef;
  isModelFallback?: boolean;
  registry?: TtsProviderRegistry;
  onConfigError?: (voiceModelApplied: boolean) => void;
}): ReturnType<typeof resolveLazyProviderConfig> {
  const registry = params.registry ?? defaultProviderRegistry;
  return resolveLazyProviderConfig(
    params.config,
    params.provider.id,
    resolveProviderRuntimeConfig(params.cfg, registry),
    params.voiceModel,
    params.provider,
    registry,
    params.isModelFallback,
    params.onConfigError,
  );
}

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

export function resolveChosenTtsProvider(
  config: ResolvedTtsConfig,
  prefs: TtsUserPrefs | undefined,
  registry: TtsProviderRegistry,
): TtsProvider | undefined {
  const choice = prefs && ttsProviderChoices(config, prefs, registry).next().value;
  const chosen = choice
    ? "chosen" in choice && choice.chosen
    : config.providerSource === "config" && config.provider;
  return chosen
    ? (registry.canonicalizeSpeechProviderId(chosen, config.sourceConfig) ?? chosen)
    : undefined;
}

export function resolveConfiguredTtsProviderIds(
  config: ResolvedTtsConfig,
  chosenProvider: TtsProvider | undefined,
  providers?: readonly SpeechProviderPlugin[],
  registry: TtsProviderRegistry = defaultProviderRegistry,
): ReadonlySet<TtsProvider> {
  const configured = config.sourceConfig?.agents?.defaults?.voiceModel
    ? resolveConfiguredSpeechVoiceModelRefs(config.sourceConfig, providers, registry)
    : [];
  return new Set([
    ...(chosenProvider ? [chosenProvider] : []),
    ...configured.map((ref) => ref.provider),
  ]);
}

export async function resolveConfiguredSpeechProviders(
  cfg: OpenClawConfig,
  providers: readonly SpeechProviderPlugin[],
  resolveProvider: (
    providerId: string,
  ) => SpeechProviderPlugin | undefined | Promise<SpeechProviderPlugin | undefined>,
): Promise<SpeechProviderPlugin[]> {
  const inventory = [...providers];
  for (const { provider: providerId } of resolveVoiceModelRefs(cfg.agents?.defaults?.voiceModel)) {
    if (findInventoryProvider(inventory, providerId)) {
      continue;
    }
    const provider = await resolveProvider(providerId);
    if (
      provider &&
      !findInventoryProvider(inventory, provider.id) &&
      resolveConfiguredSpeechVoiceModelRefs(cfg, [provider]).length > 0
    ) {
      inventory.push(provider);
    }
  }
  return inventory;
}

export async function prepareTtsProviderConfiguration(params: {
  config: ResolvedTtsConfig;
  provider: SpeechProviderPlugin;
  context: SpeechProviderConfiguredContext;
  allowSavedKey: boolean;
}): Promise<{ configured: boolean; providerConfig: SpeechProviderConfig }> {
  const { withProviderAuthProfileReadScope } =
    await import("../plugins/provider-auth-availability.js");
  const nativeAuthProviders = new Set<string>();
  return withProviderAuthProfileReadScope(
    () => prepareTtsProviderConfigurationScoped(params, nativeAuthProviders),
    (lookup) => {
      if (lookup.cfg === params.context.cfg) {
        nativeAuthProviders.add(lookup.provider);
      }
    },
  );
}

async function prepareTtsProviderConfigurationScoped(
  params: Parameters<typeof prepareTtsProviderConfiguration>[0],
  nativeAuthProviders: ReadonlySet<string>,
): ReturnType<typeof prepareTtsProviderConfiguration> {
  const { provider, context } = params;
  const probe = (candidateConfig: SpeechProviderConfig) =>
    provider.isConfiguredAsync
      ? provider.isConfiguredAsync({ ...context, providerConfig: candidateConfig })
      : provider.isConfigured({ ...context, providerConfig: candidateConfig });
  const configured = await probe(context.providerConfig);
  if (
    configured ||
    !params.allowSavedKey ||
    !context.cfg ||
    normalizeOptionalString(context.providerConfig.apiKey)
  ) {
    return { configured, providerConfig: context.providerConfig };
  }
  const cfg = context.cfg;
  let agentDir = context.agentDir?.trim();
  if (!agentDir) {
    const { resolveAgentDir, tryResolveAmbientOwnerAgentId } =
      await import("../agents/agent-scope-config.js");
    const agentId = tryResolveAmbientOwnerAgentId(cfg);
    if (!agentId) {
      return { configured: false, providerConfig: context.providerConfig };
    }
    agentDir = resolveAgentDir(cfg, agentId);
  }
  const rawConfig = asNonArrayRecord(params.config.rawConfig);
  const normalize = (candidateConfig: SpeechProviderConfig) =>
    provider.resolveConfig?.({
      cfg,
      timeoutMs: context.timeoutMs,
      rawConfig: {
        ...rawConfig,
        providers: { ...asNonArrayRecord(rawConfig.providers), [provider.id]: candidateConfig },
        [provider.id]: candidateConfig,
      },
    }) ?? candidateConfig;
  const providerConfig = normalize(context.providerConfig);
  if (normalizeOptionalString(providerConfig.apiKey)) {
    return { configured: false, providerConfig };
  }
  const modelProvider = resolveMergedModelProviderConfig(cfg, provider.id);
  const destination = (value: unknown) => {
    const href = URL.parse(normalizeOptionalString(value) ?? "")?.href;
    return href && !/[?#]/u.test(href) ? href.replace(/\/+$/u, "") : href;
  };
  const speechUrl = destination(providerConfig.baseUrl);
  const modelUrl =
    modelProvider?.auth === "none"
      ? destination(normalize({ ...providerConfig, baseUrl: modelProvider.baseUrl }).baseUrl)
      : undefined;
  if (
    (modelProvider?.auth === "none" && (!speechUrl || !modelUrl || speechUrl === modelUrl)) ||
    (speechUrl &&
      [...nativeAuthProviders]
        .map((id) => resolveMergedModelProviderConfig(cfg, id))
        .some(
          (entry) =>
            entry?.auth === "none" &&
            normalizeOptionalString(entry.baseUrl) &&
            speechUrl ===
              destination(normalize({ ...providerConfig, baseUrl: entry.baseUrl }).baseUrl),
        ))
  ) {
    return { configured: false, providerConfig };
  }
  const { resolveProviderAuthProfileApiKey } =
    await import("../plugins/provider-auth-availability.js");
  const { resolveModelProviderAuthConfig } = await import("../agents/model-auth-provider-route.js");
  const authParams = {
    provider: provider.id,
    cfg: resolveModelProviderAuthConfig({
      provider: provider.id,
      config: cfg,
      modelBaseUrl: providerConfig.baseUrl,
    }),
    agentDir,
  };
  const bindingProvider = [provider.id, ...nativeAuthProviders].find((id) => {
    const entry = resolveMergedModelProviderConfig(cfg, id);
    return (
      speechUrl &&
      normalizeOptionalString(entry?.apiKey) &&
      speechUrl === destination(normalize({ ...providerConfig, baseUrl: entry?.baseUrl }).baseUrl)
    );
  });
  let boundApiKey: string | undefined;
  if (bindingProvider) {
    const bindingParams = { provider: bindingProvider, cfg, agentDir };
    const { loadAuthProfileStoreForRuntimeAsync } =
      await import("../agents/auth-profiles/store-runtime.js");
    const { resolveProviderEntryApiKeyProfileReference } =
      await import("../agents/model-auth-provider-config.js");
    const store = await loadAuthProfileStoreForRuntimeAsync(agentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
    });
    const reference = resolveProviderEntryApiKeyProfileReference({ ...bindingParams, store });
    if ("profileId" in reference) {
      if (reference.kind !== "profile" || reference.credential.type !== "api_key") {
        return { configured: false, providerConfig };
      }
      const { resolveProviderEntryApiKeyAuth } = await import("../agents/model-auth-provider.js");
      boundApiKey = (await resolveProviderEntryApiKeyAuth({ ...bindingParams, store }))?.apiKey;
      if (!boundApiKey) {
        return { configured: false, providerConfig };
      }
    }
  }
  const apiKey = normalizeOptionalString(
    boundApiKey ??
      (await resolveProviderAuthProfileApiKey({ ...authParams, profileTypes: ["api_key"] })),
  );
  if (!apiKey) {
    return { configured: false, providerConfig };
  }
  registerSecretValueForRedaction(apiKey);
  const recovered = { ...providerConfig, apiKey };
  return { configured: await probe(recovered), providerConfig: recovered };
}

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
  const inventory = sortSpeechProvidersForAutoSelection(effectiveCfg, providers);
  const voiceModel = normalizeSpeechVoiceModelConfig(
    effectiveCfg?.agents?.defaults?.voiceModel,
    inventory,
  );
  for (const ref of resolveVoiceModelRefs(voiceModel)) {
    const provider = findInventoryProvider(inventory, ref.provider);
    // A missing provider can still be probed by the gateway. A known provider earns
    // a configured slot only for a model synthesis would actually try.
    if (!provider) {
      ordered.add(canonicalizeSpeechProviderId(ref.provider, effectiveCfg) ?? ref.provider);
    } else if (voiceProviderSupportsModel(provider, ref.model)) {
      ordered.add(provider.id);
    }
  }
  for (const provider of inventory) {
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

/** @deprecated Use isTtsProviderConfiguredAsync. Removal is pending until published plugins have migrated. */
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

type SpeechSelection = {
  prefs: TtsUserPrefs;
  agentDir?: string;
};

function resolveSpeechProviderConfiguration(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg: OpenClawConfig | undefined,
  registry: TtsProviderRegistry,
  selection?: SpeechSelection,
) {
  const effectiveCfg = cfg ? resolveProviderRuntimeConfig(cfg, registry) : config.sourceConfig;
  const resolvedProvider =
    typeof provider === "string" ? registry.getSpeechProvider(provider, effectiveCfg) : provider;
  if (!resolvedProvider) {
    return undefined;
  }
  const chosenProvider = resolveChosenTtsProvider(config, selection?.prefs, registry);
  const allowSavedKey =
    chosenProvider === resolvedProvider.id ||
    resolveConfiguredSpeechVoiceModelRefs(effectiveCfg, [resolvedProvider], registry).length > 0;
  const persona =
    chosenProvider || allowSavedKey
      ? resolveTtsPersonaFromPrefs(config, selection?.prefs ?? {})
      : undefined;
  return {
    provider: resolvedProvider,
    allowSavedKey:
      allowSavedKey &&
      (persona?.fallbackPolicy !== "fail" ||
        resolvePersonaProviderConfig(persona, resolvedProvider) !== undefined),
    context: {
      cfg: effectiveCfg,
      agentDir: selection?.agentDir,
      selectedExplicitly: chosenProvider === resolvedProvider.id,
      providerConfig: mergeProviderConfigWithPersona({
        providerConfig: resolveLazyProviderConfig(
          config,
          resolvedProvider.id,
          effectiveCfg,
          undefined,
          resolvedProvider,
          registry,
        ).providerConfig,
        persona,
        provider: resolvedProvider,
        isModelFallback: false,
      }).providerConfig,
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
    return false;
  }
}

export async function isTtsProviderConfiguredAsync(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg?: OpenClawConfig,
  onError?: (error: unknown) => void,
  selection?: SpeechSelection,
): Promise<boolean> {
  return await isSpeechProviderConfiguredAsync(
    config,
    provider,
    cfg,
    defaultProviderRegistry,
    onError,
    selection,
  );
}

async function isSpeechProviderConfiguredAsync(
  config: ResolvedTtsConfig,
  provider: TtsProvider | SpeechProviderPlugin,
  cfg: OpenClawConfig | undefined,
  registry: TtsProviderRegistry,
  onError?: (error: unknown) => void,
  selection?: SpeechSelection,
): Promise<boolean> {
  try {
    const configured = resolveSpeechProviderConfiguration(
      config,
      provider,
      cfg,
      registry,
      selection,
    );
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
    return (await prepareTtsProviderConfiguration({ config, ...configured })).configured;
  } catch (error) {
    onError?.(error);
    return false;
  }
}
