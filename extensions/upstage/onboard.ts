import {
  createModelCatalogPresetAppliers,
  createProviderConnectionPresetAppliers,
} from "openclaw/plugin-sdk/provider-onboard";
import { UPSTAGE_BASE_URL, UPSTAGE_DEFAULT_MODEL_REF, UPSTAGE_MODEL_CATALOG } from "./models.js";

const upstagePreset = {
  primaryModelRef: UPSTAGE_DEFAULT_MODEL_REF,
  resolveParams: () => ({
    providerId: "upstage",
    api: "openai-completions",
    baseUrl: UPSTAGE_BASE_URL,
    catalogModels: () => UPSTAGE_MODEL_CATALOG,
    aliases: [{ modelRef: UPSTAGE_DEFAULT_MODEL_REF, alias: "Solar Pro 4" }],
  }),
} satisfies Parameters<typeof createProviderConnectionPresetAppliers<[]>>[0];

export const { applyConfig: applyUpstageConfig } = createModelCatalogPresetAppliers(upstagePreset);
export const { applyConfig: applyUpstageConnectionConfig } =
  createProviderConnectionPresetAppliers(upstagePreset);
