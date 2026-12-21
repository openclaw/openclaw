import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentModelFallbackValues } from "../config/model-input.js";
import { hasSessionAutoModelFallbackProvenance } from "../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import { resolveAgentModelConfigForRuntime, resolveAgentConfig } from "./agent-scope-config.js";
import {
  hasLegacyAutoFallbackWithoutOrigin,
  resolveAgentModelFallbacksOverride,
  resolveSubagentSpawnModelFallbacksOverride,
} from "./agent-scope.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import type { ModelFallbackAvailability } from "./model-fallback.types.js";
import type { ModelManifestNormalizationContext, ModelRef } from "./model-ref-shared.js";
import { normalizeModelSelection, resolveConfiguredModelRef } from "./model-selection-shared.js";

export const NO_MODEL_CONFIGURED_MESSAGE =
  "No model is configured. Choose one in Settings → Models, send `/model <provider/model>` in chat, or run `openclaw models set <provider/model>`.";

export function resolveDefaultModelForAgent(
  params: {
    cfg: OpenClawConfig;
    agentId?: string;
    allowManifestNormalization?: boolean;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
): ModelRef | undefined {
  return resolveConfiguredModelRef({ ...params, defaultProvider: DEFAULT_PROVIDER });
}

export function requireDefaultModelForAgent(
  params: Parameters<typeof resolveDefaultModelForAgent>[0],
): ModelRef {
  const model = resolveDefaultModelForAgent(params);
  if (!model) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  return model;
}

export function resolveSubagentConfiguredModelSelection(params: {
  cfg: OpenClawConfig;
  agentId: string;
  includeAgentPrimary?: boolean;
  modelRuntime?: "native" | "acp";
}): string | undefined {
  const agentConfig = resolveAgentConfig(params.cfg, params.agentId);
  return (
    normalizeModelSelection(agentConfig?.subagents?.model) ??
    normalizeModelSelection(params.cfg.agents?.defaults?.subagents?.model) ??
    (params.includeAgentPrimary === false
      ? undefined
      : normalizeModelSelection(
          resolveAgentModelConfigForRuntime(agentConfig, params.modelRuntime),
        ))
  );
}

function modelFallbackAvailabilityFromModels(
  models: string[],
  source: "explicit" | "inherited",
): ModelFallbackAvailability {
  return models.length > 0
    ? { kind: "active", models, source }
    : { kind: "none_configured", source };
}

export function modelFallbackOverrideFromAvailability(
  availability: ModelFallbackAvailability,
): string[] | undefined {
  switch (availability.kind) {
    case "active":
      return availability.source === "inherited" ? undefined : availability.models;
    case "none_configured":
      return availability.source === "inherited" ? undefined : [];
    default:
      return [];
  }
}

export function resolveConfiguredModelFallbacks(params: {
  cfg: OpenClawConfig;
  agentId?: string;
}): string[] {
  if (params.agentId) {
    const override = resolveAgentModelFallbacksOverride(params.cfg, params.agentId);
    if (override !== undefined) {
      return override;
    }
  }
  return resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model);
}

