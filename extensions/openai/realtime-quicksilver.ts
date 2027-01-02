import type {
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderCapabilities,
} from "openclaw/plugin-sdk/realtime-voice";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENAI_GPT_LIVE_API_DEFAULTS } from "./model-profiles/gpt-live-api.generated.js";
import { OPENAI_GPT_LIVE_SUBSCRIPTION_DEFAULTS } from "./model-profiles/gpt-live-subscription.generated.js";

export const OPENAI_GPT_LIVE_MODEL_PREFIX = "gpt-live";

const OPENAI_GPT_LIVE_OAUTH_ONLY_MODEL = "gpt-live-1.1-codex";
const OPENAI_GPT_LIVE_CODEX_MODELS = [
  "gpt-live-1-codex",
  OPENAI_GPT_LIVE_OAUTH_ONLY_MODEL,
] as const;
export const OPENAI_GPT_LIVE_MODELS = [
  "gpt-live-1",
  "gpt-live-1.2",
  ...OPENAI_GPT_LIVE_CODEX_MODELS,
] as const;
const OPENAI_GPT_LIVE_API_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "beacon",
  "bossa",
  "cedar",
  "cinder",
  "coral",
  "delta",
  "echo",
  "gleam",
  "marin",
  "meridian",
  "quartz",
  "ripple",
  "sage",
  "shimmer",
  "stone",
  "tempo",
  "verse",
  "vesper",
  "willow",
] as const;
const OPENAI_GPT_LIVE_VOICES = [
  "arbor",
  "breeze",
  "cove",
  "ember",
  "juniper",
  "maple",
  "sol",
  "spruce",
  "vale",
  "aube",
  "bubbie",
  "haetsal",
  "hanul",
  "himari",
  "leher",
  "miko",
  "neer",
  "porto",
  "rindo",
  "rio",
  "rivage",
  "selva",
  "sonna",
  "tinta",
  "viola",
] as const;
const OPENAI_GPT_LIVE_UNLISTED_VOICES = ["marin", "cedar"] as const;
export type OpenAIGptLiveVoice =
  | (typeof OPENAI_GPT_LIVE_API_VOICES)[number]
  | (typeof OPENAI_GPT_LIVE_VOICES)[number]
  | (typeof OPENAI_GPT_LIVE_UNLISTED_VOICES)[number];

export function isOpenAIGptLiveApiModel(model: string | undefined): boolean {
  const normalized = model?.trim().toLowerCase();
  return normalized === "gpt-live-1" || normalized === "gpt-live-1.2";
}

// Public phone audio arrives at the carrier's cadence. Use the same clock
// for the bridge's pacing signal and the socket worker so callers don't wait twice.
export function usesOpenAIGptLiveCarrierClock(
  model: string,
  format: RealtimeVoiceBridgeCreateRequest["audioFormat"],
): boolean {
  return (
    isOpenAIGptLiveApiModel(model) &&
    format?.encoding === "g711_ulaw" &&
    format.sampleRateHz === 8_000 &&
    format.channels === 1
  );
}

export function supportsOpenAIGptLiveVideo(model: string | undefined): boolean {
  return model?.trim().toLowerCase() === "gpt-live-1.2";
}

export function isOpenAIGptLiveSubscriptionModel(model: string | undefined): boolean {
  const normalized = model?.trim().toLowerCase();
  return OPENAI_GPT_LIVE_CODEX_MODELS.some((codexModel) => codexModel === normalized);
}

export function requiresOpenAIGptLiveSubscriptionAuth(model: string | undefined): boolean {
  return model?.trim().toLowerCase() === OPENAI_GPT_LIVE_OAUTH_ONLY_MODEL;
}

export function isSupportedOpenAIGptLiveModel(model: string | undefined): boolean {
  return isOpenAIGptLiveApiModel(model) || isOpenAIGptLiveSubscriptionModel(model);
}

export function resolveOpenAIQuicksilverVoice(model: string, value: unknown): OpenAIGptLiveVoice {
  const { voices, defaultVoice } = resolveOpenAIQuicksilverVoicePolicy(model);
  const normalized = normalizeOptionalLowercaseString(value);
  return voices.find((voice) => voice === normalized) ?? defaultVoice;
}

function resolveOpenAIQuicksilverVoicePolicy(model: string) {
  if (isOpenAIGptLiveApiModel(model)) {
    return {
      voices: OPENAI_GPT_LIVE_API_VOICES,
      defaultVoice:
        OPENAI_GPT_LIVE_API_DEFAULTS.voice satisfies (typeof OPENAI_GPT_LIVE_API_VOICES)[number],
    };
  }
  if (isOpenAIGptLiveSubscriptionModel(model)) {
    return {
      voices: OPENAI_GPT_LIVE_VOICES,
      defaultVoice:
        OPENAI_GPT_LIVE_SUBSCRIPTION_DEFAULTS.voice satisfies (typeof OPENAI_GPT_LIVE_VOICES)[number],
    };
  }
  return { voices: OPENAI_GPT_LIVE_UNLISTED_VOICES, defaultVoice: "marin" } as const;
}

export function isOpenAIGptLiveModel(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = model.trim().toLowerCase();
  return (
    normalized === OPENAI_GPT_LIVE_MODEL_PREFIX ||
    normalized.startsWith(`${OPENAI_GPT_LIVE_MODEL_PREFIX}-`)
  );
}

export const OPENAI_QUICKSILVER_CAPABILITIES = {
  transports: ["webrtc" as const, "gateway-relay" as const],
  handlesAgentConsult: true as const,
  supportsBargeIn: false,
  handlesInputAudioBargeIn: true,
  supportsActivationNameGating: false,
  supportsToolCalls: false,
  supportsVideoFrames: false,
} satisfies Partial<RealtimeVoiceProviderCapabilities> & { handlesAgentConsult: true };

export function resolveOpenAIQuicksilverVoiceCapabilities(model: string): {
  voices: readonly string[];
  voiceSelectionPolicy: "allowlist-default";
} {
  return {
    voices: resolveOpenAIQuicksilverVoicePolicy(model).voices,
    voiceSelectionPolicy: "allowlist-default",
  };
}
