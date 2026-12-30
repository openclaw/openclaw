import type { OpenClawConfig } from "../config/types.openclaw.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { buildConfiguredModelCatalog } from "./model-selection-shared.js";

type ModelWindows = Pick<
  ModelCatalogEntry,
  "provider" | "id" | "contextWindows" | "contextWindowDefault"
>;

export function createConfiguredModelWindowFilter(cfg: OpenClawConfig) {
  let configuredModels: ModelCatalogEntry[] | undefined;
  return <T extends ModelWindows>(entry: T): T => {
    if (!entry.contextWindows) {
      return entry;
    }
    configuredModels ??= buildConfiguredModelCatalog({ cfg });
    return cfg.models?.mode === "replace" ||
      findModelInCatalog(configuredModels, entry.provider, entry.id)
      ? { ...entry, contextWindows: undefined, contextWindowDefault: undefined }
      : entry;
  };
}
