import type {
  RealtimeVoiceProviderCapabilities,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  type InternalRealtimeVoiceProviderApi,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { GOOGLE_PREBUILT_VOICES } from "./voice-catalog.js";

export const GOOGLE_REALTIME_DEFAULT_MODEL = "gemini-3.1-flash-live-preview";
const LIVE_4 = "gemini-4-live";
const LIVE_TRANSLATE = "gemini-4-live-translate";
// Stored voice IDs use URL-safe base64, while stateless voice keys are larger
// standard-base64 blobs and can contain "+", "/", and padding "=".
const GOOGLE_REPLICATED_VOICE_ID_RE = /^(?:voice|voicekey)_[A-Za-z0-9_+/=-]+$/;

export function isGemini4LiveModel(model: string): boolean {
  return model === LIVE_4 || model === `models/${LIVE_4}`;
}

export function isGoogleLiveTranslateModel(model: string): boolean {
  return model === LIVE_TRANSLATE || model === `models/${LIVE_TRANSLATE}`;
}

export function isGoogleReplicatedVoiceId(voice: string): boolean {
  return GOOGLE_REPLICATED_VOICE_ID_RE.test(voice);
}

function isReplicatedVoiceValue(value: unknown): value is string {
  return typeof value === "string" && isGoogleReplicatedVoiceId(value);
}

export function projectRealtimeVoicePublicProjection(ctx: {
  providerConfig: Record<string, unknown>;
  config: Record<string, unknown>;
}): { config: Record<string, unknown> } {
  const { voice, speakerVoice } = ctx.config;
  const stripVoice = isReplicatedVoiceValue(voice);
  const stripSpeakerVoice = isReplicatedVoiceValue(speakerVoice);
  if (!stripVoice && !stripSpeakerVoice) {
    return { config: ctx.config };
  }
  const publicConfig = { ...ctx.config };
  if (stripVoice) {
    delete publicConfig.voice;
  }
  if (stripSpeakerVoice) {
    delete publicConfig.speakerVoice;
  }
  return { config: publicConfig };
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
