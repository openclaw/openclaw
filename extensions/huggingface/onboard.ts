import {
  createModelCatalogPresetAppliers,
  createProviderConnectionPresetAppliers,
} from "openclaw/plugin-sdk/provider-onboard";
import {
  HUGGINGFACE_BASE_URL,
  HUGGINGFACE_MODEL_CATALOG,
  HUGGINGFACE_STARTER_MODEL_ID,
} from "./models.js";

export const HUGGINGFACE_DEFAULT_MODEL_REF = `huggingface/${HUGGINGFACE_STARTER_MODEL_ID}`;

const huggingfacePreset = {
  primaryModelRef: HUGGINGFACE_DEFAULT_MODEL_REF,
  resolveParams: () => ({
    providerId: "huggingface",
    api: "openai-completions",
    baseUrl: HUGGINGFACE_BASE_URL,
    catalogModels: HUGGINGFACE_MODEL_CATALOG,
    aliases: [
      { modelRef: HUGGINGFACE_DEFAULT_MODEL_REF, alias: "Hugging Face DeepSeek V4.1 Flash" },
    ],
  }),
} satisfies Parameters<typeof createProviderConnectionPresetAppliers<[]>>[0];

export const { applyConfig: applyHuggingfaceConfig } =
  createModelCatalogPresetAppliers(huggingfacePreset);
export const { applyConfig: applyHuggingfaceConnectionConfig } =
  createProviderConnectionPresetAppliers(huggingfacePreset);
