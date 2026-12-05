import type { ModelCatalogModel } from "@openclaw/model-catalog-core/model-catalog-types";

/** Project the authored scalar without granting runtime profile ownership. */
export function projectModelProfileDefaultValue(
  model: ModelCatalogModel,
  defaultThinkingLevel: string,
): ModelCatalogModel {
  return { ...model, compat: { ...model.compat, defaultThinkingLevel } };
}
