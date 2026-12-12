import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { Model } from "../llm/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";

/** Live serving evidence, separate from authored or static model metadata. Never persisted. */
export type ModelServingContextLimit = {
  id: string;
  api: string;
  baseUrl: string;
  tokens: number;
  /** Observation time survives catalog-worker transport; cache reads do not renew it. */
  observedAt?: number;
};

export type ProviderServingContextLimits = ReadonlyMap<string, readonly ModelServingContextLimit[]>;

type RuntimeServingContextLimit = ModelServingContextLimit & { observedAt: number };
// A local server can restart at the same URL without publishing new catalog facts.
const OVERFLOW_OBSERVATION_TTL_MS = 5 * 60_000;

// Keep this owner in the bootstrap-safe model graph, below discovery's async capture.
const runtimeServingLimits = resolveGlobalSingleton(
  Symbol.for("openclaw.runtimeServingContextLimits"),
  () => new Map<string, RuntimeServingContextLimit[]>(),
  (limits) => limits.clear(),
  "close-only",
);

/** Request observations supplement accepted catalog facts without rewriting a prepared row. */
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

/** Read only request-time evidence, so a catalog-only fact does not change overflow fallback copy. */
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
    modelTransportRoutesPhysicallyMatch(limit, model)
      ? limit.tokens
      : undefined;
  const observed = readRecordedModelServingContextLimit(model);
  // A newer accepted discovery can increase capacity again. Cached/older catalog facts
  // cannot erase a later overflow, and previously prepared rows keep their own evidence.
  if (discovered !== undefined && observed && (limit?.observedAt ?? 0) > observed.observedAt) {
    return discovered;
  }
  return observed === undefined ? discovered : Math.min(observed.tokens, discovered ?? Infinity);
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
  model: Model & { contextWindowSource?: "synthetic" },
  limits: ProviderServingContextLimits,
): Model & ModelWithServingContextLimit {
  const servingContextLimit = limits
    .get(model.provider)
    ?.find((limit) => limit.id === model.id && modelTransportRoutesPhysicallyMatch(limit, model));
  if (!servingContextLimit) {
    return model;
  }
  if (model.contextWindowSource === "synthetic") {
    const { contextWindowSource: _, ...row } = model;
    return { ...row, contextWindow: servingContextLimit.tokens, servingContextLimit };
  }
  return { ...model, servingContextLimit };
}
