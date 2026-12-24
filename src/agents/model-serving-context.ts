import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { Model } from "../llm/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";

export type ModelServingContextLimit = {
  id: string;
  api: string;
  baseUrl: string;
  tokens: number;
  observedAt?: number;
};

export type ProviderModelObservations = {
  servingLimits: ModelServingContextLimit[];
  sizes?: {
    api: string;
    baseUrl: string;
    byId: ReadonlyMap<string, number | undefined>;
  };
};

type RuntimeServingContextLimit = ModelServingContextLimit & { observedAt: number };
const OVERFLOW_OBSERVATION_TTL_MS = 5 * 60_000;

const runtimeServingLimits = resolveGlobalSingleton(
  Symbol.for("openclaw.runtimeServingContextLimits"),
  () => new Map<string, RuntimeServingContextLimit[]>(),
  (limits) => limits.clear(),
  "close-only",
);

export function recordModelServingContextLimit(
  limit: ModelServingContextLimit,
  provider: string,
): void {
  const key = normalizeProviderId(provider);
  const now = Date.now();
  const limits = (runtimeServingLimits.get(key) ?? []).filter(
    (entry) => now - entry.observedAt < OVERFLOW_OBSERVATION_TTL_MS,
  );
  const index = limits.findIndex(
    (entry) => entry.id === limit.id && modelTransportRoutesPhysicallyMatch(entry, limit),
  );
  const observed = { ...limit, observedAt: limit.observedAt ?? now };
  if (index < 0) {
    limits.push(observed);
  } else {
    limits[index] = observed;
  }
  runtimeServingLimits.set(key, limits);
}

type ModelWithServingContextLimit = Pick<Model, "id"> &
  Partial<Pick<Model, "provider" | "api" | "baseUrl">> & {
    servingContextLimit?: ModelServingContextLimit;
  };

export function readRecordedModelServingContextLimit(
  model: ModelWithServingContextLimit,
): RuntimeServingContextLimit | undefined {
  if (!model.provider || !model.api || !model.baseUrl) {
    return undefined;
  }
  const now = Date.now();
  return runtimeServingLimits
    .get(normalizeProviderId(model.provider))
    ?.find(
      (entry) =>
        now - entry.observedAt < OVERFLOW_OBSERVATION_TTL_MS &&
        entry.id === model.id &&
        modelTransportRoutesPhysicallyMatch(entry, model),
    );
}

export function readModelServingContextWindow(
  model: ModelWithServingContextLimit,
): number | undefined {
  const limit = model.servingContextLimit;
  const discovered =
    limit &&
    limit.id === model.id &&
    model.api === limit.api &&
    model.baseUrl &&
    modelTransportRoutesPhysicallyMatch(limit, model)
      ? limit.tokens
      : undefined;
  const observed = readRecordedModelServingContextLimit(model);
  if (discovered !== undefined && observed && (limit?.observedAt ?? 0) > observed.observedAt) {
    return discovered;
  }
  return observed === undefined ? discovered : Math.min(observed.tokens, discovered ?? Infinity);
}

export function effectiveModelServingContextWindow(
  model: ModelWithServingContextLimit & { contextTokens?: number; contextWindow?: number },
): number | undefined {
  const serving = readModelServingContextWindow(model);
  return serving === undefined
    ? undefined
    : Math.min(serving, model.contextTokens ?? Infinity, model.contextWindow ?? Infinity);
}

export function withModelServingContextWindow<T extends { contextTokens?: number }>(
  model: T,
  contextWindow: number,
): T & { contextWindow: number } {
  return {
    ...model,
    contextWindow,
    ...(model.contextTokens !== undefined && {
      contextTokens: Math.min(model.contextTokens, contextWindow),
    }),
  };
}

export function applyModelObservations(
  model: Model,
  observations: ReadonlyMap<string, ProviderModelObservations>,
): Model & ModelWithServingContextLimit {
  const observed = observations.get(model.provider);
  if (!observed) {
    return model;
  }
  const servingContextLimit = observed.servingLimits.find(
    (limit) => limit.id === model.id && modelTransportRoutesPhysicallyMatch(limit, model),
  );
  const { sizes } = observed;
  const parameterCount =
    model.parameterCount === undefined &&
    sizes &&
    model.api === sizes.api &&
    model.baseUrl?.trim() &&
    modelTransportRoutesPhysicallyMatch(sizes, model)
      ? sizes.byId.get(model.id)
      : undefined;
  if (!servingContextLimit && parameterCount === undefined) {
    return model;
  }
  return {
    ...model,
    ...(servingContextLimit ? { servingContextLimit } : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
  };
}
