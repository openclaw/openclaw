import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  encodeGeminiWav,
  modelDictationRecording,
  supportsDictationAudio,
} from "../transports/dictation.js";
import { prepareModelRequestBody } from "../transports/model-request-body.js";

export function prepareGoogleDictation(
  model: Parameters<typeof supportsDictationAudio>[0],
  options?: object,
) {
  const recording = modelDictationRecording.get(options);
  if (!recording || typeof recording !== "object") {
    return undefined;
  }
  if (!supportsDictationAudio(model, encodeGeminiWav)) {
    throw new Error("Dictation audio is unavailable for this route. Send again as text.");
  }
  const attach = <T>(payload: T): T => {
    if (!isRecord(payload) || !Array.isArray(payload.contents)) {
      throw new Error("Missing dictation input. Send again as text.");
    }
    const matches: unknown[] = payload.contents.filter(recording.matchesInput);
    const turn = matches[0];
    if (
      matches.length !== 1 ||
      !isRecord(turn) ||
      turn.role !== "user" ||
      !Array.isArray(turn.parts) ||
      !turn.parts.some(
        (part) => isRecord(part) && typeof part.text === "string" && part.text.trim(),
      )
    ) {
      throw new Error("Missing or ambiguous dictation input. Send again as text.");
    }
    const data = recording.take();
    if (!data) {
      throw new Error("Dictation audio cannot be replayed. Send again as text.");
    }
    const parts = [...turn.parts, encodeGeminiWav(data)];
    return {
      ...payload,
      contents: payload.contents.map((item: unknown) =>
        item === turn ? { ...turn, parts } : item,
      ),
    };
  };
  return {
    attach,
    prepareBody: (finalize?: (payload: unknown) => unknown) =>
      prepareModelRequestBody(options, (payload) => {
        const request = attach(payload);
        return finalize ? finalize(request) : request;
      }),
    onCompleted: recording.onCompleted,
  };
}
