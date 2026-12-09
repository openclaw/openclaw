import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withActivatedPluginIds } from "../../plugins/activation-context.js";
import { resolveManifestActivationPluginIds } from "../../plugins/activation-planner.js";
import { normalizePluginsConfigWithResolverCore } from "../../plugins/config-normalization-shared.js";
import {
  createPluginActivationSource,
  isTestDefaultMemorySlotDisabled,
  resolveEffectivePluginActivationState,
  resolveSelectedContextEnginePluginId,
} from "../../plugins/config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "../../plugins/default-enablement.js";
import { addConfiguredSlotPluginIds } from "../../plugins/gateway-startup-plugin-config.js";
import { hashJson } from "../../plugins/installed-plugin-index-hash.js";
import { createInstalledPluginIndexScopeLookup } from "../../plugins/installed-plugin-index-scope-lookup.js";
import type { InstalledPluginIndex } from "../../plugins/installed-plugin-index.js";
import type {
  PluginMetadataSnapshot,
  PluginMetadataSnapshotPluginIdScope,
} from "../../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderConfigApiOwnerHint } from "../../plugins/provider-config-owner.js";
import {
  resolveActivatableProviderOwnerPluginIds,
  resolveBundledProviderCompatPluginIds,
  resolveOwningPluginIdsForProviderRef,
} from "../../plugins/providers.js";
import {
  isDefaultAgentRuntimeId,
  OPENCLAW_AGENT_RUNTIME_ID,
  normalizeOptionalAgentRuntimeId,
} from "../agent-runtime-id.js";
import { collectConfiguredAgentHarnessRuntimes } from "../harness-runtimes.js";
import { isCliRuntimeAliasForProvider } from "../model-runtime-aliases.js";
import { resolveProviderEndpoint } from "../provider-attribution.js";
import { resolveAgentHarnessPolicy } from "./policy.js";

export type AgentHarnessPluginSelection = {
  provider: string;
  modelId: string;
  runtime?: string;
  agentId?: string;
};

export type RuntimePluginLoadPurpose = "agent" | "model-catalog" | "isolated-completion";

function restrictiveAllowlistOmitsPlugin(config: OpenClawConfig | undefined, pluginId: string) {
  const allow = config?.plugins?.allow ?? [];
  return allow.length > 0 && !allow.includes(pluginId);
}

function resolveSelectedMemoryPluginIds(params: {
  config: OpenClawConfig | undefined;
  metadataSnapshot: PluginMetadataSnapshot;
}): string[] {
  if (isTestDefaultMemorySlotDisabled(params.config ?? {})) {
    return [];
  }
  // The generation owns aliases; activation still follows this call's config.
  const plugins = normalizePluginsConfigWithResolverCore(
    params.config?.plugins,
    params.metadataSnapshot.normalizePluginId,
  );
  const memorySlot = plugins.slots.memory;
  if (
    typeof memorySlot !== "string" ||
    restrictiveAllowlistOmitsPlugin(params.config, memorySlot)
  ) {
    return [];
  }
  const plugin = params.metadataSnapshot.index.plugins.find(
    (entry) => entry.pluginId === memorySlot,
  );
  if (!plugin?.startup.memory) {
    return [];
  }
  return resolveEffectivePluginActivationState({
    id: plugin.pluginId,
    channelIds: params.metadataSnapshot.byPluginId.get(plugin.pluginId)?.channels,
    origin: plugin.origin,
    config: plugins,
    rootConfig: params.config,
    enabledByDefault: isPluginEnabledByDefaultForPlatform(plugin),
  }).activated
    ? [plugin.pluginId]
    : [];
}

export function resolveAgentRuntimePluginSelections(
  config: OpenClawConfig | undefined,
  selections: readonly AgentHarnessPluginSelection[],
  configuredHarnessRuntimes: readonly string[] = collectConfiguredAgentHarnessRuntimes(
    config ?? {},
  ),
): AgentHarnessPluginSelection[] {
  return [
    ...configuredHarnessRuntimes.map((runtime) => ({
      runtime,
      provider: "",
      modelId: "",
    })),
    ...selections,
  ];
}

