import type {
  DecisionBatchV2,
  DecisionProviderContextV2,
  ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { evaluateDecisionHttp } from "openclaw/plugin-sdk/decisions-http-runtime";
import { resolveMergedModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import { hasUnsupportedDecisionParams } from "openclaw/plugin-sdk/provider-http";
import { decodeParallelDecisionResult, encodeParallelDecisionRequest } from "./decision-codec.js";

export async function evaluateParallelDecision(
  batch: DecisionBatchV2,
  context: DecisionProviderContextV2,
): Promise<ProviderDecisionOutcomeV2> {
  context.signal.throwIfAborted();
  const providerConfig = resolveMergedModelProviderConfig(context.config, "parallel");
  const hasMergedProviderParams = Object.values(providerConfig?.params ?? {}).some(
    (value) => value !== undefined,
  );
  const body = encodeParallelDecisionRequest(batch);
  if (
    context.model.id !== "decisions-fast" ||
    (context.reasoning !== undefined && context.reasoning !== "auto") ||
    hasMergedProviderParams ||
    hasUnsupportedDecisionParams(context, "parallel") ||
    !body
  ) {
    return { status: "unavailable", reason: "unsupported-input" };
  }
  return evaluateDecisionHttp(context, {
    provider: "parallel",
    baseUrl: context.model.baseUrl ?? providerConfig?.baseUrl ?? "https://api.parallel.ai/v1",
    endpointPath: "decisions",
    body,
    authHeaders: (apiKey) => ({ "x-api-key": apiKey }),
    decode: (payload) =>
      decodeParallelDecisionResult(batch, payload, context.model.inference?.decision),
  });
}
