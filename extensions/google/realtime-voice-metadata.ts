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
export const GOOGLE_LIVE_DUPLEX_MODEL = "gemini-live-duplex-1";
export const GOOGLE_DUPLEX_WEBRTC_PROTOCOL = "google-live-interactions-webrtc";
export function isGoogleLiveDuplexModel(model: string): boolean {
  return model.replace(/^models\//, "") === GOOGLE_LIVE_DUPLEX_MODEL;
}

const LIVE_1 = "gemini-live-1";
const LIVE_4 = "gemini-4-live";
const LIVE_TRANSLATE = "gemini-4-live-translate";

export function isGoogleLiveThinkingModel(model: string): boolean {
  const id = model.replace(/^models\//, "");
  return id === LIVE_1 || id === LIVE_4;
}

export function isGoogleLiveTranslateModel(model: string): boolean {
  return model === LIVE_TRANSLATE || model === `models/${LIVE_TRANSLATE}`;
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
    LIVE_1,
    GOOGLE_LIVE_DUPLEX_MODEL,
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
    if (typeof effectiveModel === "string" && isGoogleLiveDuplexModel(effectiveModel)) {
      return {
        ...capabilities,
        transports: ["gateway-relay"],
        supportsBrowserSession: false,
        supportsBargeIn: false,
        initialGreetingUnavailableReason:
          "Gemini Live Duplex 1 requires caller-first audio. Use gemini-live-1 for a configured Voice Call opening.",
        supportsPromptedSpeech: false,
        supportsVideoFrames: false,
        supportsSessionResumption: false,
      };
    }
    if (typeof effectiveModel !== "string" || !isGoogleLiveTranslateModel(effectiveModel)) {
      return capabilities;
    }
    return {
      ...capabilities,
      supportsAgentConsult: false,
      supportsInstructions: false,
      supportsPromptedSpeech: false,
      supportsToolCalls: false,
      supportsVideoFrames: false,
      supportsBargeIn: false,
      handlesInputAudioBargeIn: false,
      supportsSessionResumption: false,
    };
  };
  const resolveBrowserCapabilities: typeof resolveCapabilities = (ctx) => {
    const base = resolveCapabilities(ctx);
    const model = ctx.model ?? ctx.providerConfig.model;
    return typeof model === "string" && isGoogleLiveDuplexModel(model)
      ? {
          ...base,
          transports: ["webrtc", "gateway-relay"],
          supportsBrowserSession: true,
          supportsVideoFrames: true,
          browserSessionProtocol: GOOGLE_DUPLEX_WEBRTC_PROTOCOL,
        }
      : base;
  };
  const api: InternalRealtimeVoiceProviderApi = {
    isBrowserSessionConfigured: provider.isConfigured,
    isBrowserSessionConfiguredAsync: provider.isConfiguredAsync,
    resolveBrowserSessionCapabilities: resolveBrowserCapabilities,
    resolveBrowserSessionCapabilitiesAsync: async (ctx) => resolveBrowserCapabilities(ctx),
    resolveGatewayRelayCapabilities: resolveCapabilities,
    async cancelBrowserSession(_req, session) {
      if (session.transport === "webrtc" && session.protocol === GOOGLE_DUPLEX_WEBRTC_PROTOCOL) {
        const { cancelGoogleDuplexBrowserSession } = await import("./realtime-voice-duplex.js");
        await cancelGoogleDuplexBrowserSession(session);
      }
    },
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