function resolveAgentRuntimeMetadataPluginIds(params: {
  config?: OpenClawConfig;
  selections: readonly AgentHarnessPluginSelection[];
  shorthandModelIds?: readonly string[];
  index: InstalledPluginIndex;
}): string[] | undefined {
  const lookup = createInstalledPluginIndexScopeLookup(params.index);
  const pluginsConfig = normalizePluginsConfigWithResolverCore(
    params.config?.plugins,
    lookup.normalizePluginId,
  );
  if (!pluginsConfig.enabled) {
    return [];
  }
  const pluginIds = new Set<string>();
  for (const plugin of params.index.plugins) {
    if (
      plugin.startup.agentHarnesses.length ||
      plugin.contributions?.contracts.agentToolResultMiddleware?.length
    ) {
      pluginIds.add(plugin.pluginId);
    }
  }
  lookup.addShorthandModelOwners(pluginIds, params.shorthandModelIds ?? []);
  const selections = resolveAgentRuntimePluginSelections(params.config, params.selections);
  const providerIds = normalizeUniqueStringEntries(
    selections.map((selection) => selection.provider),
  );
  for (const providerId of providerIds) {
    const providerPluginIds = new Set<string>();
    lookup.addDirectProviderOwners(providerPluginIds, [providerId]);
    if (providerPluginIds.size === 0) {
      lookup.addProviderContributionOwners(providerPluginIds, [providerId]);
    }
    if (providerPluginIds.size !== 1) {
      return undefined;
    }
    for (const pluginId of providerPluginIds) {
      pluginIds.add(pluginId);
    }
  }
  const runtimeIds = normalizeUniqueStringEntries(
    selections
      .map((selection) => resolveSelectedAgentHarnessRuntime(selection, params.config))
      .filter(
        (runtime) => !isDefaultAgentRuntimeId(runtime) && runtime !== OPENCLAW_AGENT_RUNTIME_ID,
      ),
  );
  if (!lookup.hasAgentHarnessOwners(runtimeIds)) {
    return undefined;
  }
  lookup.addAgentHarnessOwners(pluginIds, runtimeIds);
  addConfiguredSlotPluginIds(pluginIds, {
    index: params.index,
    activationSourceConfig: params.config ?? {},
    activationSourcePlugins: pluginsConfig,
    lookup,
  });
  if (!lookup.hasInstalledPluginIds(pluginIds)) {
    return undefined;
  }
  return [...pluginIds].toSorted((left, right) => left.localeCompare(right));
}

/** Narrows cold manifest preparation to candidates needed by one selected runtime generation. */
export function createAgentRuntimeMetadataPluginIdScope(params: {
  config?: OpenClawConfig;
  workspaceDir: string;
  selections: readonly AgentHarnessPluginSelection[];
  shorthandModelIds?: readonly string[];
}): PluginMetadataSnapshotPluginIdScope & { key: string } {
  return {
    key: hashJson({
      kind: "agent-runtime",
      config: params.config ?? null,
      workspaceDir: params.workspaceDir,
      selections: params.selections,
      shorthandModelIds: params.shorthandModelIds ?? [],
    }),
    resolve: ({ index }) =>
      resolveAgentRuntimeMetadataPluginIds({
        config: params.config,
        selections: params.selections,
        shorthandModelIds: params.shorthandModelIds,
        index,
      }),
  };
}

