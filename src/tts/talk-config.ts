import { filterStringRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveActiveTalkProviderConfig } from "../config/talk.js";
import type { TalkProviderConfig } from "../config/types.gateway.js";
import type { OpenClawConfig, TtsConfig, TtsProviderConfigMap } from "../config/types.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { canonicalizeSpeechProviderId, getSpeechProvider } from "./provider-registry.js";
import type { SpeechProviderResolveTalkConfigContext } from "./provider-types.js";
import { withSpeakerSelectionCompat, withSpeakerSelectionFallbackCompat } from "./speaker.js";
import { resolveSpeechProviderRawConfig } from "./tts-provider-resolution.js";
import { providerMatchesId } from "./voice-models.js";

export type TalkSpeakReason =
  | "talk_unconfigured"
  | "talk_provider_unsupported"
  | "synthesis_failed"
  | "invalid_audio_result";

export function resolveTalkVoiceId(
  providerConfig: TalkProviderConfig,
  requested: string | undefined,
): string | undefined {
  if (!requested) {
    return undefined;
  }
  const aliases = filterStringRecord(providerConfig.voiceAliases);
  if (!aliases) {
    return requested;
  }
  const normalizedRequested = normalizeLowercaseStringOrEmpty(requested);
  for (const [alias, voiceId] of Object.entries(aliases)) {
    if (normalizeLowercaseStringOrEmpty(alias) === normalizedRequested) {
      return voiceId;
    }
  }
  return requested;
}

export function withTalkBaseTtsSpeakerSelectionCompat(
  baseTts: TtsConfig,
  talkProvider?: { provider: { id: string; aliases?: readonly string[] }; apiKey?: unknown },
): TtsConfig {
  const next: TtsConfig = { ...baseTts, ...withSpeakerSelectionCompat(baseTts) };
  if (baseTts.providers) {
    const providers: TtsProviderConfigMap = {};
    for (const [providerId, providerConfig] of Object.entries(baseTts.providers)) {
      const normalized = { ...providerConfig, ...withSpeakerSelectionCompat(providerConfig) };
      if (
        typeof talkProvider?.apiKey === "string" &&
        providerMatchesId(talkProvider.provider, providerId) &&
        typeof normalized.apiKey === "object"
      ) {
        normalized.apiKey = talkProvider.apiKey;
      }
      providers[providerId] = normalized;
    }
    next.providers = providers;
  }
  return next;
}

export function resolveTalkSpeechProviderConfig(
  provider: SpeechProviderPlugin | undefined,
  context: SpeechProviderResolveTalkConfigContext,
) {
  if (!provider) {
    return context.talkProviderConfig;
  }
  const prepared = resolveSpeechProviderRawConfig({
    rawConfig: context.baseTtsConfig,
    providerId: provider.id,
    provider,
    cfg: context.cfg,
  });
  const modelConfig =
    normalizeOptionalString(context.talkProviderConfig.model) ||
    normalizeOptionalString(context.talkProviderConfig.modelId)
      ? context.talkProviderConfig
      : prepared.providerConfig;
  return (
    provider.resolveTalkConfig?.({ ...context, baseTtsConfig: prepared.rawConfig }) ?? {
      ...context.talkProviderConfig,
      model: modelConfig.model,
      modelId: modelConfig.modelId,
    }
  );
}

export function localVoiceCatalogSettings(config: Record<string, unknown>) {
  return {
    model: normalizeOptionalString(config.model),
    modelId: normalizeOptionalString(config.modelId),
    baseUrl: normalizeOptionalString(config.baseUrl),
    upstreamProvider: normalizeOptionalString(config.upstreamProvider),
  };
}

export function resolveLocalTalkVoiceConfig(
  cfg: OpenClawConfig,
  provider: SpeechProviderPlugin,
  timeoutMs: number,
) {
  const talk = resolveActiveTalkProviderConfig(cfg.talk);
  if (!talk || canonicalizeSpeechProviderId(talk.provider, cfg) !== provider.id) {
    throw new Error("Talk voice listing requires the active Talk provider and configuration");
  }
  const { providerConfig: base } = resolveSpeechProviderRawConfig({
    rawConfig: cfg.tts,
    providerId: provider.id,
    provider,
    cfg,
  });
  const inventory = localVoiceCatalogSettings(base);
  const selected = localVoiceCatalogSettings(talk.config);
  return resolveTalkSpeechProviderConfig(provider, {
    cfg: {},
    baseTtsConfig: { providers: { [provider.id]: inventory } },
    talkProviderConfig: {
      ...selected,
      baseUrl: selected.baseUrl ?? inventory.baseUrl,
    },
    timeoutMs,
  });
}

export function buildTalkTtsConfig(
  config: OpenClawConfig,
):
  | { cfg: OpenClawConfig; provider: string; providerConfig: TalkProviderConfig }
  | { error: string; reason: TalkSpeakReason } {
  const resolved = resolveActiveTalkProviderConfig(config.talk);
  const provider = canonicalizeSpeechProviderId(resolved?.provider, config);
  if (!resolved || !provider) {
    return {
      error: "talk.speak unavailable: talk provider not configured",
      reason: "talk_unconfigured",
    };
  }
  assertSecretOwnerAvailable("capability", "talk:speech");

  const speechProvider = getSpeechProvider(provider, config);
  if (!speechProvider) {
    return {
      error: `talk.speak unavailable: speech provider "${provider}" does not support Talk mode`,
      reason: "talk_provider_unsupported",
    };
  }

  const providerConfig = withSpeakerSelectionFallbackCompat(resolved.config);
  const baseTts = withTalkBaseTtsSpeakerSelectionCompat(config.tts ?? {}, {
    provider: speechProvider,
    apiKey: providerConfig.apiKey,
  });
  const resolvedProviderConfig = resolveTalkSpeechProviderConfig(speechProvider, {
    cfg: config,
    baseTtsConfig: baseTts,
    talkProviderConfig: providerConfig,
    timeoutMs: baseTts.timeoutMs ?? 30_000,
  });
  const talkTts: TtsConfig = {
    ...baseTts,
    auto: "always",
    provider,
    providers: {
      ...baseTts.providers,
      [provider]: resolvedProviderConfig,
    },
  };

  return {
    provider,
    providerConfig,
    cfg: {
      ...config,
      tts: talkTts,
    },
  };
}
