export function supportsDictationAudio(model: {
  api?: string;
  input?: readonly string[];
  catalogInput?: readonly string[];
}): boolean {
  const input = model.catalogInput ?? model.input;
  return (
    (model.api === "openai-responses" ||
      model.api === "openai-completions" ||
      model.api === "google-generative-ai") &&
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