// Every selected model provider must join the immutable run generation before
// request-time hooks resolve; late provider loading is intentionally forbidden.
function resolveSelectedProviderOwnerPluginIds(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir: string;
  metadataSnapshot?: PluginMetadataSnapshot;
}): string[] {
  let providerOwnerPluginIds = normalizeUniqueStringEntries(
    resolveOwningPluginIdsForProviderRef(params) ?? [],
  );
  if (providerOwnerPluginIds.length === 0) {
    const apiOwnerHint = resolveProviderConfigApiOwnerHint(params);
    if (apiOwnerHint) {
      providerOwnerPluginIds = normalizeUniqueStringEntries(
        resolveOwningPluginIdsForProviderRef({ ...params, provider: apiOwnerHint }) ?? [],
      );
    }
  }
  if (providerOwnerPluginIds.length === 0) {
    const baseUrl = findNormalizedProviderValue(
      params.config?.models?.providers,
      params.provider,
    )?.baseUrl;
    if (baseUrl) {
      providerOwnerPluginIds = resolveManifestActivationPluginIds({
        ...params,
        trigger: {
          kind: "provider",
          provider: resolveProviderEndpoint(baseUrl, params.metadataSnapshot?.owners).endpointClass,
        },
        manifestRecords: params.metadataSnapshot?.plugins,
      });
    }
  }
  if (providerOwnerPluginIds.length === 0) {
    return [];
  }
  const safeProviderOwnerPluginIds = normalizeUniqueStringEntries([
    ...resolveBundledProviderCompatPluginIds({
      config: params.config,
      workspaceDir: params.workspaceDir,
      onlyPluginIds: providerOwnerPluginIds,
      manifestRegistry: params.metadataSnapshot?.manifestRegistry,
    }),
    ...resolveActivatableProviderOwnerPluginIds({
      pluginIds: providerOwnerPluginIds,
      config: params.config,
      workspaceDir: params.workspaceDir,
      ...(params.metadataSnapshot
        ? {
            registry: params.metadataSnapshot.index,
            manifestRegistry: params.metadataSnapshot.manifestRegistry,
          }
        : {}),
    }),
  ]);
  return providerOwnerPluginIds.filter((pluginId) => safeProviderOwnerPluginIds.includes(pluginId));
}

/** Resolve manifest owners required by one selected non-core harness runtime. */
export function resolveAgentHarnessOwnerPluginIds(params: {
  runtime: string;
  provider: string;
  config?: OpenClawConfig;
  workspaceDir: string;
  providerOwnerPluginIds?: readonly string[];
  metadataSnapshot?: PluginMetadataSnapshot;
}): string[] {
  const harnessPluginIds = resolveManifestActivationPluginIds({
    trigger: { kind: "agentHarness", runtime: params.runtime },
    config: params.config,
    workspaceDir: params.workspaceDir,
    requireExplicitManifestOwnerTrust: true,
    manifestRecords: params.metadataSnapshot?.plugins,
  });
  if (
    harnessPluginIds.length === 0 ||
    params.runtime !== "codex" ||
    !harnessPluginIds.includes("codex") ||
    restrictiveAllowlistOmitsPlugin(params.config, "codex")
  ) {
    return harnessPluginIds;
  }
  const providerOwnerPluginIds =
    params.providerOwnerPluginIds ?? resolveSelectedProviderOwnerPluginIds(params);
  if (providerOwnerPluginIds.length === 0) {
    return harnessPluginIds;
  }
  return normalizeUniqueStringEntries([
    ...harnessPluginIds,
    ...providerOwnerPluginIds.filter((pluginId) => pluginId !== "codex"),
  ]);
}

function withRuntimePluginIdsAllowed(
  config: OpenClawConfig | undefined,
  pluginIds: readonly string[],
  materializeAllowlist: boolean,
): OpenClawConfig | undefined {
  const existingAllowlist = config?.plugins?.allow ?? [];
  if (pluginIds.length === 0 || (!materializeAllowlist && existingAllowlist.length === 0)) {
    return config;
  }
  const allow = normalizeUniqueStringEntries([...existingAllowlist, ...pluginIds]);
  if (
    allow.length === existingAllowlist.length &&
    allow.every((pluginId, index) => pluginId === existingAllowlist[index])
  ) {
    return config;
  }
  return {
    ...config,
    plugins: {
      ...config?.plugins,
      allow,
    },
  };
}

