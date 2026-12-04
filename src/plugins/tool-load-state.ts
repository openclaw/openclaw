/** Manifest-first plugin tool load planning and collision-witness selection. */
import { compileGlobPatterns, matchesAnyGlobPattern } from "../agents/glob-pattern.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import { resolveEnvironmentKey } from "../shared/environment-key.js";
import { applyTestPluginDefaults, normalizePluginsConfig } from "./config-state.js";
import { createInstalledPluginEnabledPredicate } from "./installed-plugin-index.js";
import {
  isManifestPluginAvailableForControlPlane,
  loadManifestContractSnapshot,
} from "./manifest-contract-eligibility.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { hasManifestToolAvailability } from "./manifest-tool-availability.js";
import type { PluginMetadataManifestView } from "./plugin-metadata-snapshot.types.js";
import type { PluginRegistry } from "./registry-types.js";
import { buildPluginRuntimeLoadOptions } from "./runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "./runtime/load-context.resolve.js";
import {
  createPluginToolAllowlist,
  createPluginToolConstructionCap,
  isPolicyGroupWitnessPluginId,
  type PluginToolConstructionCap,
} from "./tool-grant-allowlist.js";
import type { OpenClawPluginToolContext } from "./types.js";

export function normalizeDenylist(list?: string[]) {
  return compileGlobPatterns({
    raw: list,
    normalize: normalizeToolPolicyName,
  });
}

export function denylistBlocksName(
  name: string,
  denylist: ReturnType<typeof normalizeDenylist>,
): boolean {
  const normalized = normalizeToolPolicyName(name);
  return normalized ? matchesAnyGlobPattern(normalized, denylist) : false;
}

export function denylistBlocksPlugin(params: {
  pluginId: string;
  denylist: ReturnType<typeof normalizeDenylist>;
}): boolean {
  return (
    denylistBlocksName(params.pluginId, params.denylist) ||
    matchesAnyGlobPattern("group:plugins", params.denylist)
  );
}

export type PreparedPluginToolRuntime = {
  loadContext?: ReturnType<typeof resolvePluginRuntimeLoadContext>;
  metadataSnapshot: PluginMetadataManifestView;
  registry?: PluginRegistry;
};

