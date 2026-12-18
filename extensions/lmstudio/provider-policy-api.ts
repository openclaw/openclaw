import type { ProviderNormalizeConfigContext } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeLmstudioProviderConfig } from "./src/provider-base-url.js";

export function normalizeConfig({ providerConfig }: ProviderNormalizeConfigContext) {
  return normalizeLmstudioProviderConfig(providerConfig);
}

export function resolveToolSearchMode(): "tools" {
  return "tools";
}
