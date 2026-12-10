import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export function buildMalibuProvider() {
  return buildManifestModelProviderConfig({
    providerId: "malibu",
    catalog: manifest.modelCatalog.providers.malibu,
  });
}

const MALIBU_DEFAULT_MODEL_ID = "deepseek/deepseek-v4.1-flash";
export const MALIBU_DEFAULT_MODEL_REF = `malibu/${MALIBU_DEFAULT_MODEL_ID}` as const;
