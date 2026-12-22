import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isMinimaxVlmProvider } from "../minimax-vlm.js";
import { findModelInCatalog, modelSupportsVision } from "../model-catalog-lookup.js";
import type { ModelRef } from "../model-ref-shared.js";
import { findNormalizedProviderValue } from "../model-selection.js";
import { readCapturedPreparedModelRuntimeCatalog } from "../prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import {
  coerceToolModelConfig,
  resolveDefaultModelRef,
  type ToolModelConfig,
} from "./model-config.helpers.js";

export type ImageModelConfig = ToolModelConfig;

export function coerceImageModelConfig(cfg?: OpenClawConfig): ImageModelConfig {
  return coerceToolModelConfig(cfg?.agents?.defaults?.imageModel);
}

export { resolveConfiguredImageModelRefs } from "../image-model-config.js";

export function resolveProviderVisionModelFromConfig(params: {
  cfg?: OpenClawConfig;
  provider: string;
}): string | null {
  if (isMinimaxVlmProvider(params.provider)) {
    return null;
  }
  const providerCfg = findNormalizedProviderValue(params.cfg?.models?.providers, params.provider);
  const models = providerCfg?.models ?? [];
  const picked = models.find((m) => Boolean((m?.id ?? "").trim()) && m.input?.includes("image"));
  const id = (picked?.id ?? "").trim();
  if (!id) {
    return null;
  }
  const slash = id.indexOf("/");
  const idProvider = slash === -1 ? "" : normalizeLowercaseStringOrEmpty(id.slice(0, slash));
  const selectedProvider = normalizeLowercaseStringOrEmpty(params.provider);
  return idProvider && idProvider === selectedProvider ? id : `${params.provider}/${id}`;
}

export function resolveCatalogVisionDefaultModel(
  cfg: OpenClawConfig | undefined,
  preparedModelRuntime: PreparedModelRuntimeSnapshot | undefined,
): ModelRef | undefined {
  const primary = resolveDefaultModelRef(cfg);
  if (!primary || !preparedModelRuntime || isMinimaxVlmProvider(primary.provider)) {
    return undefined;
  }
  const catalog =
    readCapturedPreparedModelRuntimeCatalog(preparedModelRuntime) ??
    preparedModelRuntime.modelCatalog;
  return modelSupportsVision(findModelInCatalog(catalog.entries, primary.provider, primary.model))
    ? primary
    : undefined;
}
