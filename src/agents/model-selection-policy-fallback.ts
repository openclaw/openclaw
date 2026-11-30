import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelKey, type ModelRef } from "./model-ref-shared.js";
import { warnDisallowedConfiguredModel } from "./model-selection-warnings.js";
import { ToolAuthorizationError } from "./tool-input-error.js";

export function resolveDisallowedCatalogSelection(params: {
  current: ModelRef;
  allowed: {
    allowedCatalog: readonly ModelCatalogEntry[];
    allows: (ref: ModelRef) => boolean;
  };
  hasFallbacks: boolean;
  visibility: { configPath: string | null; repairConfigPath: string };
}): ModelRef | null {
  const { current, allowed, visibility } = params;
  // Initial catalog substitution must honor the same strictness as runtime failover.
  if (!params.hasFallbacks) {
    throw new ToolAuthorizationError(
      `Configured model "${modelKey(current.provider, current.model)}" is not allowed by ${visibility.configPath ?? "modelPolicy.allow"} and model fallback is disabled. Update the configured model or ${visibility.repairConfigPath}.`,
    );
  }
  const fallback = allowed.allowedCatalog.find((entry) =>
    allowed.allows({ provider: entry.provider, model: entry.id }),
  );
  if (!fallback) {
    return null;
  }
  warnDisallowedConfiguredModel(
    modelKey(current.provider, current.model),
    modelKey(fallback.provider, fallback.id),
    visibility.configPath,
    visibility.repairConfigPath,
  );
  return { provider: fallback.provider, model: fallback.id };
}
