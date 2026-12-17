import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export function buildUpstageProvider(): ModelProviderConfig {
  return buildManifestModelProviderConfig({
    providerId: "upstage",
    catalog: manifest.modelCatalog.providers.upstage,
  });
}
