import type { Model } from "../llm/types.js";
import { readLiveServingContextLimit } from "../plugins/provider-catalog-expiry.js";
import { modelTransportRoutesMatch } from "./model-compat-catalog.js";

/** Live serving evidence, separate from authored or static model metadata. Never persisted. */
export type ModelServingContextLimit = {
  id: string;
  api: string;
  baseUrl: string;
  tokens: number;
};

export type ProviderServingContextLimits = ReadonlyMap<string, readonly ModelServingContextLimit[]>;

type ModelWithServingContextLimit = Pick<Model, "id"> &
  Partial<Pick<Model, "provider" | "api" | "baseUrl">> & {
    servingContextLimit?: ModelServingContextLimit;
  };

/** An endpoint override cannot borrow the original server's observed capacity. */
export function readModelServingContextWindow(
  model: ModelWithServingContextLimit,
): number | undefined {
  const limit = model.servingContextLimit;
  const discovered =
    limit &&
    limit.id === model.id &&
    model.api === limit.api &&
    model.baseUrl &&
    modelTransportRoutesMatch(limit, model)
      ? limit.tokens
      : undefined;
  const observed =
    model.provider && model.api && model.baseUrl
      ? readLiveServingContextLimit({
          id: model.id,
          provider: model.provider,
          api: model.api,
          baseUrl: model.baseUrl,
        })?.tokens
      : undefined;
  return observed === undefined ? discovered : Math.min(observed, discovered ?? Infinity);
}

/** Authored limits can narrow, but not widen, the observed capacity on this route. */
export function effectiveModelServingContextWindow(
  model: ModelWithServingContextLimit & { contextTokens?: number; contextWindow?: number },
): number | undefined {
  const serving = readModelServingContextWindow(model);
  return serving === undefined
    ? undefined
    : Math.min(serving, model.contextTokens ?? Infinity, model.contextWindow ?? Infinity);
}

/** Project only accepted same-route evidence after authored catalog merging has finished. */
export function applyModelServingContextLimit(
  model: Model,
  limits: ProviderServingContextLimits,
): Model & ModelWithServingContextLimit {
  const servingContextLimit = limits
    .get(model.provider)
    ?.find((limit) => limit.id === model.id && modelTransportRoutesMatch(limit, model));
  return servingContextLimit ? { ...model, servingContextLimit } : model;
}
