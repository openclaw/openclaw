import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeStaticProviderModelIdWithPolicies } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeFastMode } from "@openclaw/normalization-core/string-coerce";
import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { resolveManifestModelIdNormalizationPolicies } from "../plugins/manifest-model-id-normalization.js";
import { resolveAgentEntry } from "./agent-scope-config.js";
import { configuredModelKey } from "./configured-provider-model.js";

const FAST_MODE_CUTOFF_MODEL_PARAM_KEYS = new Set([
  "fastAutoOnSeconds",
  "fastSeconds",
  "fast_auto_on_seconds",
  "fast_seconds",
]);

export function isAgentRuntimeModelParam(key: string, value: unknown): boolean {
  if (key === "repetitionGuard" || key === "repetitionRecovery") {
    return true;
  }
  if (key === "thinking") {
    return (
      value === false ||
      value === "disabled" ||
      value === "none" ||
      (typeof value === "string" && normalizeThinkLevel(value) !== undefined)
    );
  }
  if (key === "fastMode" || key === "fast_mode") {
    return normalizeFastMode(value) !== undefined;
  }
  return (
    FAST_MODE_CUTOFF_MODEL_PARAM_KEYS.has(key) &&
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0
  );
}

function withoutRepetitionRecovery(params: Record<string, unknown> | undefined) {
  if (!params || !Object.hasOwn(params, "repetitionRecovery")) {
    return params;
  }
  const { repetitionRecovery: _, ...rest } = params;
  return rest;
}

export function resolveModelExtraParamSources(params: {
  config?: OpenClawConfig;
  provider: string;
  modelId?: string;
  agentId?: string;
}) {
  const defaultParams = params.config?.agents?.defaults?.params;
  const configuredModels = params.config?.agents?.defaults?.models;
  const canonicalKey = params.modelId
    ? configuredModelKey(params.config, params.provider, params.modelId)
    : undefined;
  const rawKey = params.modelId ? `${params.provider.trim()}/${params.modelId.trim()}` : undefined;
  const paramsForModel = (models: typeof configuredModels) =>
    canonicalKey
      ? (models?.[canonicalKey]?.params ??
        (rawKey && rawKey !== canonicalKey ? models?.[rawKey]?.params : undefined))
      : undefined;
  const modelParams = paramsForModel(configuredModels);
  const agent =
    params.agentId && params.config ? resolveAgentEntry(params.config, params.agentId) : undefined;
  const agentModelParams = paramsForModel(agent?.models);
  const agentParams = agent?.params;
  const continueAfterRepetition =
    resolveAliasedParamValue([modelParams, agentModelParams], ["repetitionRecovery"]) ===
    "continue-once";
  return {
    defaultParams: withoutRepetitionRecovery(defaultParams),
    modelParams: withoutRepetitionRecovery(modelParams),
    agentModelParams: withoutRepetitionRecovery(agentModelParams),
    agentParams: withoutRepetitionRecovery(agentParams),
    continueAfterRepetition,
  };
}

export function hasAuthoredProviderRequestParams(
  params: Parameters<typeof resolveModelExtraParamSources>[0],
): boolean {
  const sources = resolveModelExtraParamSources(params);
  if (
    [sources.defaultParams, sources.agentParams].some((source) =>
      Object.keys(source ?? {}).some((key) => key !== "repetitionGuard"),
    )
  ) {
    return true;
  }
  return [sources.modelParams, sources.agentModelParams].some((modelParams) =>
    Object.entries(modelParams ?? {}).some(([key, value]) => !isAgentRuntimeModelParam(key, value)),
  );
}

export function sanitizeExtraParamsRecord(
  value: object | undefined,
): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => !isBlockedObjectKey(key)));
}

export function resolveAliasedParamValue(
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  keys: readonly string[],
): unknown {
  let resolved: unknown = undefined;
  for (const source of sources) {
    if (!source) {
      continue;
    }
    for (const key of keys) {
      if (!Object.hasOwn(source, key)) {
        continue;
      }
      resolved = source[key];
      break;
    }
  }
  return resolved;
}

export function resolveConfiguredCyberAccessProgram(
  params: Parameters<typeof resolveModelExtraParamSources>[0],
  fallback?: CyberAccessProgram,
): CyberAccessProgram | undefined {
  const { defaultParams, modelParams, agentModelParams, agentParams } =
    resolveModelExtraParamSources(params);
  const sources = [defaultParams, modelParams, agentModelParams, agentParams];
  if (!sources.some((source) => source && Object.hasOwn(source, "accessPrograms"))) {
    return fallback;
  }
  const programs = asOptionalRecord(resolveAliasedParamValue(sources, ["accessPrograms"]));
  if (!programs || Object.keys(programs).some((key) => key !== "cyber")) {
    return undefined;
  }
  const cyber = programs.cyber;
  return cyber === "standard" || cyber === "daybreak_blue" || cyber === "daybreak_red"
    ? cyber
    : undefined;
}

export function mergeModelParams(
  ...entries: Array<Record<string, unknown> | undefined>
): Record<string, unknown> | undefined {
  const merged = Object.assign({}, ...entries);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function resolveConfiguredModelParams(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  catalogParams?: unknown;
  modelParams?: unknown;
  providerParams?: unknown;
  configuredModelParams?: unknown;
}): Record<string, unknown> | undefined {
  const defaultModelParams = (() => {
    const configuredModels = params.cfg?.agents?.defaults?.models;
    if (!configuredModels) {
      return undefined;
    }
    const directKeys = [
      configuredModelKey(params.cfg, params.provider, params.modelId),
      `${params.provider}/${params.modelId}`,
    ];
    for (const key of directKeys) {
      const direct = asOptionalRecord(configuredModels[key]?.params);
      if (direct) {
        return direct;
      }
    }

    const normalizedProvider = normalizeProviderId(params.provider);
    const policies = resolveManifestModelIdNormalizationPolicies();
    const normalizeModelId = (id: string) =>
      normalizeStaticProviderModelIdWithPolicies(normalizedProvider, id, policies)
        .trim()
        .toLowerCase();
    const normalizedModelId = normalizeModelId(params.modelId);
    for (const [rawKey, entry] of Object.entries(configuredModels)) {
      const slashIndex = rawKey.indexOf("/");
      if (slashIndex <= 0) {
        continue;
      }
      const candidateProvider = rawKey.slice(0, slashIndex);
      const candidateModelId = rawKey.slice(slashIndex + 1);
      if (
        normalizeProviderId(candidateProvider) === normalizedProvider &&
        normalizeModelId(candidateModelId) === normalizedModelId
      ) {
        return asOptionalRecord(entry.params);
      }
    }
    return undefined;
  })();
  return mergeModelParams(
    asOptionalRecord(params.catalogParams),
    asOptionalRecord(params.modelParams),
    asOptionalRecord(params.providerParams),
    defaultModelParams,
    asOptionalRecord(params.configuredModelParams),
  );
}
