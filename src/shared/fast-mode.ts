import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { modelKey } from "./model-key.js";

export type { FastMode } from "@openclaw/normalization-core/string-coerce";

export const DEFAULT_FAST_MODE_AUTO_ON_SECONDS = 60;

export type FastModeSource = "session" | "agent" | "config" | "default";

export type FastModeAutoProgressState = {
  offAnnounced: boolean;
  resetAnnounced: boolean;
};

type FastModeModelConfig = {
  params?: Record<string, unknown>;
};

type FastModeConfig = {
  agents?: {
    defaults?: {
      models?: Record<string, FastModeModelConfig | undefined>;
    };
  };
};

function normalizeFastModeAutoOnSeconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function resolveFastModeModelAutoOnSeconds(params: {
  cfg: FastModeConfig | undefined;
  provider?: string;
  model?: string;
  modelParamSources?: readonly (Record<string, unknown> | undefined)[];
}): number {
  const sources = params.modelParamSources ?? [
    params.cfg?.agents?.defaults?.models?.[modelKey(params.provider ?? "", params.model ?? "")]
      ?.params,
  ];
  for (const modelParams of sources) {
    const seconds =
      normalizeFastModeAutoOnSeconds(modelParams?.fastAutoOnSeconds) ??
      normalizeFastModeAutoOnSeconds(modelParams?.fast_auto_on_seconds) ??
      normalizeFastModeAutoOnSeconds(modelParams?.fastSeconds) ??
      normalizeFastModeAutoOnSeconds(modelParams?.fast_seconds);
    if (seconds !== undefined) {
      return seconds;
    }
  }
  return DEFAULT_FAST_MODE_AUTO_ON_SECONDS;
}

export function resolveFastModeForElapsed(params: {
  mode?: FastMode;
  startedAtMs: number;
  fastAutoOnSeconds?: number;
  nowMs?: number;
}) {
  const nowMs = params.nowMs ?? Date.now();
  const elapsedMs = Math.max(0, nowMs - params.startedAtMs);
  const fastAutoOnSeconds =
    normalizeFastModeAutoOnSeconds(params.fastAutoOnSeconds) ?? DEFAULT_FAST_MODE_AUTO_ON_SECONDS;
  const thresholdMs = fastAutoOnSeconds * 1000;
  const enabled =
    params.mode === "auto"
      ? elapsedMs <= thresholdMs
      : params.mode === true || params.mode === "ultrafast";
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  return {
    mode: params.mode,
    enabled,
    elapsedSeconds,
    fastAutoOnSeconds,
  };
}

export function formatFastModeAutoProgressText(params: {
  enabled: boolean;
  elapsedSeconds: number;
  fastAutoOnSeconds?: number;
}): string {
  if (params.enabled) {
    return "💨Fast: auto-on";
  }
  const fastAutoOnSeconds =
    normalizeFastModeAutoOnSeconds(params.fastAutoOnSeconds) ?? DEFAULT_FAST_MODE_AUTO_ON_SECONDS;
  return `💨Fast: auto-off(${params.elapsedSeconds}s>=${fastAutoOnSeconds}s)`;
}

export function formatFastModeValue(
  mode: FastMode | undefined,
): "auto" | "ultrafast" | "on" | "off" {
  return mode === "auto" || mode === "ultrafast" ? mode : mode === true ? "on" : "off";
}

export function formatFastModeConfirmation(mode: FastMode | undefined): string {
  if (mode === "ultrafast") {
    return "Ultrafast mode enabled.";
  }
  return mode === "auto" ? "Fast mode set to auto." : `Fast mode ${mode ? "enabled" : "disabled"}.`;
}

export function formatFastModeAutoLabel(params?: { fastAutoOnSeconds?: number }): string {
  const fastAutoOnSeconds =
    normalizeFastModeAutoOnSeconds(params?.fastAutoOnSeconds) ?? DEFAULT_FAST_MODE_AUTO_ON_SECONDS;
  return `auto (${fastAutoOnSeconds} sec)`;
}

export function formatFastModeStatusValue(params: {
  mode: FastMode | undefined;
  fastAutoOnSeconds?: number;
}): string {
  if (params.mode === "auto") {
    return formatFastModeAutoLabel({ fastAutoOnSeconds: params.fastAutoOnSeconds });
  }
  return formatFastModeValue(params.mode);
}

export function formatFastModeCommandOptions(params?: { fastAutoOnSeconds?: number }): string {
  return `on, off, ultrafast, ${formatFastModeAutoLabel({
    fastAutoOnSeconds: params?.fastAutoOnSeconds,
  })}, default, status`;
}

export function formatFastModeSourceSuffix(source: FastModeSource | undefined): string {
  switch (source) {
    case "session":
      return " (session)";
    case "agent":
      return " (default: agent)";
    case "config":
      return " (default: model)";
    case "default":
      return " (default)";
    default:
      return "";
  }
}

// Reasons Claude Code reports in `fast_mode_disabled_reason`; unknown codes stay verbatim.
const FAST_MODE_DECLINED_REASON_TEXT: Readonly<Record<string, string>> = {
  free: "this account has no plan or usage credits that include Fast",
  preference: "the organization has turned Fast off",
  extra_usage_disabled: "usage credits are turned off for this account",
  model_not_allowed: "Fast isn't allowed for this model",
  not_first_party: "this provider doesn't offer Fast",
  disabled_by_env: "Fast is disabled in this environment",
};

/** Plain-language reason a provider ran a requested Fast turn at standard speed. */
export function formatFastModeDeclined(params: { provider?: string; reason: string }): string {
  const provider = params.provider === "anthropic" ? "Anthropic" : (params.provider ?? "Provider");
  return `${provider} declined Fast: ${FAST_MODE_DECLINED_REASON_TEXT[params.reason] ?? params.reason}`;
}

export function formatFastModeCurrentStatus(params: {
  mode: FastMode | undefined;
  source?: FastModeSource;
  fastAutoOnSeconds?: number;
  label?: string;
  declined?: { provider?: string; reason: string };
}): string {
  const label = params.label ?? "Current fast mode";
  if (params.declined) {
    return `${label}: off (${formatFastModeDeclined(params.declined)}). Choose a speed or model again to retry.`;
  }
  return `${label}: ${formatFastModeStatusValue({
    mode: params.mode,
    fastAutoOnSeconds: params.fastAutoOnSeconds,
  })}${formatFastModeSourceSuffix(params.source)}.`;
}

export type UltrafastFallback = "fast" | "standard";

export function formatUltrafastFallbackNotice(fallback: UltrafastFallback, model: string): string {
  return fallback === "fast"
    ? `Requested speed switched from Ultrafast to Fast: ${model} does not support Ultrafast.`
    : `Requested speed switched from Ultrafast to Standard: ${model} does not support Ultrafast or Fast.`;
}
