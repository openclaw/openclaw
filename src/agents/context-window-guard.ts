import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveConfiguredContextTokenLimits } from "./context-resolution.js";
import { CONTEXT_WINDOW_HARD_MIN_TOKENS } from "./defaults.js";
import { isLocalProviderEndpoint } from "./provider-attribution.js";

export { CONTEXT_WINDOW_HARD_MIN_TOKENS } from "./defaults.js";
const CONTEXT_WINDOW_WARN_BELOW_TOKENS = 8_000;
const CONTEXT_WINDOW_HARD_MIN_RATIO = 0.1;
const CONTEXT_WINDOW_WARN_BELOW_RATIO = 0.2;

type ContextWindowSource = "model" | "modelsConfig" | "agentContextTokens" | "default";

export type ContextWindowInfo = {
  tokens: number;
  referenceTokens?: number;
  source: ContextWindowSource;
};

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const int = Math.floor(value);
  return int > 0 ? int : null;
}

export function resolveContextWindowInfo(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  modelId: string;
  modelContextTokens?: number;
  modelContextWindow?: number;
  modelServingContextWindow?: number;
  modelContextWindowSource?: "synthetic";
  defaultTokens: number;
}): ContextWindowInfo {
  const configured = resolveConfiguredContextTokenLimits(
    { cfg: params.cfg, provider: params.provider, model: params.modelId },
    normalizePositiveInt,
  );
  const reportedTokens = normalizePositiveInt(params.modelContextTokens);
  const configuredWindow = configured.configuredContextWindow;
  const fromModelsConfig =
    configured.effectiveConfiguredTokens ??
    (configuredWindow !== undefined &&
    (reportedTokens === null || reportedTokens >= configuredWindow)
      ? configuredWindow
      : undefined);
  const nativeWindow =
    normalizePositiveInt(configured.fixedContextWindow) ??
    (params.modelContextWindowSource === "synthetic"
      ? null
      : normalizePositiveInt(params.modelContextWindow));
  const fromModel =
    reportedTokens && nativeWindow
      ? Math.min(reportedTokens, nativeWindow)
      : (reportedTokens ?? nativeWindow);
  const estimate =
    params.modelContextWindowSource === "synthetic"
      ? normalizePositiveInt(params.modelContextWindow)
      : null;
  const defaultTokens =
    normalizePositiveInt(params.defaultTokens) ?? CONTEXT_WINDOW_WARN_BELOW_TOKENS;
  const resolved: ContextWindowInfo = fromModelsConfig
    ? { tokens: fromModelsConfig, source: "modelsConfig" }
    : fromModel
      ? { tokens: fromModel, source: "model" }
      : { tokens: estimate ?? defaultTokens, source: "default" };
  const servingWindow = params.modelServingContextWindow;
  return servingWindow !== undefined && servingWindow <= resolved.tokens
    ? { tokens: servingWindow, source: "model" }
    : resolved;
}

export function resolveVerifiedModelContextWindow(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  modelId: string;
  modelContextWindow?: number;
  modelServingContextWindow?: number;
  modelContextWindowSource?: "synthetic";
}): number | undefined {
  const configured = resolveConfiguredContextTokenLimits(
    { cfg: params.cfg, provider: params.provider, model: params.modelId },
    normalizePositiveInt,
  );
  const configuredWindow = configured.configuredContextWindow;
  const nativeWindow =
    normalizePositiveInt(configured.fixedContextWindow) ??
    (params.modelContextWindowSource === "synthetic"
      ? null
      : normalizePositiveInt(params.modelContextWindow));
  const baseWindow = configuredWindow ?? nativeWindow ?? undefined;
  const servingWindow = normalizePositiveInt(params.modelServingContextWindow);
  return servingWindow !== null && (baseWindow === undefined || servingWindow <= baseWindow)
    ? servingWindow
    : baseWindow;
}

type ContextWindowGuardResult = ContextWindowInfo & {
  hardMinTokens: number;
  warnBelowTokens: number;
  shouldWarn: boolean;
  shouldBlock: boolean;
};

function resolveContextWindowGuardThresholds(tokens: number) {
  return {
    hardMinTokens: Math.max(
      CONTEXT_WINDOW_HARD_MIN_TOKENS,
      Math.floor(tokens * CONTEXT_WINDOW_HARD_MIN_RATIO),
    ),
    warnBelowTokens: Math.max(
      CONTEXT_WINDOW_WARN_BELOW_TOKENS,
      Math.floor(tokens * CONTEXT_WINDOW_WARN_BELOW_RATIO),
    ),
  };
}

export function formatContextWindowWarningMessage(params: {
  provider: string;
  modelId: string;
  guard: ContextWindowGuardResult;
  runtimeBaseUrl?: string | null;
}): string {
  const base = `low context window: ${params.provider}/${params.modelId} ctx=${params.guard.tokens} (warn<${params.guard.warnBelowTokens}) source=${params.guard.source}`;
  if (!isLocalProviderEndpoint(params.runtimeBaseUrl)) {
    return base;
  }
  if (params.guard.source === "modelsConfig") {
    return (
      `${base}; OpenClaw is using the configured model context limit for this model, ` +
      `so raise contextWindow/contextTokens if it is set too low`
    );
  }
  return (
    `${base}; local/self-hosted runs work best at ` +
    `${params.guard.warnBelowTokens}+ tokens and may show weaker tool use or more compaction until the server/model context limit is raised`
  );
}

export function formatContextWindowBlockMessage(params: {
  guard: ContextWindowGuardResult;
  runtimeBaseUrl?: string | null;
}): string {
  const base =
    `Model context window too small (${params.guard.tokens} tokens; ` +
    `source=${params.guard.source}). Minimum is ${params.guard.hardMinTokens}.`;
  if (!isLocalProviderEndpoint(params.runtimeBaseUrl)) {
    return base;
  }
  if (params.guard.source === "modelsConfig") {
    return (
      `${base} OpenClaw is using the configured model context limit for this model. ` +
      `Raise contextWindow/contextTokens or choose a larger model.`
    );
  }
  return (
    `${base} This looks like a local model endpoint. ` +
    `Raise the server/model context limit or choose a larger model. ` +
    `OpenClaw local/self-hosted runs work best at ${params.guard.warnBelowTokens}+ tokens.`
  );
}

export function evaluateContextWindowGuard(params: {
  info: ContextWindowInfo;
}): ContextWindowGuardResult {
  const normalizedTokens = normalizePositiveInt(params.info.tokens);
  const tokens = normalizedTokens ?? 0;
  const referenceTokens = normalizePositiveInt(params.info.referenceTokens) ?? tokens;
  const resolvedThresholds = resolveContextWindowGuardThresholds(referenceTokens);
  const warnBelow = resolvedThresholds.warnBelowTokens;
  const hardMin = Math.min(
    resolvedThresholds.hardMinTokens,
    Math.max(tokens, CONTEXT_WINDOW_HARD_MIN_TOKENS),
  );
  return {
    ...params.info,
    tokens,
    hardMinTokens: hardMin,
    warnBelowTokens: warnBelow,
    shouldWarn: !normalizedTokens || tokens < warnBelow,
    shouldBlock: !normalizedTokens || tokens < hardMin,
  };
}
