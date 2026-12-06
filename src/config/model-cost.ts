import type { ModelDefinitionConfig } from "./types.models.js";

/** Merge rates without letting inherited tiers silently replace authored flat or zero pricing. */
export function mergeModelCost(
  lowerPriority: ModelDefinitionConfig["cost"] | undefined,
  higherPriority: ModelDefinitionConfig["cost"] | undefined,
): ModelDefinitionConfig["cost"] | undefined {
  if (!lowerPriority || !higherPriority) {
    return higherPriority ?? lowerPriority;
  }
  if (Object.keys(higherPriority).length === 0) {
    return lowerPriority;
  }
  const { tieredPricing: _tieredPricing, unpriced, ...lowerPriorityRates } = lowerPriority;
  if (!unpriced?.length) {
    return { ...lowerPriorityRates, ...higherPriority };
  }
  // An authored rate (including zero) prices its bucket, not the other missing buckets.
  const stillUnpriced = unpriced.filter((key) => higherPriority[key] === undefined);
  const missing = [...new Set([...stillUnpriced, ...(higherPriority.unpriced ?? [])])];
  return {
    ...lowerPriorityRates,
    ...higherPriority,
    ...(missing.length ? { unpriced: missing } : {}),
  };
}
