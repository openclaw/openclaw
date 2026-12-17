import {
  createModelCatalogPresetAppliers,
  createProviderConnectionPresetAppliers,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/provider-onboard";
import { UPSTAGE_BASE_URL, UPSTAGE_DEFAULT_MODEL_REF, UPSTAGE_MODEL_CATALOG } from "./models.js";

const UPSTAGE_API = "openai-completions";

function resolveUpstageConnection(cfg: OpenClawConfig) {
  const existingProvider = cfg.models?.providers?.upstage;
  const existingBaseUrl =
    typeof existingProvider?.baseUrl === "string" ? existingProvider.baseUrl.trim() : "";
  const existingApi = typeof existingProvider?.api === "string" ? existingProvider.api : "";
  return {
    providerId: "upstage",
    api: existingApi || UPSTAGE_API,
    baseUrl: existingBaseUrl || UPSTAGE_BASE_URL,
  };
}

const upstageCatalogPreset = {
  primaryModelRef: UPSTAGE_DEFAULT_MODEL_REF,
  resolveParams: (cfg: OpenClawConfig) => ({
    ...resolveUpstageConnection(cfg),
    catalogModels: () => UPSTAGE_MODEL_CATALOG,
    aliases: [{ modelRef: UPSTAGE_DEFAULT_MODEL_REF, alias: "Solar Pro 4" }],
  }),
} satisfies Parameters<typeof createModelCatalogPresetAppliers<[]>>[0];

const upstageConnectionPreset = {
  primaryModelRef: UPSTAGE_DEFAULT_MODEL_REF,
  resolveParams: (cfg: OpenClawConfig) => ({
    ...resolveUpstageConnection(cfg),
    // Credential setup is connection-only: never materialize manifest catalog
    // rows into saved config, including under models.mode: "replace".
    catalogModels: [] as const,
    aliases: [{ modelRef: UPSTAGE_DEFAULT_MODEL_REF, alias: "Solar Pro 4" }],
  }),
} satisfies Parameters<typeof createProviderConnectionPresetAppliers<[]>>[0];

export const { applyConfig: applyUpstageConfig } =
  createModelCatalogPresetAppliers(upstageCatalogPreset);
export const { applyConfig: applyUpstageConnectionConfig } =
  createProviderConnectionPresetAppliers(upstageConnectionPreset);
