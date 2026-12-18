// Private provider construction helpers; keep registry and execution imports out of this leaf.
import type { SpeechSynthesisResult, SpeechSynthesisTarget } from "../tts/tts-runtime-types.js";
export type { SpeechProviderPlugin } from "../plugins/types.js";
export {
  normalizeApplyTextNormalization,
  normalizeLanguageCode,
  normalizeSeed,
  requireInRange,
  resolveSpeechProviderApiKey,
} from "../tts/tts-provider-helpers.js";
export { parseSpeechDirectiveNumberOverride } from "../tts/directive-number.js";
export { createSpeechDirectiveParser } from "../tts/directive-parser.js";
export {
  createOpenAiCompatibleSpeechProvider,
  type OpenAiCompatibleSpeechProviderBaseUrlPolicy,
  type OpenAiCompatibleSpeechProviderConfig,
  type OpenAiCompatibleSpeechProviderExtraJsonBodyField,
  type OpenAiCompatibleSpeechProviderOptions,
} from "../tts/openai-compatible-speech-provider.js";

export { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";

export { retryAsync } from "../infra/retry.js";
export { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export {
  buildOpenAiSpeechRequestBody,
  OPENAI_TTS_MODELS,
  OPENAI_TTS_VOICES,
} from "../tts/openai-speech-payload.js";
export {
  buildGradiumSpeechRequestBody,
  DEFAULT_GRADIUM_VOICE_ID,
} from "../tts/gradium-speech-payload.js";

/** Finalizes buffered speech synthesis output, transcoding to Opus for voice-note targets. */
export async function finalizeSpeechSynthesisOutput(params: {
  audioBuffer: Buffer;
  outputFormat: string;
  target: SpeechSynthesisTarget;
  tempPrefix: string;
  timeoutMs: number;
  fileExtension?: string;
}): Promise<SpeechSynthesisResult> {
  if (params.target === "voice-note") {
    const { transcodeAudioBufferToOpus } = await import("./media-runtime.js");
    return {
      audioBuffer: await transcodeAudioBufferToOpus({
        audioBuffer: params.audioBuffer,
        inputExtension: params.outputFormat,
        tempPrefix: params.tempPrefix,
        timeoutMs: params.timeoutMs,
      }),
      outputFormat: "opus",
      fileExtension: ".opus",
      voiceCompatible: true,
    };
  }
  return {
    audioBuffer: params.audioBuffer,
    outputFormat: params.outputFormat,
    fileExtension: params.fileExtension ?? `.${params.outputFormat}`,
    voiceCompatible: false,
  };
}
