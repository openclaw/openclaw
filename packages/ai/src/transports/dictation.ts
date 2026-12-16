import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";

export function supportsDictationAudio(
  model: {
    api?: string;
    provider?: string;
    baseUrl?: string;
    input?: readonly string[];
    catalogInput?: readonly string[];
  },
  policy?: { transport?: unknown; persistent?: boolean },
): boolean {
  const input = model.catalogInput ?? model.input;
  if (!Array.isArray(input) || !input.includes("text") || !input.includes("audio")) {
    return false;
  }
  if (model.api !== "openai-responses") {
    return model.api === "openai-completions" || model.api === "google-generative-ai";
  }
  if (policy?.persistent) {
    return false;
  }
  const transport = policy?.transport;
  return (
    (transport !== "websocket" && transport !== "websocket-cached" && transport !== "auto") ||
    !supportsNativeOpenAIResponsesEndpoint({
      provider: model.provider ?? "",
      api: model.api,
      baseUrl: model.baseUrl,
    })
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
