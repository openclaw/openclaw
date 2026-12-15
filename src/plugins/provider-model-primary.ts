import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelRefForConfig,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export function applyPrimaryModel(
  cfg: OpenClawConfig,
  model: string,
  opts?: { preserveExistingPrimary?: boolean; agentRuntimeId?: string },
): OpenClawConfig {
  const normalizedModel = normalizeAgentModelRefForConfig(model);
  const models = {
    ...normalizeAgentModelMapForConfig(cfg.agents?.defaults?.models ?? {}),
  };

  const existingModel = cfg.agents?.defaults?.model;
  const existingPrimary =
    typeof existingModel === "string"
      ? existingModel
      : typeof existingModel === "object"
        ? existingModel?.primary
        : undefined;
  const normalizedExistingPrimary = existingPrimary
    ? normalizeAgentModelRefForConfig(existingPrimary)
    : undefined;
  const preservedPrimary = opts?.preserveExistingPrimary ? normalizedExistingPrimary : undefined;
  const entry = models[normalizedModel] ?? {};
  models[normalizedModel] =
    preservedPrimary === undefined && opts?.agentRuntimeId
      ? { ...entry, agentRuntime: { id: opts.agentRuntimeId } }
      : entry;
  const existingFallbacks =
    typeof existingModel === "object"
      ? existingModel?.fallbacks?.map(normalizeAgentModelRefForConfig)
      : undefined;
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        models,
        model: {
          ...(existingFallbacks ? { fallbacks: existingFallbacks } : undefined),
          primary: preservedPrimary ?? normalizedModel,
        },
      },
    },
  };
}
