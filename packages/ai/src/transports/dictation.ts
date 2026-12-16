import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export const encodeResponsesWav = (data: string) => ({
  type: "input_audio",
  audio_url: `data:audio/wav;base64,${data}`,
});
export const encodeCompletionsWav = (data: string) => ({
  type: "input_audio",
  input_audio: { data, format: "wav" },
});
export const encodeGeminiWav = (data: string) => ({ inlineData: { mimeType: "audio/wav", data } });

type DictationEncoder = (data: string) => object;
const dictationEncoders = new Map<string, DictationEncoder>([
  ["openai-responses", encodeResponsesWav],
  ["openai-completions", encodeCompletionsWav],
  ["google-generative-ai", encodeGeminiWav],
]);

export function supportsDictationAudio(
  model: {
    api?: string;
    compat?: unknown;
    input?: readonly string[];
    catalogInput?: readonly string[];
  },
  expected?: DictationEncoder,
): boolean {
  const input = model.catalogInput ?? model.input;
  const encoder = model.api && dictationEncoders.get(model.api);
  return (
    Boolean(encoder) &&
    (model.api !== "openai-completions" ||
      asOptionalRecord(model.compat)?.requiresStringContent !== true) &&
    (!expected || encoder === expected) &&
    Array.isArray(input) &&
    input.includes("text") &&
    input.includes("audio")
  );
}

const DICTATION_RECORDING = Symbol("modelDictationRecording");
type DictationRecording = {
  take: () => string | undefined;
  matchesInput: (input: unknown) => boolean;
  onCompleted: () => void;
};

export const modelDictationRecording = {
  set(options: object, recording: DictationRecording): void {
    Reflect.set(options, DICTATION_RECORDING, recording);
  },
  get(options: object | undefined) {
    // SAFETY: Only set() writes this private symbol, with a typed dictation recording.
    return options && (Reflect.get(options, DICTATION_RECORDING) as DictationRecording | undefined);
  },
  assertSupported(
    model: Parameters<typeof supportsDictationAudio>[0],
    options: object | undefined,
    encoderApi: unknown,
  ): void {
    if (
      modelDictationRecording.get(options) &&
      (encoderApi !== model.api || !supportsDictationAudio(model))
    ) {
      throw new Error("This model cannot receive dictation audio. Send again as text.");
    }
  },
  copy(source: object | undefined, target: object): void {
    const recording = modelDictationRecording.get(source);
    if (recording) {
      modelDictationRecording.set(target, recording);
    }
  },
};

const modelInputSource = Symbol("openclaw.modelInputSource");

export function bindDictationInputPart(source: object, target: object): void {
  const identity = Reflect.get(source, modelInputSource);
  if (identity) {
    Object.defineProperty(target, modelInputSource, { value: identity, enumerable: true });
  }
}

export function bindModelInputMessage(source: object): (input: unknown) => boolean {
  const identity = {};
  Object.defineProperty(source, modelInputSource, { value: identity, enumerable: true });
  return (input) =>
    typeof input === "object" &&
    input !== null &&
    Reflect.get(input, modelInputSource) === identity;
}