export function resolveSelectedAgentHarnessRuntime(
  selection: AgentHarnessPluginSelection,
  config?: OpenClawConfig,
) {
  const requestedRuntime = normalizeOptionalAgentRuntimeId(selection.runtime);
  return requestedRuntime && !isDefaultAgentRuntimeId(requestedRuntime)
    ? requestedRuntime
    : resolveAgentHarnessPolicy({
        provider: selection.provider,
        modelId: selection.modelId,
        config,
        agentId: selection.agentId,
      }).runtime;
}

export function requiresAgentHarnessPluginSelection(
  selection: AgentHarnessPluginSelection,
  config?: OpenClawConfig,
): boolean {
  const runtime = resolveSelectedAgentHarnessRuntime(selection, config);
  if (isDefaultAgentRuntimeId(runtime) || runtime === OPENCLAW_AGENT_RUNTIME_ID) {
    return false;
  }
  // Codex is a native plugin harness, never a CLI backend alias. Keep this hot-path decision
  // independent of setup-registry discovery for every model candidate on every turn.
  return (
    runtime === "codex" ||
    !isCliRuntimeAliasForProvider({ runtime, provider: selection.provider, cfg: config })
  );
}

/** Resolves model provider and harness owners independently of configured shared capabilities. */
export function resolveAgentRuntimePluginSelectionOwners(params: {
  config?: OpenClawConfig;
  workspaceDir: string;
  selections: readonly AgentHarnessPluginSelection[];
  metadataSnapshot: PluginMetadataSnapshot;
}): { pluginIds: string[]; forceActivatedPluginIds: string[] } {
  const config = params.config;
  const pluginIds: string[] = [];
  const forceActivatedPluginIds: string[] = [];
  for (const selection of params.selections) {
    const runtime = resolveSelectedAgentHarnessRuntime(selection, config);
    const providerOwnerPluginIds = resolveSelectedProviderOwnerPluginIds({
      provider: selection.provider,
      config,
      workspaceDir: params.workspaceDir,
      metadataSnapshot: params.metadataSnapshot,
    });
    pluginIds.push(...providerOwnerPluginIds);
    forceActivatedPluginIds.push(...providerOwnerPluginIds);
    // Harness selection also picks a harness whose id is the provider (autoSelection), as for an
    // ACP agent's own models; load that owner when nothing else owns the provider.
    const harnessRuntime = requiresAgentHarnessPluginSelection(selection, config)
      ? runtime
      : (isDefaultAgentRuntimeId(runtime) || runtime === OPENCLAW_AGENT_RUNTIME_ID) &&
          providerOwnerPluginIds.length === 0 &&
          !findNormalizedProviderValue(config?.models?.providers, selection.provider) &&
          requiresAgentHarnessPluginSelection({ ...selection, runtime: selection.provider }, config)
        ? normalizeOptionalAgentRuntimeId(selection.provider)
        : undefined;
    if (!harnessRuntime) {
      continue;
    }
    const harnessPluginIds = resolveAgentHarnessOwnerPluginIds({
      runtime: harnessRuntime,
      provider: selection.provider,
      config,
      workspaceDir: params.workspaceDir,
      providerOwnerPluginIds,
      metadataSnapshot: params.metadataSnapshot,
    });
    pluginIds.push(...harnessPluginIds);
    const allowedHarnessPluginIds =
      harnessRuntime === "codex"
        ? restrictiveAllowlistOmitsPlugin(params.config, "codex")
          ? []
          : harnessPluginIds
        : harnessPluginIds.filter(
            (pluginId) => !restrictiveAllowlistOmitsPlugin(params.config, pluginId),
          );
    forceActivatedPluginIds.push(...allowedHarnessPluginIds);
  }
  return { pluginIds, forceActivatedPluginIds };
}

