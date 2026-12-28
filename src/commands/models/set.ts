import type { ModelRef } from "../../agents/model-selection.js";
import { getRuntimeConfig } from "../../config/config.js";
import { logConfigUpdated } from "../../config/logging.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { RuntimeEnv } from "../../runtime.js";
import { formatAgentModelOverride, updateDefaultModelPrimaryConfig } from "./shared.js";

async function resolveSetupHint(config: OpenClawConfig, { provider, model }: ModelRef) {
  const { buildProviderUnknownModelHintWithPlugin } =
    await import("../../plugins/provider-runtime.js");
  return buildProviderUnknownModelHintWithPlugin({
    provider,
    config,
    env: process.env,
    context: { config, env: process.env, provider, modelId: model },
  });
}

export async function modelsSetCommand(
  modelRaw: string,
  runtime: RuntimeEnv,
  field: "model" | "imageModel" = "model",
) {
  const repair =
    field === "model"
      ? (await import("../runtime-plugin-install.js")).repairModelSelectionRuntimePlugins
      : undefined;
  const {
    updated,
    warning: catalogWarning,
    uncatalogued,
  } = await updateDefaultModelPrimaryConfig({
    modelRaw,
    field,
  });
  const override = field === "model" && formatAgentModelOverride(getRuntimeConfig());
  if (catalogWarning) {
    const hint = uncatalogued ? await resolveSetupHint(updated, uncatalogued) : undefined;
    runtime.error?.(hint ? `${catalogWarning} ${hint}` : catalogWarning);
  }
  const selectedModel =
    resolveAgentModelPrimaryValue(updated.agents?.defaults?.[field]) ?? modelRaw;
  const warnings = repair ? await repair({ cfg: updated, model: selectedModel }) : [];
  for (const warning of warnings) {
    runtime.error?.(warning);
  }

  logConfigUpdated(runtime);
  runtime.log(`${field === "model" ? "Default" : "Image"} model: ${selectedModel}`);
  if (override) {
    runtime.log(`Agent override: ${override}`);
    runtime.log("To change it, send /model <model> -a in that agent's chat.");
  }
}
