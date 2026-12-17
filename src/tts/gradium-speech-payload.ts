import { GRADIUM_SPEECH_DEFAULTS } from "../agents/model-profiles/gradium-speech.generated.js";

export const DEFAULT_GRADIUM_VOICE_ID = GRADIUM_SPEECH_DEFAULTS.voice;

export function buildGradiumSpeechRequestBody(params: {
  text: string;
  voiceId: string;
  outputFormat: "wav" | "opus" | "ulaw_8000";
}) {
  return {
    text: params.text,
    voice_id: params.voiceId,
    only_audio: true,
    output_format: params.outputFormat,
    json_config: JSON.stringify({ padding_bonus: 0 }),
  };
}
