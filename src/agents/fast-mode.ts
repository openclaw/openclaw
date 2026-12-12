/**
 * Resolves fast-mode state from agent config and runtime defaults.
 */
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { normalizeFastMode } from "../auto-reply/thinking.shared.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeOpenAIServiceTier } from "../llm/providers/openai-fast-mode.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  type FastModeSource,
  formatFastModeDeclined,
  resolveFastModeModelAutoOnSeconds,
} from "../shared/fast-mode.js";
import { sameModelRoute } from "../shared/model-key.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import { resolveAliasedParamValue, resolveModelExtraParamSources } from "./model-extra-params.js";

export {
  DEFAULT_FAST_MODE_AUTO_ON_SECONDS,
  formatFastModeAutoProgressText,
  formatFastModeCommandOptions,
  formatFastModeCurrentStatus,
  formatFastModeDeclined,
  formatFastModeSourceSuffix,
  formatFastModeStatusValue,
  formatFastModeValue,
  resolveFastModeForElapsed,
} from "../shared/fast-mode.js";
export type { FastModeAutoProgressState } from "../shared/fast-mode.js";

// Resolves effective fast-mode state from session, agent, model config, then
// default. Callers keep the source for diagnostics and prompt explanations.
type FastModeState = {
  mode: FastMode;
  /** Undefined preserves an inherited provider tier instead of manufacturing Standard. */
  requestMode: FastMode | undefined;
  enabled: boolean;
  source: FastModeSource;
  fastAutoOnSeconds: number;
  /** Provider reason this model declined Fast for the session; the turn runs at standard speed. */
  declinedReason?: string;
};

export function resolveFastModeState(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  /** Undefined before a model is chosen; session, agent and global settings still apply. */
  model: string | undefined;
  agentId?: string;
  sessionEntry?: Pick<SessionEntry, "fastMode" | "fastModeDeclined"> | undefined;
  sessionModel?: { provider: string; model: string };
  /** Runtime that will run the turn; a stored refusal applies only to the runtime that reported it. */
  agentRuntimeId?: string;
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
  const sameRoute = !params.sessionModel || sameModelRoute(params, params.sessionModel);
  let mode = sameRoute ? normalizeFastMode(params.sessionEntry?.fastMode) : undefined;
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
  const declined = params.sessionEntry?.fastModeDeclined;
  // A declined Fast request costs a rejected round trip and reports Fast that never ran.
  if (
    enabled &&
    declined &&
    params.model &&
    params.agentRuntimeId === declined.runtime &&
    sameModelRoute(params, declined)
  ) {
    return {
      mode: false,
      requestMode: false,
      enabled: false,
      source,
      fastAutoOnSeconds,
      declinedReason: declined.reason,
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

const fastModeLog = createSubsystemLogger("fast-mode");

/** Turns a CLI-reported Fast refusal into the session record, logging it once per turn. */
export function recordFastModeDeclined(params: {
  agentMeta:
    | { fastModeDeclined?: { runtime: string; reason: string }; requestedFastMode?: FastMode }
    | undefined;
  provider: string | undefined;
  model: string | undefined;
  session: string | undefined;
}): NonNullable<SessionEntry["fastModeDeclined"]> | undefined {
  const declined = params.agentMeta?.fastModeDeclined;
  const requested = params.agentMeta?.requestedFastMode;
  // Only a turn that asked for Fast can have it refused.
  if (!declined || requested === undefined || requested === false) {
    return undefined;
  }
  if (!params.provider || !params.model) {
    return undefined;
  }
  const { reason, runtime } = declined;
  fastModeLog.warn(
    `${formatFastModeDeclined({ provider: params.provider, reason })} (${reason}). ${params.provider}/${params.model} ran at standard speed on ${runtime}; session ${params.session ?? "unknown"} stops requesting Fast there until its speed or model changes.`,
  );
  return { provider: params.provider, model: params.model, runtime, reason };
}
