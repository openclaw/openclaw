import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const UPSTAGE_MANIFEST_PROVIDER = buildManifestModelProviderConfig({
  providerId: "upstage",
  catalog: manifest.modelCatalog.providers.upstage,
});

export const UPSTAGE_BASE_URL = UPSTAGE_MANIFEST_PROVIDER.baseUrl;
export const UPSTAGE_MODEL_CATALOG: ModelDefinitionConfig[] = UPSTAGE_MANIFEST_PROVIDER.models;
export const UPSTAGE_DEFAULT_MODEL_ID = "solar-pro-4";
export const UPSTAGE_DEFAULT_MODEL_REF = `upstage/${UPSTAGE_DEFAULT_MODEL_ID}`;