export function resolveModelFallbackAvailability(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string | null;
  hasSessionModelOverride: boolean;
  selectedModel?: ModelRef;
  modelOverrideSource?: "auto" | "user";
  hasAutoFallbackProvenance?: boolean;
  modelSelectionLocked?: boolean;
  modelFallbacksOverride?: string[];
  subagentSpawnLineage?: boolean;
  selectionContext?: "chat";
}): ModelFallbackAvailability {
  if (params.modelSelectionLocked) {
    return { kind: "disabled_by_model_selection_lock" };
  }
  if (params.modelFallbacksOverride !== undefined) {
    return modelFallbackAvailabilityFromModels(params.modelFallbacksOverride, "explicit");
  }
  const hiddenSubagent = isSubagentSessionKey(params.sessionKey);
  const spawnModel =
    hiddenSubagent &&
    params.subagentSpawnLineage === true &&
    params.modelOverrideSource === "user" &&
    params.hasAutoFallbackProvenance === true;
  const canUseConfiguredFallbacks =
    spawnModel ||
    params.modelOverrideSource === "auto" ||
    (params.modelOverrideSource === undefined && params.hasAutoFallbackProvenance === true);
  let hasSessionModelOverride = params.hasSessionModelOverride;
  if (hasSessionModelOverride && !canUseConfiguredFallbacks) {
    const selected = params.selectedModel;
    const primary = selected && resolveDefaultModelForAgent(params);
    if (
      !selected ||
      !primary ||
      primary.provider !== selected.provider ||
      primary.model !== selected.model
    ) {
      if (params.selectionContext === "chat" && params.modelOverrideSource === "user") {
        const models = resolveConfiguredModelFallbacks(params);
        if (models.length > 0) {
          return modelFallbackAvailabilityFromModels(models, "explicit");
        }
      }
      return { kind: "disabled_by_model_override" };
    }
    hasSessionModelOverride = false;
  }
  const useSubagentFallbacks = hiddenSubagent
    ? hasSessionModelOverride
    : params.subagentSpawnLineage === true &&
      (hasSessionModelOverride || params.modelOverrideSource !== "user");
  const fallbacksOverride = useSubagentFallbacks
    ? resolveSubagentSpawnModelFallbacksOverride(params.cfg, params.agentId)
    : resolveAgentModelFallbacksOverride(params.cfg, params.agentId);
  const source =
    fallbacksOverride !== undefined || hasSessionModelOverride ? "explicit" : "inherited";
  return modelFallbackAvailabilityFromModels(
    fallbacksOverride ?? resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model),
    source,
  );
}

export function resolveAutomaticSpawnFallbacks(cfg: OpenClawConfig, agentId: string) {
  return modelFallbackOverrideFromAvailability(
    resolveModelFallbackAvailability({
      cfg,
      agentId,
      hasSessionModelOverride: true,
      modelOverrideSource: "auto",
      subagentSpawnLineage: true,
    }),
  );
}

export function sessionModelFallbackSelection(
  entry: SessionEntry | undefined,
  selected?: ModelRef,
  turnModelOverride?: string,
) {
  const subagentSpawnLineage = (entry?.spawnDepth ?? 0) > 0;
  const oneOff = subagentSpawnLineage && Boolean(normalizeOptionalString(turnModelOverride));
  const hasSessionModelOverride =
    !oneOff &&
    entry?.modelOverrideSource !== "default" &&
    Boolean(
      normalizeOptionalString(entry?.modelOverride) ||
      normalizeOptionalString(entry?.providerOverride),
    ) &&
    !hasLegacyAutoFallbackWithoutOrigin(entry);
  return {
    hasSessionModelOverride: oneOff || hasSessionModelOverride,
    modelOverrideSource:
      hasSessionModelOverride && entry?.modelOverrideSource !== "default"
        ? entry?.modelOverrideSource
        : undefined,
    hasAutoFallbackProvenance:
      (hasSessionModelOverride && hasSessionAutoModelFallbackProvenance(entry, selected)) ||
      undefined,
    subagentSpawnLineage: subagentSpawnLineage && !oneOff,
  };
}

export function resolveSessionModelFallbackAvailability(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKey: string | undefined,
  entry: SessionEntry | undefined,
  selectedModel?: ModelRef,
  selectionContext?: "chat",
  modelSelectionLocked?: boolean,
): ModelFallbackAvailability {
  return resolveModelFallbackAvailability({
    cfg,
    agentId,
    sessionKey,
    selectedModel,
    selectionContext,
    ...sessionModelFallbackSelection(entry, selectedModel),
    modelSelectionLocked: entry?.modelSelectionLocked || modelSelectionLocked,
  });
}

export function resolveEffectiveModelFallbacks(
  params: Parameters<typeof resolveModelFallbackAvailability>[0],
): string[] | undefined {
  return modelFallbackOverrideFromAvailability(resolveModelFallbackAvailability(params));
}
