import { type FunctionResponse, FunctionResponseScheduling } from "@google/genai";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function buildGoogleLiveFunctionResponse(params: {
  callId: string;
  name: string;
  result: unknown;
  consult?: { interim: boolean; spokeInCallingTurn: boolean };
}): FunctionResponse {
  const { callId, name, result, consult } = params;
  const wrapsResult = !isRecord(result);
  const functionResponse: FunctionResponse = {
    id: callId,
    name,
    response: wrapsResult ? { output: result } : result,
  };
  const snapshot = JSON.stringify(functionResponse);
  const payload: FunctionResponse = JSON.parse(snapshot);
  if (!isRecord(payload.response) || (wrapsResult && !Object.hasOwn(payload.response, "output"))) {
    throw new Error("Google Live function response is missing required JSON output");
  }
  if (consult) {
    const { status, reason } = payload.response;
    const needsNoReply =
      reason === "steered_follow_up" ||
      (consult.interim && consult.spokeInCallingTurn && status === "working");
    payload.scheduling = needsNoReply
      ? FunctionResponseScheduling.SILENT
      : FunctionResponseScheduling.WHEN_IDLE;
    if (consult.interim) {
      payload.willContinue = true;
    }
  }
  return payload;
}
