import { type FunctionResponse, FunctionResponseScheduling } from "@google/genai";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type GoogleLiveSerializedFunctionResponse = {
  payload: FunctionResponse;
  serialized: string;
};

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
    const status = wrapsResult ? undefined : result.status;
    functionResponse.scheduling =
      status === "already_delivered" ||
      (status === "working" && consult.interim && consult.spokeInCallingTurn)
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
