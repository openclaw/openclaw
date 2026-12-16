import type {
  RealtimeVoiceProviderCapabilities,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  type InternalRealtimeVoiceProviderApi,
  isReplicatedVoiceId,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  stripReplicatedVoiceAliases,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { GOOGLE_PREBUILT_VOICES } from "./voice-catalog.js";

export const GOOGLE_REALTIME_DEFAULT_MODEL = "gemini-3.1-flash-live-preview";
const LIVE_4 = "gemini-4-live";
const LIVE_TRANSLATE = "gemini-4-live-translate";

export function isGemini4LiveModel(model: string): boolean {
  return model === LIVE_4 || model === `models/${LIVE_4}`;
}

export function isGoogleLiveTranslateModel(model: string): boolean {
  return model === LIVE_TRANSLATE || model === `models/${LIVE_TRANSLATE}`;
}

export function resolveGoogleReplicatedVoiceModelError(
  providerConfig: Record<string, unknown>,
  requestedModel?: string,
): string | undefined {
  const voice =
    normalizeOptionalString(providerConfig.speakerVoice) ??
    normalizeOptionalString(providerConfig.voice);
  if (!voice || !isGoogleReplicatedVoiceId(voice)) {
    return undefined;
  }
  const model =
    normalizeOptionalString(requestedModel) ??
    normalizeOptionalString(providerConfig.model) ??
    GOOGLE_REALTIME_DEFAULT_MODEL;
  if (isGemini4LiveModel(model) || isGoogleLiveTranslateModel(model)) {
    return undefined;
  }
  return `Google Live replicated custom voice IDs require model "gemini-4-live" (configured model: ${model}); select gemini-4-live or use a preset voice`;
}

export function isGoogleReplicatedVoiceId(voice: string): boolean {
  return isReplicatedVoiceId(voice);
}

export function projectRealtimeVoicePublicProjection(ctx: {
  providerConfig: Record<string, unknown>;
  config: Record<string, unknown>;
}): { config: Record<string, unknown> } {
  const projected = stripReplicatedVoiceAliases(ctx.config);
  return projected === ctx.config ? { config: ctx.config } : { config: projected };
}

const audioFormats = [
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
];
const capabilities: RealtimeVoiceProviderCapabilities = {
  transports: ["provider-websocket", "gateway-relay"],
  inputAudioFormats: audioFormats,
  outputAudioFormats: audioFormats,
  supportsBrowserSession: true,
  supportsBargeIn: true,
  handlesInputAudioBargeIn: true,
  supportsToolCalls: true,
  supportsVideoFrames: true,
  supportsSessionResumption: true,
};

export const GOOGLE_REALTIME_VOICE_METADATA = {
  id: "google",
  label: "Google Live Voice",
  defaultModel: GOOGLE_REALTIME_DEFAULT_MODEL,
  models: [
    GOOGLE_REALTIME_DEFAULT_MODEL,
    "gemini-3.8-live",
    "gemini-3.8-live-extended-thinking",
    LIVE_4,
    LIVE_TRANSLATE,
  ],
  voices: GOOGLE_PREBUILT_VOICES,
  autoSelectOrder: 20,
  capabilities,
} satisfies Partial<RealtimeVoiceProviderPlugin>;

export function withGoogleLiveCapabilities(
  provider: RealtimeVoiceProviderPlugin,
): RealtimeVoiceProviderPlugin {
  const resolveCapabilities: NonNullable<
    InternalRealtimeVoiceProviderApi["resolveBrowserSessionCapabilities"]
  > = ({ model, providerConfig }) => {
    const effectiveModel = model ?? providerConfig.model;
    if (typeof effectiveModel !== "string" || !isGoogleLiveTranslateModel(effectiveModel)) {
      return capabilities;
    }
    return {
      ...capabilities,
      supportsAgentConsult: false,
      supportsPromptedSpeech: false,
      supportsToolCalls: false,
      supportsVideoFrames: false,
      supportsBargeIn: false,
      handlesInputAudioBargeIn: false,
      supportsSessionResumption: false,
    };
  };
  const api: InternalRealtimeVoiceProviderApi = {
    isBrowserSessionConfigured: provider.isConfigured,
    isBrowserSessionConfiguredAsync: provider.isConfiguredAsync,
    projectPublicProjection: projectRealtimeVoicePublicProjection,
    resolveBrowserSessionCapabilities: resolveCapabilities,
    resolveBrowserSessionCapabilitiesAsync: async (ctx) => resolveCapabilities(ctx),
    resolveGatewayRelayCapabilities: resolveCapabilities,
    validateGatewayRelayLaunch: ({ providerConfig, model }) =>
      resolveGoogleReplicatedVoiceModelError(providerConfig as Record<string, unknown>, model),
  };
  return Object.defineProperty(
    provider,
    Symbol.for("openclaw.internal.realtime-voice-provider.v1"),
    {
      configurable: true,
      enumerable: false,
      writable: true,
      value: api,
    },
  );
}
