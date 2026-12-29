import { createAliasOnlyPresetAppliers } from "openclaw/plugin-sdk/provider-onboard";

export const OPENROUTER_DEFAULT_MODEL_REF = "openrouter/auto";
// The free router picks a free model that is serving; any single free model can be rate-limited.
export const OPENROUTER_FREE_MODEL_REF = "openrouter/free";
export const {
  applyProviderConfig: applyOpenrouterProviderConfig,
  applyConfig: applyOpenrouterConfig,
} = createAliasOnlyPresetAppliers({
  modelRef: OPENROUTER_DEFAULT_MODEL_REF,
  alias: "OpenRouter",
});

export const { applyConfig: applyOpenrouterFreeConfig } = createAliasOnlyPresetAppliers({
  modelRef: OPENROUTER_FREE_MODEL_REF,
  alias: "OpenRouter Free",
});
