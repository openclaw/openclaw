import { describe, expect, it } from "vitest";
import {
  resolveVoiceProviderCandidates,
  type VoiceModelProvider,
} from "./voice-models.js";

const providers: VoiceModelProvider[] = [
  {
    id: "elevenlabs",
    defaultModel: "eleven_v3",
    models: ["eleven_v3", "eleven_multilingual_v2"],
  },
  { id: "openai", defaultModel: "gpt-4o-mini-tts", models: ["gpt-4o-mini-tts"] },
];

const candidateKeys = (candidates: ReturnType<typeof resolveVoiceProviderCandidates>) =>
  candidates.map((candidate) =>
    candidate.voiceModel
      ? `${candidate.voiceModel.provider}/${candidate.voiceModel.model}`
      : candidate.provider,
  );

describe("resolveVoiceProviderCandidates", () => {
  it("keeps configured fallback order when a later ref uses the primary provider", () => {
    const candidates = resolveVoiceProviderCandidates({
      primaryProvider: "elevenlabs",
      providers,
      voiceModelConfig: {
        primary: "elevenlabs/eleven_v3",
        fallbacks: ["openai/gpt-4o-mini-tts", "elevenlabs/eleven_multilingual_v2"],
      },
    });
    expect(candidateKeys(candidates)).toEqual([
      "elevenlabs/eleven_v3",
      "openai/gpt-4o-mini-tts",
      "elevenlabs/eleven_multilingual_v2",
    ]);
  });

  it("puts a bare primary provider first when no configured ref resolves to it", () => {
    const candidates = resolveVoiceProviderCandidates({
      primaryProvider: "elevenlabs",
      providers,
      voiceModelConfig: {
        primary: "openai/gpt-4o-mini-tts",
        fallbacks: ["elevenlabs/eleven_unsupported"],
      },
    });
    expect(candidateKeys(candidates)).toEqual(["elevenlabs", "openai/gpt-4o-mini-tts"]);
  });

  it("falls back to the bare primary provider when no voice model config exists", () => {
    const candidates = resolveVoiceProviderCandidates({
      primaryProvider: "elevenlabs",
      providers,
    });
    expect(candidateKeys(candidates)).toEqual(["elevenlabs", "openai"]);
  });
});