export function resolvePluginToolLoadState(params: {
  context: OpenClawPluginToolContext;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  toolConstructionCap?: PluginToolConstructionCap;
  collisionWatchMatcher?: (normalizedToolName: string) => boolean;
  extraActiveToolNames?: ReadonlySet<string>;
  allowGatewaySubagentBinding?: boolean;
  hasAuthForProvider?: OpenClawPluginToolContext["hasAuthForProvider"];
  env?: NodeJS.ProcessEnv;
  preparedRuntime?: PreparedPluginToolRuntime;
}) {
  const env = params.env ?? process.env;
  const baseConfig = applyTestPluginDefaults(params.context.config ?? {}, env);
  const preparedLoadContext = params.preparedRuntime?.loadContext;
  // The prepared runtime already owns one immutable Gateway plugin generation. Per-turn config
  // and workspace projections cannot invalidate that executable graph or reopen discovery.
  const usePreparedRuntime =
    preparedLoadContext && resolveEnvironmentKey(params.env) === preparedLoadContext.environmentKey;
  const context = usePreparedRuntime
    ? preparedLoadContext
    : resolvePluginRuntimeLoadContext({
        config: baseConfig,
        env,
        workspaceDir: params.context.workspaceDir,
      });
  if (context.config.plugins?.enabled === false) {
    return undefined;
  }

  const runtimeOptions = params.allowGatewaySubagentBinding
    ? { allowGatewaySubagentBinding: true as const }
    : undefined;
  const snapshot =
    usePreparedRuntime && params.preparedRuntime
      ? params.preparedRuntime.metadataSnapshot
      : loadManifestContractSnapshot({
          config: context.config,
          workspaceDir: context.workspaceDir,
          env,
        });
  const allowlist = createPluginToolAllowlist(params.toolAllowlist);
  const rawConstructionCap = params.toolConstructionCap
    ? createPluginToolConstructionCap(params.toolConstructionCap)
    : undefined;
  const constructionCap = rawConstructionCap?.isNarrowing ? rawConstructionCap : undefined;
  if (constructionCap?.isEmpty && !params.collisionWatchMatcher) {
    const onlyPluginIds: string[] = [];
    const loadOptions = buildPluginRuntimeLoadOptions(context, {
      activate: false,
      toolDiscovery: true,
      onlyPluginIds,
      runtimeOptions,
    });
    return {
      context,
      env,
      loadOptions,
      onlyPluginIds,
      allowlist,
      constructionCap,
      neededNamesByPlugin: new Map<string, Set<string>>(),
      policyGroupWitnessPluginIds: new Set<string>(),
      activeToolNames: new Set<string>(),
      watchedNames: new Set<string>(),
      snapshot,
    };
  }
  const availabilityConfig = params.context.runtimeConfig ?? context.config;
  const denylist = normalizeDenylist(params.toolDenylist);
  const normalizedPlugins = normalizePluginsConfig(context.config.plugins);
  const isInstalledPluginEnabled = createInstalledPluginEnabledPredicate(
    snapshot.index.plugins,
    context.config,
  );
  if (!constructionCap) {
    const selected: string[] = [];
    for (const plugin of snapshot.plugins) {
      if (
        !isManifestPluginAvailableForControlPlane({
          snapshot,
          plugin,
          config: context.config,
          normalizedConfig: normalizedPlugins,
          isInstalledPluginEnabled,
        })
      ) {
        continue;
      }
      if (denylistBlocksPlugin({ pluginId: plugin.id, denylist })) {
        continue;
      }
      const allowsPlugin = allowlist.allowsPlugin(plugin.id);
      const toolNames = (plugin.contracts?.tools ?? []).filter(
        (name) =>
          (allowsPlugin ||
            (allowlist.includesDefaults && plugin.toolMetadata?.[name]?.optional !== true) ||
            allowlist.allowsTool(plugin.id, name)) &&
          !denylistBlocksName(name, denylist),
      );
      if (
        hasManifestToolAvailability({
          plugin,
          toolNames,
          config: availabilityConfig,
          env,
          hasAuthForProvider: params.hasAuthForProvider,
        })
      ) {
        selected.push(plugin.id);
      }
    }
    const onlyPluginIds = [...new Set(selected)].toSorted((a, b) => a.localeCompare(b));
    const loadOptions = buildPluginRuntimeLoadOptions(context, {
      activate: false,
      toolDiscovery: true,
      onlyPluginIds,
      runtimeOptions,
    });
    return {
      context,
      env,
      loadOptions,
      onlyPluginIds,
      allowlist,
      constructionCap,
      neededNamesByPlugin: new Map<string, Set<string>>(),
      policyGroupWitnessPluginIds: new Set<string>(),
      activeToolNames: new Set<string>(),
      watchedNames: new Set<string>(),
      snapshot,
    };
  }
  // Match resolvePluginToolsFromRegistry first-occurrence manifest precedence.
  const orderedPlugins: PluginManifestRecord[] = [];
  const seenOrderedIds = new Set<string>();
  for (const entry of context.manifestRegistry?.plugins ?? snapshot.plugins) {
    if (seenOrderedIds.has(entry.id)) {
      continue;
    }
    const plugin = snapshot.byPluginId.get(entry.id);
    if (plugin) {
      seenOrderedIds.add(entry.id);
      orderedPlugins.push(plugin);
    }
  }
  for (const plugin of snapshot.plugins) {
    if (!seenOrderedIds.has(plugin.id)) {
      seenOrderedIds.add(plugin.id);
      orderedPlugins.push(plugin);
    }
  }

  const candidates: Array<{ plugin: PluginManifestRecord; producibleToolNames: string[] }> = [];
  for (const plugin of orderedPlugins) {
    if (
      !isManifestPluginAvailableForControlPlane({
        snapshot,
        plugin,
        config: context.config,
        normalizedConfig: normalizedPlugins,
        isInstalledPluginEnabled,
      })
    ) {
      continue;
    }
    if (denylistBlocksPlugin({ pluginId: plugin.id, denylist })) {
      continue;
    }
    const allowsPlugin = allowlist.allowsPlugin(plugin.id);
    const availableToolNames = (plugin.contracts?.tools ?? []).filter(
      (name) =>
        !denylistBlocksName(name, denylist) &&
        hasManifestToolAvailability({
          plugin,
          toolNames: [name],
          config: availabilityConfig,
          env,
          hasAuthForProvider: params.hasAuthForProvider,
        }),
    );
    const uncappedSelected = availableToolNames.some(
      (name) =>
        allowsPlugin ||
        (allowlist.includesDefaults && plugin.toolMetadata?.[name]?.optional !== true) ||
        allowlist.allowsTool(plugin.id, name),
    );
    if (!uncappedSelected) {
      continue;
    }
    // Once a plugin is loaded in uncapped resolution, any non-optional or explicitly
    // allowlisted manifest contract tool can be emitted by its factory and shadow later tools.
    const producibleToolNames = availableToolNames.filter(
      (name) =>
        allowsPlugin ||
        plugin.toolMetadata?.[name]?.optional !== true ||
        allowlist.allowsTool(plugin.id, name),
    );
    if (producibleToolNames.length > 0) {
      candidates.push({ plugin, producibleToolNames });
    }
  }

  const selectedIds = new Set<string>();
  const neededNamesByPlugin = new Map<string, Set<string>>();
  const policyGroupWitnessPluginIds = new Set<string>();
  const activeToolNames = new Set<string>(params.extraActiveToolNames);
  const watchedNames = new Set<string>();
  // Fixed-point reverse closure: retain earlier plugins whose declared tools can
  // shadow a later selected plugin's tool/id (or paired-node collision target), plus
  // policy-group witnesses whose plugin id can intercept `expandPolicyWithPluginGroups`.
  let changed: boolean;
  do {
    changed = false;
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const { plugin, producibleToolNames } = candidates[i]!;
      const isPolicyGroupWitness = isPolicyGroupWitnessPluginId({
        rawPluginId: plugin.id,
        constructionCap,
        activeToolNames,
        collisionWatchMatcher: params.collisionWatchMatcher,
      });
      let matchedNormalized = neededNamesByPlugin.get(plugin.id);
      let pluginChanged = false;
      if (isPolicyGroupWitness && !policyGroupWitnessPluginIds.has(plugin.id)) {
        policyGroupWitnessPluginIds.add(plugin.id);
        pluginChanged = true;
      }
      for (const name of producibleToolNames) {
        const normalized = normalizeToolPolicyName(name);
        if (!normalized) {
          continue;
        }
        const capAllowed = constructionCap.allowsTool(plugin.id, name);
        if ((capAllowed || isPolicyGroupWitness) && !activeToolNames.has(normalized)) {
          activeToolNames.add(normalized);
          changed = true;
        }
        if (
          isPolicyGroupWitness ||
          capAllowed ||
          watchedNames.has(normalized) ||
          params.collisionWatchMatcher?.(normalized) === true
        ) {
          if (!matchedNormalized) {
            matchedNormalized = new Set<string>();
            neededNamesByPlugin.set(plugin.id, matchedNormalized);
          }
          if (!matchedNormalized.has(normalized)) {
            matchedNormalized.add(normalized);
            pluginChanged = true;
          }
        }
      }
      if (!matchedNormalized || matchedNormalized.size === 0) {
        continue;
      }
      if (!selectedIds.has(plugin.id)) {
        selectedIds.add(plugin.id);
        pluginChanged = true;
      }
      const normalizedPluginId = normalizeToolPolicyName(plugin.id);
      if (normalizedPluginId && !watchedNames.has(normalizedPluginId)) {
        watchedNames.add(normalizedPluginId);
        pluginChanged = true;
      }
      for (const normalized of matchedNormalized) {
        if (!watchedNames.has(normalized)) {
          watchedNames.add(normalized);
          pluginChanged = true;
        }
      }
      if (pluginChanged) {
        changed = true;
      }
    }
  } while (changed);
  const onlyPluginIds = [...selectedIds].toSorted((a, b) => a.localeCompare(b));
  const loadOptions = buildPluginRuntimeLoadOptions(context, {
    activate: false,
    toolDiscovery: true,
    onlyPluginIds,
    runtimeOptions,
  });
  return {
    context,
    env,
    loadOptions,
    onlyPluginIds,
    allowlist,
    constructionCap,
    neededNamesByPlugin,
    policyGroupWitnessPluginIds,
    activeToolNames,
    watchedNames,
    snapshot,
  };
}

export type PluginToolLoadState = NonNullable<ReturnType<typeof resolvePluginToolLoadState>>;
