import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSubagentSpawnModelFallbacksOverride } from "./agent-scope.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import {
  type ModelManifestNormalizationContext,
  type ModelRef,
  normalizeProviderId,
} from "./model-ref-shared.js";
import {
  resolveConfiguredModelFallbacks,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection-config.js";
import {
  buildModelAliasIndex,
  getModelRefStatus,
  resolveConfiguredModelRef,
  resolveAllowedModelRefFromAliasIndex,
  resolveModelRefFromString,
} from "./model-selection-shared.js";

export {
  buildModelAliasIndex,
  getModelRefStatus,
  normalizeModelSelection,
  resolveConfiguredModelRef,
  resolveHooksGmailModel,
  resolveModelRefFromString,
} from "./model-selection-shared.js";

export function resolveModelAliasFromPair(
  params: Omit<Parameters<typeof resolveModelRefFromString>[0], "raw"> & {
    provider: string;
    model: string;
  },
): ModelRef | null {
  const bareAlias = resolveModelRefFromString({
    ...params,
    raw: params.model,
    defaultProvider: params.provider,
  });
  const providerAlias = resolveModelRefFromString({
    ...params,
    raw: `${params.provider}/${params.model}`,
  });
  if (providerAlias?.alias) {
    return providerAlias.ref;
  }
  const provider = normalizeProviderId(params.provider);
  return bareAlias?.alias &&
    (normalizeProviderId(bareAlias.ref.provider) === provider ||
      provider === normalizeProviderId(params.defaultProvider))
    ? bareAlias.ref
    : null;
}

export { resolveConfiguredModelFallbacks } from "./model-selection-config.js";

export function resolveAllowedModelRefCore(
  params: Omit<Parameters<typeof getModelRefStatus>[0], "ref"> & { raw: string },
): ReturnType<typeof resolveAllowedModelRefFromAliasIndex> {
  return resolveAllowedModelRefFromAliasIndex({
    ...params,
    aliasIndex: buildModelAliasIndex(params),
    getStatus: (ref) => getModelRefStatus({ ...params, ref }),
  });
}

export function resolveImageModelSelection(
  params: { cfg: OpenClawConfig | undefined } & ModelManifestNormalizationContext,
) {
  const primary = resolveAgentModelPrimaryValue(params.cfg?.agents?.defaults?.imageModel);
  let defaultProvider = DEFAULT_PROVIDER;
  if (primary?.trim()) {
    const primaryAliasIndex = buildModelAliasIndex({
      cfg: params.cfg ?? {},
      defaultProvider: DEFAULT_PROVIDER,
      manifestPlugins: params.manifestPlugins,
    });
    const resolvedPrimary = resolveModelRefFromString({
      cfg: params.cfg,
      raw: primary,
      defaultProvider: DEFAULT_PROVIDER,
      aliasIndex: primaryAliasIndex,
      manifestPlugins: params.manifestPlugins,
    });
    defaultProvider = resolvedPrimary?.ref.provider || DEFAULT_PROVIDER;
  }
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider,
    manifestPlugins: params.manifestPlugins,
  });
  return { primary, defaultProvider, aliasIndex };
}

export function resolveFallbackModelSelection(
  params: {
    cfg: OpenClawConfig | undefined;
    agentId?: string;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
) {
  const primary = params.cfg
    ? resolveConfiguredModelRef({
        cfg: params.cfg,
        agentId: params.agentId,
        defaultProvider: DEFAULT_PROVIDER,
        allowPluginNormalization: false,
        manifestPlugins: params.manifestPlugins,
      })
    : undefined;
  const defaultProvider = primary?.provider ?? DEFAULT_PROVIDER;
  const allowPluginModelAliases =
    params.allowPluginNormalization !== false && params.cfg?.plugins?.enabled !== false;
  let aliasIndex: ReturnType<typeof buildModelAliasIndex> | undefined;
  const getAliasIndex = () =>
    (aliasIndex ??= buildModelAliasIndex({
      cfg: params.cfg ?? {},
      agentId: params.agentId,
      defaultProvider,
      allowPluginNormalization: allowPluginModelAliases,
      manifestPlugins: params.manifestPlugins,
    }));
  return { primary, defaultProvider, allowPluginModelAliases, getAliasIndex };
}

export function resolvePreparedModelFallbackInputs(cfg: OpenClawConfig, agentId?: string) {
  const subagent = cfg.agents?.defaults?.subagents?.model;
  const primary = agentId
    ? resolveSubagentConfiguredModelSelection({ cfg, agentId, includeAgentPrimary: false })
    : resolveAgentModelPrimaryValue(subagent);
  const fallbacks = agentId
    ? resolveSubagentSpawnModelFallbacksOverride(cfg, agentId)
    : resolveAgentModelFallbackValues(subagent);
  return {
    manifestPlugins: [],
    fallbacksOverride: [
      ...resolveConfiguredModelFallbacks({ cfg, agentId }),
      ...(primary ? [primary] : []),
      ...(fallbacks ?? []),
    ],
  };
}
