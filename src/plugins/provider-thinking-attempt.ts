import { normalizeOpenAIReasoningEffort } from "../../packages/ai/src/providers/openai-reasoning-effort.js";
import { normalizeCatalogRouteBaseUrl } from "../agents/model-compat-catalog.js";
import type { ProviderDynamicModelResult } from "./provider-plugin.types.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";

const accountReasoningEfforts = Symbol.for("openclaw.accountReasoningEfforts");
type ModelRoute = Pick<ProviderRuntimeModel, "provider" | "id" | "api" | "baseUrl">;
type ObservedEfforts = Readonly<ModelRoute & { efforts: readonly string[] }>;
type EffortCarrier = { [accountReasoningEfforts]?: ObservedEfforts };

export function stripProviderDynamicModelFacts(
  result: ProviderDynamicModelResult,
): ProviderRuntimeModel {
  if (!Object.hasOwn(result, "accountReasoningEfforts")) {
    return result;
  }
  const { accountReasoningEfforts: _accountReasoningEfforts, ...model } = result;
  return model;
}

export function attachAccountReasoningEfforts(
  model: ProviderRuntimeModel,
  efforts: unknown,
): ProviderRuntimeModel & EffortCarrier {
  if (model.api !== "openai-responses" || !Array.isArray(efforts)) {
    return model;
  }
  const observed = [...efforts];
  if (
    !observed.every(
      (effort): effort is string => typeof effort === "string" && effort.trim() !== "",
    )
  ) {
    return model;
  }
  const { provider, id, api, baseUrl } = model;
  return {
    ...model,
    [accountReasoningEfforts]: Object.freeze({
      provider,
      id,
      api,
      baseUrl,
      efforts: Object.freeze(observed.map(normalizeOpenAIReasoningEffort)),
    }),
  };
}

export function readAccountReasoningEfforts(
  model: ModelRoute & EffortCarrier,
): readonly string[] | undefined {
  const observed = model[accountReasoningEfforts];
  if (
    observed &&
    model.api === "openai-responses" &&
    observed.provider === model.provider &&
    observed.id === model.id &&
    observed.api === model.api &&
    normalizeCatalogRouteBaseUrl(observed.baseUrl) === normalizeCatalogRouteBaseUrl(model.baseUrl)
  ) {
    return observed.efforts;
  }
  return undefined;
}
