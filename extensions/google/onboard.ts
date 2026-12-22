import {
  applyAgentDefaultModelPrimary,
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/provider-onboard";

export const GOOGLE_GEMINI_DEFAULT_MODEL = "google/gemini-4-carbon";
const RETIRED_GOOGLE_GEMINI_MODEL_REFS = new Set([
  "gemini-3-pro",
  "gemini-3-pro-preview",
  "google/gemini-3-pro",
  "google/gemini-3-pro-preview",
]);

function isRetiredGeminiModelRef(value: string): boolean {
  const modelRef = value.trim();
  if (RETIRED_GOOGLE_GEMINI_MODEL_REFS.has(modelRef)) {
    return true;
  }
  return modelRef.endsWith("/gemini-3-pro") || modelRef.endsWith("/gemini-3-pro-preview");
}

function hasRetiredGeminiDefaultModelRefs(cfg: OpenClawConfig): boolean {
  const defaults = cfg.agents?.defaults;
  if (resolveAgentModelFallbackValues(defaults?.model).some(isRetiredGeminiModelRef)) {
    return true;
  }

  const models = defaults?.models;
  if (models && Object.keys(models).some((modelRef) => isRetiredGeminiModelRef(modelRef))) {
    return true;
  }

  const providerConfigs = cfg.models?.providers;
  if (!providerConfigs) {
    return false;
  }
  return Object.values(providerConfigs).some((providerConfig) =>
    providerConfig.models?.some((providerModel) => isRetiredGeminiModelRef(providerModel.id)),
  );
}

export function applyGoogleGeminiModelDefault(cfg: OpenClawConfig): {
  next: OpenClawConfig;
  changed: boolean;
} {
  const currentPrimary = resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  if (currentPrimary === GOOGLE_GEMINI_DEFAULT_MODEL && !hasRetiredGeminiDefaultModelRefs(cfg)) {
    return { next: cfg, changed: false };
  }
  return {
    next: applyAgentDefaultModelPrimary(cfg, GOOGLE_GEMINI_DEFAULT_MODEL),
    changed: true,
  };
}
