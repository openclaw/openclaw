import { expect, it, vi } from "vitest";
import {
  buildGradiumSpeechRequestBody,
  DEFAULT_GRADIUM_VOICE_ID,
} from "../plugin-sdk/speech-provider.js";

type GeneratedSpeech = typeof import("../agents/model-profiles/gradium-speech.generated.js");

vi.mock("../agents/model-profiles/gradium-speech.generated.js", async (importOriginal) => ({
  ...(await importOriginal<GeneratedSpeech>()),
  GRADIUM_SPEECH_DEFAULTS: { voice: "alternate-voice" },
}));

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
