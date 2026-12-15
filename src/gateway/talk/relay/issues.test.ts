import { describe, expect, it } from "vitest";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { resolveTalkRealtimeRelayPresentation } from "./issues.js";

const INTERNAL_REALTIME_VOICE_PROVIDER = Symbol.for("openclaw.internal.realtime-voice-provider.v1");

function providerWithVoiceProjection(
  project: (config: Record<string, unknown>) => Record<string, unknown>,
): RealtimeVoiceProviderPlugin {
  const provider = {
    id: "google",
    label: "Google Live Voice",
    defaultModel: "gemini-4-live",
    models: ["gemini-4-live"],
    voices: [],
    capabilities: {
      transports: ["provider-websocket", "gateway-relay"],
      inputAudioFormats: [],
      outputAudioFormats: [],
    },
  };
  Object.defineProperty(provider, INTERNAL_REALTIME_VOICE_PROVIDER, {
    configurable: true,
    value: {
      isBrowserSessionConfigured: () => true,
      projectPublicProjection: ({
        config,
      }: {
        providerConfig: Record<string, unknown>;
        config: Record<string, unknown>;
      }) => ({ config: project(config) }),
    },
  });
  return provider as unknown as RealtimeVoiceProviderPlugin;
}

describe("resolveTalkRealtimeRelayPresentation", () => {
  it("returns the provider-projected voice instead of the configured voice", () => {
    const provider = providerWithVoiceProjection((config) => {
      const { voice: _voice, ...publicConfig } = config;
      return publicConfig;
    });
    const presentation = resolveTalkRealtimeRelayPresentation({
      provider,
      providerConfig: { model: "gemini-4-live", voice: "voicekey_stateless_example" },
      voice: "voice_stored_example",
      clientCapabilities: [],
      voiceSelectionVoices: [],
    });

    expect(presentation.publicModel).toBe("gemini-4-live");
    expect(presentation.voice).toBeUndefined();
    expect(presentation.selection.voice).toBeUndefined();
  });

  it("removes replicated voice IDs from a non-Google relay response", () => {
    const provider = {
      id: "openai",
      label: "OpenAI Realtime",
      defaultModel: "gpt-realtime",
      models: ["gpt-realtime"],
      voices: ["alloy"],
      capabilities: {
        transports: ["gateway-relay"],
        inputAudioFormats: [],
        outputAudioFormats: [],
      },
    } as unknown as RealtimeVoiceProviderPlugin;
    const presentation = resolveTalkRealtimeRelayPresentation({
      provider,
      providerConfig: { model: "gpt-realtime", voice: "alloy" },
      voice: "voicekey_AbCd+Ef/Gh==",
      clientCapabilities: [],
      voiceSelectionVoices: [],
    });
    expect(presentation.voice).toBeUndefined();
    expect(presentation.selection.voice).toBeUndefined();
  });

  it("keeps an opaque voice ID owned by the resolved non-Google provider", () => {
    const provider = {
      id: "xai",
      label: "xAI Realtime",
      defaultModel: "grok-realtime",
      models: ["grok-realtime"],
      voices: ["voice_support", "ara"],
      capabilities: {
        transports: ["gateway-relay"],
        inputAudioFormats: [],
        outputAudioFormats: [],
      },
    } as unknown as RealtimeVoiceProviderPlugin;
    const presentation = resolveTalkRealtimeRelayPresentation({
      provider,
      providerConfig: { model: "grok-realtime", voice: "voice_support" },
      voice: "voice_support",
      clientCapabilities: [],
      voiceSelectionVoices: ["voice_support", "ara"],
    });
    expect(presentation.voice).toBe("voice_support");
    expect(presentation.selection.voice).toBe("voice_support");
  });
});
