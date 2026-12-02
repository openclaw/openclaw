import { type FunctionResponse, FunctionResponseScheduling } from "@google/genai";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type GoogleLiveSerializedFunctionResponse = {
  payload: FunctionResponse;
  serialized: string;
};

/**
 * Builds the JSON-normalized function response Google receives.
 *
 * `consult` is set for consult calls on models that support continuation; only their
 * results are scheduled. WHEN_IDLE makes the model respond to a result once it is idle.
 * For an interim (`willContinue`) result that response is the "checking" filler, for the
 * final result it is the spoken answer. A model that spoke in the turn that issued the
 * call has said its filler already. Asked for it again, it starts another turn that is
 * empty ("<no speech>"), repeats the filler, or guesses the answer (observed live on
 * gemini-3.8-live), so that interim is delivered SILENT.
 *
 * Throws when the result cannot be represented as a JSON object.
 */
export function buildGoogleLiveFunctionResponse(params: {
  callId: string;
  name: string;
  result: unknown;
  consult?: { interim: boolean; spokeInCallingTurn: boolean };
}): GoogleLiveSerializedFunctionResponse {
  const { callId, name, result, consult } = params;
  const wrapsResult = !isRecord(result);
  const functionResponse: FunctionResponse = {
    id: callId,
    name,
    response: wrapsResult ? { output: result } : result,
  };
  if (consult) {
    functionResponse.scheduling =
      consult.interim && consult.spokeInCallingTurn
        ? FunctionResponseScheduling.SILENT
        : FunctionResponseScheduling.WHEN_IDLE;
    if (consult.interim) {
      functionResponse.willContinue = true;
    }
  }
  const serialized = JSON.stringify(functionResponse);
  const payload: FunctionResponse = JSON.parse(serialized);
  if (!isRecord(payload.response) || (wrapsResult && !Object.hasOwn(payload.response, "output"))) {
    throw new Error("Google Live function response is missing required JSON output");
  }
  return { payload, serialized };
}

/**
 * The model can repeat its consult call while the first one is still working. The host
 * then submits the one result of that consult to every call, and the answer was spoken
 * once per call (observed live). A final result that already went to another call is
 * therefore delivered SILENT.
 */
export function silenceGoogleLiveFunctionResponse(payload: FunctionResponse): void {
  payload.scheduling = FunctionResponseScheduling.SILENT;
}