/** Folds selected harness and shared agent capabilities into one deterministic load plan. */
export function resolveAgentRuntimePluginLoadPlan(params: {
  config?: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir: string;
  basePluginIds?: readonly string[];
  selections: readonly AgentHarnessPluginSelection[];
  metadataSnapshot: PluginMetadataSnapshot;
  purpose?: RuntimePluginLoadPurpose;
}): { config?: OpenClawConfig; pluginIds?: string[] } {
  let config = params.config;
  const includeAgentOwners = params.purpose === undefined || params.purpose === "agent";
  const memoryPluginIds = includeAgentOwners
    ? resolveSelectedMemoryPluginIds({
        config: params.config,
        metadataSnapshot: params.metadataSnapshot,
      })
    : [];
  const contextEnginePluginId = includeAgentOwners
    ? resolveSelectedContextEnginePluginId(
        params.config,
        params.metadataSnapshot.registryIndex.plugins.map((plugin) => ({
          id: plugin.pluginId,
          contextEngineIds: plugin.contextEngineIds,
        })),
      )
    : undefined;
  const middlewarePluginIds: string[] = [];
  if (includeAgentOwners) {
    const activationSource = createPluginActivationSource({
      config: params.activationSourceConfig ?? config,
    });
    for (const manifest of params.metadataSnapshot.manifestRegistry.plugins) {
      if (!manifest.contracts?.agentToolResultMiddleware?.length) {
        continue;
      }
      const activation = resolveEffectivePluginActivationState({
        id: manifest.id,
        origin: manifest.origin,
        channelIds: manifest.channels,
        rootConfig: config,
        enabledByDefault: isPluginEnabledByDefaultForPlatform(manifest),
        activationSource,
      });
      if (activation.enabled && (manifest.origin === "bundled" || activation.explicitlyEnabled)) {
        middlewarePluginIds.push(manifest.id);
      }
    }
  }
  const contextEnginePluginIds = contextEnginePluginId ? [contextEnginePluginId] : [];
  const basePluginIds = (params.basePluginIds ?? []).filter(
    (pluginId) => !restrictiveAllowlistOmitsPlugin(params.config, pluginId),
  );
  const pluginIds = [
    ...basePluginIds,
    ...middlewarePluginIds,
    ...memoryPluginIds,
    ...contextEnginePluginIds,
  ];
  const forceActivatedPluginIds = [...memoryPluginIds, ...contextEnginePluginIds];
  if (params.purpose !== "model-catalog") {
    const selection = resolveAgentRuntimePluginSelectionOwners(params);
    pluginIds.push(...selection.pluginIds);
    forceActivatedPluginIds.push(...selection.forceActivatedPluginIds);
  }
  const scopedPluginIds = normalizeUniqueStringEntries(pluginIds).toSorted((left, right) =>
    left.localeCompare(right),
  );
  config = withRuntimePluginIdsAllowed(
    config,
    [...basePluginIds, ...middlewarePluginIds, ...forceActivatedPluginIds],
    params.basePluginIds !== undefined,
  );
  const activatedConfig =
    withActivatedPluginIds({ config, pluginIds: forceActivatedPluginIds.toSorted() }) ?? config;
  if (
    params.basePluginIds === undefined &&
    (params.config?.plugins?.allow?.length ?? 0) === 0 &&
    activatedConfig?.plugins
  ) {
    // A standalone full load must not turn forced owners into discovery policy.
    const plugins = { ...activatedConfig.plugins };
    if (params.config?.plugins?.allow === undefined) {
      delete plugins.allow;
    } else {
      plugins.allow = params.config.plugins.allow;
    }
    config = { ...activatedConfig, plugins };
  } else {
    config = activatedConfig;
  }
  return {
    ...(config ? { config } : {}),
    ...(includeAgentOwners && params.basePluginIds === undefined && scopedPluginIds.length === 0
      ? {}
      : { pluginIds: scopedPluginIds }),
  };
}
