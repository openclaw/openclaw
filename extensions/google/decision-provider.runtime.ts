import {
  supportsDecisionStateType,
  type DecisionBatchV2,
  type DecisionProviderContextV2,
  type ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { evaluateDecisionHttp } from "openclaw/plugin-sdk/decisions-http-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  decodeGeminiDecisionResult,
  encodeGeminiDecisionRequest,
  supportsGeminiDecisionBatch,
} from "./decision-codec.js";
import { parseGeminiAuth } from "./gemini-auth.js";
import { resolveTrustedGoogleGenerativeAiBaseUrl } from "./http-request.js";

export async function evaluateGeminiDecision(
  batch: DecisionBatchV2,
  context: DecisionProviderContextV2,
): Promise<ProviderDecisionOutcomeV2> {
  context.signal.throwIfAborted();
  const capabilities = context.model.inference?.decision;
  if (
    context.model.provider !== "google" ||
    capabilities?.protocol !== "gemini-decisions" ||
    (context.reasoning !== undefined && context.reasoning !== "auto") ||
    !supportsGeminiDecisionBatch(batch) ||
    !supportsDecisionStateType(capabilities, batch.state.type)
  ) {
    return { status: "unavailable", reason: "unsupported-input" };
  }
  let baseUrl: string;
  try {
    baseUrl = resolveTrustedGoogleGenerativeAiBaseUrl(context.model.baseUrl);
  } catch {
    return { status: "unavailable", reason: "transport" };
  }
  return evaluateDecisionHttp(context, {
    provider: "google",
    baseUrl,
    endpointPath: "decisions",
    body: encodeGeminiDecisionRequest(batch, context.model.id),
    authHeaders: (apiKey) => parseGeminiAuth(apiKey).headers,
    isBadRequestAuthenticationError: (payload) =>
      isRecord(payload) &&
      isRecord(payload.error) &&
      Array.isArray(payload.error.details) &&
      payload.error.details.some(
        (detail: unknown) =>
          isRecord(detail) &&
          detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          detail.domain === "googleapis.com" &&
          detail.reason === "API_KEY_INVALID",
      ),
    maxResponseBytes: 4_194_304,
    decode: (payload) => decodeGeminiDecisionResult(batch, payload, context.model.id, capabilities),
  });
}
