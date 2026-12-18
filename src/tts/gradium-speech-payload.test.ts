import { expect, it, vi } from "vitest";
import {
  buildGradiumSpeechRequestBody,
  DEFAULT_GRADIUM_VOICE_ID,
  resolveGradiumSpeechPlaybackFormat,
} from "../plugin-sdk/speech-provider.js";

type GeneratedSpeech = typeof import("../agents/model-profiles/gradium-speech.generated.js");

vi.mock("../agents/model-profiles/gradium-speech.generated.js", async (importOriginal) => ({
  ...(await importOriginal<GeneratedSpeech>()),
  GRADIUM_SPEECH_DEFAULTS: { voice: "alternate-voice", outputFormat: "opus" },
}));

it("uses the profiled format for audio files and preserves the other playback targets", () => {
  expect(resolveGradiumSpeechPlaybackFormat("audio-file")).toBe("opus");
  expect(resolveGradiumSpeechPlaybackFormat("voice-note")).toBe("opus");
  expect(resolveGradiumSpeechPlaybackFormat("telephony")).toBe("wav");
});

it("exports the generated Gradium voice while preserving explicit payload values", () => {
  expect(DEFAULT_GRADIUM_VOICE_ID).toBe("alternate-voice");
  for (const voiceId of [DEFAULT_GRADIUM_VOICE_ID, "explicit-voice"]) {
    expect(buildGradiumSpeechRequestBody({ text: "Hello", voiceId, outputFormat: "wav" })).toEqual({
      text: "Hello",
      voice_id: voiceId,
      only_audio: true,
      output_format: "wav",
      json_config: '{"padding_bonus":0}',
    });
  }
});
