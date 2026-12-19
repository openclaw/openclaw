import type {
  DecisionBatchV2,
  DecisionProviderContextV2,
  ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { CUSTOM_LOCAL_AUTH_MARKER } from "openclaw/plugin-sdk/provider-auth";
import {
  decodeOmlxDecisionResult,
  encodeOmlxDecisionRequest,
  supportsOmlxDecisionBatch,
} from "./decision-codec.js";
import { OMLX_DEFAULT_BASE_URL, OMLX_LOCAL_API_KEY, OMLX_PROVIDER_ID } from "./defaults.js";

const loadDecisionHttp = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/decisions-http-runtime"),
);

export async function evaluateOmlxDecision(
  batch: DecisionBatchV2,
  context: DecisionProviderContextV2,
): Promise<ProviderDecisionOutcomeV2> {
  context.signal.throwIfAborted();
  const baseUrl =
    context.model.baseUrl ??
    context.config.models?.providers?.[OMLX_PROVIDER_ID]?.baseUrl ??
    OMLX_DEFAULT_BASE_URL;
  const capabilities = context.model.inference?.decision;
  if (
    context.model.provider !== OMLX_PROVIDER_ID ||
    !baseUrl ||
    !supportsOmlxDecisionBatch(batch, context.reasoning, capabilities)
  ) {
    return { status: "unavailable", reason: "unsupported-input" };
  }
  const { evaluateDecisionHttp } = await loadDecisionHttp();
  context.signal.throwIfAborted();
  return evaluateDecisionHttp(context, {
    provider: OMLX_PROVIDER_ID,
    baseUrl,
    endpointPath: "decisions",
    body: JSON.stringify(encodeOmlxDecisionRequest(batch, context.model.id)),
    authHeaders: (apiKey): Record<string, string> =>
      apiKey === CUSTOM_LOCAL_AUTH_MARKER || apiKey === OMLX_LOCAL_API_KEY
        ? {}
        : { Authorization: `Bearer ${apiKey}` },
    decode: (payload) => decodeOmlxDecisionResult(batch, payload, capabilities),
  });
}
