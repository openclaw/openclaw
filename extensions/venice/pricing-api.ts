import { normalizeModelPricingCatalog } from "openclaw/plugin-sdk/model-catalog-pricing";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { asFiniteNumberInRange, asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

function readVeniceRates(value: unknown): ModelDefinitionConfig["cost"] | undefined {
  const row = asOptionalRecord(value);
  const [input, output, cacheRead, cacheWrite] = [
    "input",
    "output",
    "cache_input",
    "cache_write",
  ].map((field, index) => {
    if (index >= 2 && row?.[field] === undefined) {
      return 0;
    }
    return asFiniteNumberInRange(asOptionalRecord(row?.[field])?.usd, { min: 0 });
  });
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return { input, output, cacheRead, cacheWrite };
}

export function parseVeniceModelPricing(value: unknown): ModelDefinitionConfig["cost"] | undefined {
  const row = asOptionalRecord(value);
  const base = readVeniceRates(row);
  if (!base || row?.extended === undefined) {
    return base;
  }
  const extended = asOptionalRecord(row.extended);
  const rates = readVeniceRates(extended);
  const threshold = asFiniteNumberInRange(extended?.context_token_threshold, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    maxExclusive: true,
  });
  if (!rates || threshold === undefined) {
    return undefined;
  }
  if (
    ["cache_input", "cache_write"].some(
      (field) => row[field] !== undefined && extended?.[field] === undefined,
    )
  ) {
    return undefined;
  }
  const start = Math.floor(threshold) + 1;
  return {
    ...base,
    tieredPricing: [
      { ...base, range: [0, start] },
      { ...rates, range: [start] },
    ],
  };
}

export function parseVenicePricingCatalog(
  payload: unknown,
): Map<string, ModelDefinitionConfig["cost"]> | undefined {
  return normalizeModelPricingCatalog(asOptionalRecord(payload)?.data, parseVeniceModelPricing, {
    readPricing: (model) =>
      model.type === "text" ? asOptionalRecord(model.model_spec)?.pricing : undefined,
  });
}
