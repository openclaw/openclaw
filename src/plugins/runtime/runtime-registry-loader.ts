import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { listAgentEntries } from "../../agents/agent-scope-config.js";
import { CORE_SANDBOX_BACKEND_IDS } from "../../agents/sandbox/config-contract.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withActivatedPluginIds } from "../activation-context.js";
import { markRegistryExplicitPluginScope } from "../active-runtime-registry.js";
import {
  resolveChannelPluginIds,
  resolveConfiguredChannelPluginIdsAsync,
} from "../channel-plugin-ids.js";
import { normalizePluginsConfig } from "../config-state.js";
import { resolveEffectivePluginIdsAsync } from "../effective-plugin-ids.js";
import { collectConfiguredMemoryEmbeddingProviderIds } from "../gateway-startup-plugin-ids.js";
import { createInstalledPluginIndexScopeLookup } from "../installed-plugin-index-scope-lookup.js";
import { loadAndActivateRootPluginRegistry } from "../loader.js";
import {
  resolveLocalAgentPluginIdsAsync,
  type LocalAgentPluginScopeOptions,
} from "../local-agent-plugin-ids.js";
import { withPluginLoadState } from "../plugin-load-state.js";
import { hasNonEmptyPluginIdScope } from "../plugin-scope.js";
import { clearActivePluginRegistry } from "../runtime.js";
import { buildPluginRuntimeLoadOptions } from "./load-context.js";
import { resolvePluginRuntimeLoadContext } from "./load-context.resolve.js";

export type PluginRegistryScope =
  | "configured-channels"
  | "channels"
  | "local-agent"
  | "memory"
  | "sandbox-backends"
  | "all";

function resolveMemoryPluginIds(
  context: ReturnType<typeof resolvePluginRuntimeLoadContext>,
): string[] {
  const configuredProviderIds = [
    ...collectConfiguredMemoryEmbeddingProviderIds(context.activationSourceConfig),
  ];
  const pluginIds = new Set<string>();
  if (context.metadataSnapshot) {
    createInstalledPluginIndexScopeLookup(
      context.metadataSnapshot.index,
    ).addProviderContributionOwners(pluginIds, configuredProviderIds);
  } else {
    for (const providerId of configuredProviderIds) {
      pluginIds.add(providerId);
    }
  }
  const memoryPluginId = normalizePluginsConfig(context.config.plugins).slots.memory?.trim();
  if (memoryPluginId) {
    pluginIds.add(memoryPluginId);
  }
  return [...pluginIds].toSorted();
}

function resolveSandboxBackendPluginIds(
  context: ReturnType<typeof resolvePluginRuntimeLoadContext>,
  persistedBackendIds: readonly string[] = [],
): string[] {
  if (!context.metadataSnapshot) {
    return [];
  }
  const agents = context.activationSourceConfig.agents;
  const configuredBackendIds = [
    agents?.defaults?.sandbox?.backend,
    ...listAgentEntries(context.activationSourceConfig).map((agent) => agent.sandbox?.backend),
    ...persistedBackendIds,
  ];
  const lookup = createInstalledPluginIndexScopeLookup(context.metadataSnapshot.index);
  const pluginIds = new Set<string>();
  for (const backendId of configuredBackendIds) {
    const normalizedBackendId = normalizeOptionalLowercaseString(backendId);
    if (
      !normalizedBackendId ||
      CORE_SANDBOX_BACKEND_IDS.has(normalizedBackendId) ||
      !lookup.hasInstalledPluginIds([normalizedBackendId])
    ) {
      continue;
    }
    pluginIds.add(lookup.normalizePluginId(normalizedBackendId));
  }
  return [...pluginIds].toSorted();
}

type PluginRegistryLoadOptions = {
  scope?: PluginRegistryScope;
  config?: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  persistedSandboxBackendIds?: readonly string[];
  localAgent?: LocalAgentPluginScopeOptions;
};

export async function ensurePluginRegistryLoaded(
  options?: PluginRegistryLoadOptions,
): Promise<() => Promise<void>> {
  const config = options?.config ?? (await captureRuntimeConfigAsyncReader()());
  return withPluginLoadState(config, options?.env, () =>
    loadSelectedRegistry({ ...options, config }),
  );
}

async function loadSelectedRegistry(
  options: PluginRegistryLoadOptions & { config: OpenClawConfig },
) {
  const scope = options.scope ?? "all";
  const context = resolvePluginRuntimeLoadContext(options);
  let pluginIds: string[];
  switch (scope) {
    case "configured-channels":
      pluginIds = await resolveConfiguredChannelPluginIdsAsync({
        config: context.config,
        activationSourceConfig: context.activationSourceConfig,
        workspaceDir: context.workspaceDir,
        env: context.env,
      });
      break;
    case "channels":
      pluginIds = resolveChannelPluginIds({
        config: context.config,
        workspaceDir: context.workspaceDir,
        env: context.env,
      });
      break;
    case "local-agent":
      pluginIds = await resolveLocalAgentPluginIdsAsync({
        config: context.config,
        activationSourceConfig: context.activationSourceConfig,
        workspaceDir: context.workspaceDir,
        env: context.env,
        metadataSnapshot: context.metadataSnapshot,
        manifestRegistry: context.manifestRegistry,
        localAgent: options.localAgent,
      });
      break;
    case "memory":
      pluginIds = resolveMemoryPluginIds(context);
      break;
    case "sandbox-backends":
      pluginIds = resolveSandboxBackendPluginIds(context, options.persistedSandboxBackendIds);
      break;
    default:
      pluginIds = await resolveEffectivePluginIdsAsync({
        config: context.rawConfig,
        workspaceDir: context.workspaceDir,
        env: context.env,
      });
  }
  const activateConfigured = scope === "configured-channels" && pluginIds.length > 0;
  const config = activateConfigured
    ? (withActivatedPluginIds({ config: context.config, pluginIds }) ?? context.config)
    : context.config;
  const activationSourceConfig = activateConfigured
    ? (withActivatedPluginIds({
        config: context.activationSourceConfig,
        pluginIds,
      }) ?? context.activationSourceConfig)
    : context.activationSourceConfig;
  const hasExplicitOnlyPluginIds =
    scope === "configured-channels" ||
    scope === "local-agent" ||
    scope === "memory" ||
    scope === "sandbox-backends" ||
    scope === "all" ||
    hasNonEmptyPluginIdScope(pluginIds);
  const registry = await loadAndActivateRootPluginRegistry(
    buildPluginRuntimeLoadOptions(
      { ...context, config, activationSourceConfig },
      {
        throwOnLoadError: true,
        ...(hasExplicitOnlyPluginIds ? { onlyPluginIds: pluginIds } : {}),
      },
    ),
  );
  if (hasExplicitOnlyPluginIds && registry) {
    markRegistryExplicitPluginScope(registry);
  }
  return () => clearActivePluginRegistry(registry);
}
