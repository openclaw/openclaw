/**
 * Resolves fast-mode state from agent config and runtime defaults.
 */
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { normalizeFastMode } from "../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeOpenAIServiceTier } from "../llm/providers/openai-fast-mode.js";
import { resolveProviderModelPolicySurface } from "../plugins/provider-model-routes.js";
import { type FastModeSource, resolveFastModeModelAutoOnSeconds } from "../shared/fast-mode.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import { resolveAliasedParamValue, resolveModelExtraParamSources } from "./model-extra-params.js";
import { resolveProviderFastModeRequestCapabilities } from "./provider-attribution.js";

export {
  DEFAULT_FAST_MODE_AUTO_ON_SECONDS,
  formatFastModeAutoProgressText,
  formatFastModeCommandOptions,
  formatFastModeCurrentStatus,
  formatFastModeSourceSuffix,
  formatFastModeStatusValue,
  formatFastModeValue,
  resolveFastModeForElapsed,
} from "../shared/fast-mode.js";
export type { FastModeAutoProgressState } from "../shared/fast-mode.js";

/** Only check provider-wide support here. Per-model speed depends on the selected route. */
export function resolveFastModeUnavailableMessage(provider: string) {
  const support = resolveProviderModelPolicySurface(provider)?.resolveFastModeSupport?.({
    provider,
    modelId: "",
    requestCapabilities: resolveProviderFastModeRequestCapabilities({ provider }),
  });
  return support === false ? "Fast mode is unavailable for the selected model." : undefined;
}

// Resolves effective fast-mode state from session, agent, model config, then
// default. Callers keep the source for diagnostics and prompt explanations.
type FastModeState = {
  mode: FastMode;
  /** Undefined preserves an inherited provider tier instead of manufacturing Standard. */
  requestMode: FastMode | undefined;
  enabled: boolean;
  source: FastModeSource;
  fastAutoOnSeconds: number;
};

export function resolveFastModeState(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  /** Undefined before a model is chosen; session, agent and global settings still apply. */
  model: string | undefined;
  agentId?: string;
  sessionEntry?: Pick<SessionEntry, "fastMode"> | undefined;
}): FastModeState {
  const { defaultParams, modelParams, agentModelParams, agentParams } =
    resolveModelExtraParamSources({
      config: params.cfg,
      provider: params.provider,
      modelId: params.model,
      agentId: params.agentId,
    });
  const fastAutoOnSeconds = resolveFastModeModelAutoOnSeconds({
    ...params,
    modelParamSources: [agentModelParams, modelParams],
  });
  let mode = normalizeFastMode(params.sessionEntry?.fastMode);
  let source: FastModeSource = "session";
  if (mode === undefined) {
    const agent =
      params.agentId && params.cfg ? readAgentConfigEntry(params.cfg, params.agentId) : undefined;
    mode = normalizeFastMode(
      params.agentId && params.cfg
        ? agent && (agent.fastModeDefault ?? params.cfg.agents?.defaults?.fastModeDefault)
        : params.cfg?.agents?.defaults?.fastModeDefault,
    );
    source = "agent";
  }
  if (mode === undefined) {
    const configuredRaw = resolveAliasedParamValue(
      [defaultParams, modelParams, agentModelParams, agentParams],
      ["fastMode", "fast_mode"],
    );
    mode = normalizeFastMode(configuredRaw as string | boolean | null | undefined);
    source = "config";
  }

  const tier =
    params.provider === "openai"
      ? normalizeOpenAIServiceTier(
          resolveAliasedParamValue(
            [defaultParams, modelParams, agentModelParams, agentParams],
            ["serviceTier", "service_tier"],
          ),
        )
      : undefined;
  const requestMode = mode ?? (tier ? undefined : false);
  if (mode === undefined && tier) {
    mode = tier === "ultrafast" ? "ultrafast" : tier === "priority";
    source = "config";
  }
  const enabled = mode === "auto" || mode === true || mode === "ultrafast";
  if (enabled && params.model && resolveFastModeUnavailableMessage(params.provider)) {
    return {
      mode: false,
      requestMode: false,
      enabled: false,
      source: "default",
      fastAutoOnSeconds,
    };
  }

  return {
    mode: mode ?? false,
    requestMode,
    enabled,
    source: mode === undefined ? "default" : source,
    fastAutoOnSeconds,
  };
}
