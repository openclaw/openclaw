import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig, TtsConfig } from "../config/types.js";
import { mergeDeep } from "../infra/deep-merge.js";
import {
  resolvePluginCapabilityProvider,
  resolvePluginCapabilityProviders,
} from "../plugins/capability-provider-runtime.js";
import { createLegacyPluginSdkProviderProjection } from "../plugins/legacy-sdk-provider-projection.js";
import { getLegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { parseTtsDirectives } from "./directives.js";
import { createSpeechProviderRegistry } from "./provider-registry-core.js";
import { canonicalizeSpeechProviderId, getSpeechProvider } from "./provider-registry.js";
import {
  resolveChosenTtsProvider,
  resolveTtsProvider,
  resolveTtsProviderAsync,
} from "./tts-provider-resolution.js";
import type { TtsDirectiveOverrides, TtsDirectiveParseResult } from "./tts-runtime-types.js";
import {
  readTtsPrefs,
  readTtsPrefsAsync,
  resolveTtsConfig,
  resolveTtsPrefsPath,
  resolveTtsPrefsPathAsync,
} from "./tts-settings.js";

type PreparedTtsRequest = {
  cfg: OpenClawConfig;
  directives: TtsDirectiveParseResult;
};

export async function prepareTtsRequest(params: {
  cfg: OpenClawConfig;
  override?: TtsConfig;
  text: string;
}): Promise<PreparedTtsRequest> {
  const host = getLegacyPluginSdkResourceHost();
  return await host.track(async () => {
    using projection = createLegacyPluginSdkProviderProjection();
    const retain = (registry: Parameters<typeof projection.select>[0]) => {
      const project = projection.select(registry);
      projection.adopt();
      return project;
    };
    const registry = createSpeechProviderRegistry({
      getProvider: (providerId, cfg) =>
        resolvePluginCapabilityProvider({ key: "speechProviders", providerId, cfg }, retain),
      listProviders: (cfg) =>
        resolvePluginCapabilityProviders({ key: "speechProviders", cfg }, retain),
    });
    const cfg = params.override
      ? {
          ...params.cfg,
          tts: mergeDeep(params.cfg.tts ?? {}, params.override) as TtsConfig,
        }
      : params.cfg;
    const config = resolveTtsConfig(cfg);
    const directives = parseTtsDirectives(params.text, config.modelOverrides, {
      cfg,
      get providers() {
        return registry.listSpeechProviders(cfg);
      },
      providerConfigs: config.providerConfigs,
      preferredProviderId: await resolveTtsProviderAsync(
        config,
        await resolveTtsPrefsPathAsync(config),
        registry,
      ),
    });
    host.assertOpen();
    return { cfg, directives };
  });
}

type ExplicitTtsOverrideParams = {
  cfg: OpenClawConfig;
  prefsPath?: string;
  provider?: string;
  modelId?: string;
  voiceId?: string;
  agentId?: string;
  channelId?: string;
  accountId?: string;
};

function prepareExplicitTtsOverrides(params: ExplicitTtsOverrideParams) {
  const cfg = selectLiveRuntimeConfig(params.cfg);
  const providerInput = params.provider?.trim();
  const modelId = params.modelId?.trim();
  const voiceId = params.voiceId?.trim();
  const config = resolveTtsConfig(cfg, {
    agentId: params.agentId,
    channelId: params.channelId,
    accountId: params.accountId,
  });
  return { cfg, providerInput, modelId, voiceId, config };
}

/** @deprecated Use resolveExplicitTtsOverridesAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export function resolveExplicitTtsOverrides(
  params: ExplicitTtsOverrideParams,
): TtsDirectiveOverrides {
  warnPluginSdkDeprecation({
    family: "tts",
    method: "resolveExplicitTtsOverrides",
    replacement: "resolveExplicitTtsOverridesAsync",
  });
  const prepared = prepareExplicitTtsOverrides(params);
  const { cfg, providerInput, modelId, voiceId, config } = prepared;
  const prefsPath = params.prefsPath ?? resolveTtsPrefsPath(config);
  let selectedProvider = canonicalizeSpeechProviderId(providerInput, cfg);
  if (!selectedProvider && (modelId || voiceId)) {
    const prefs = readTtsPrefs(prefsPath);
    selectedProvider =
      resolveChosenTtsProvider(config, prefs) ?? resolveTtsProvider(config, prefsPath, prefs);
  }
  return resolveExplicitTtsOverridesForProvider(prepared, selectedProvider);
}

export async function resolveExplicitTtsOverridesAsync(
  params: ExplicitTtsOverrideParams,
): Promise<TtsDirectiveOverrides> {
  const prepared = prepareExplicitTtsOverrides(params);
  const { cfg, providerInput, modelId, voiceId, config } = prepared;
  let selectedProvider = canonicalizeSpeechProviderId(providerInput, cfg);
  if (!selectedProvider && (modelId || voiceId)) {
    const prefsPath = params.prefsPath ?? (await resolveTtsPrefsPathAsync(config));
    const prefs = await readTtsPrefsAsync(prefsPath);
    selectedProvider =
      resolveChosenTtsProvider(config, prefs) ??
      (await resolveTtsProviderAsync(config, prefsPath, undefined, prefs));
  }
  return resolveExplicitTtsOverridesForProvider(prepared, selectedProvider);
}

function resolveExplicitTtsOverridesForProvider(
  { cfg, providerInput, modelId, voiceId }: ReturnType<typeof prepareExplicitTtsOverrides>,
  selectedProvider: string | undefined,
): TtsDirectiveOverrides {
  if (providerInput && !selectedProvider) {
    throw new Error(`Unknown TTS provider "${providerInput}".`);
  }

  if (!modelId && !voiceId) {
    return selectedProvider ? { provider: selectedProvider } : {};
  }

  if (!selectedProvider) {
    throw new Error("TTS model or voice overrides require a resolved provider.");
  }

  const provider = getSpeechProvider(selectedProvider, cfg);
  if (!provider) {
    throw new Error(`speech provider ${selectedProvider} is not registered`);
  }
  if (!provider.resolveTalkOverrides) {
    throw new Error(
      `TTS provider "${selectedProvider}" does not support model or voice overrides.`,
    );
  }

  const providerOverrides = provider.resolveTalkOverrides({
    talkProviderConfig: {},
    params: {
      ...(voiceId ? { voiceId } : {}),
      ...(modelId ? { modelId } : {}),
    },
  });
  if (!providerOverrides || Object.keys(providerOverrides).length === 0) {
    throw new Error(
      `TTS provider "${selectedProvider}" ignored the requested model or voice overrides.`,
    );
  }

  return {
    provider: selectedProvider,
    providerOverrides: {
      [provider.id]: providerOverrides,
    },
  };
}
