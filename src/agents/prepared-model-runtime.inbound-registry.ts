import { hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import {
  listRuntimePluginIdsFromRegistry,
  createRuntimePluginManifestLookup,
} from "../plugins/active-runtime-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { getPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { getReusablePluginRuntimeActivation } from "../plugins/runtime/load-context.js";
import { prepareOwnedPluginLoadContext } from "./prepared-model-runtime.plugin-context.js";
import {
  getPreparedModelRuntimeConfigFingerprint,
  getPreparedModelRuntimeEnvironmentFingerprint,
} from "./prepared-model-runtime.read-batch.js";
import type { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";
import {
  loadAgentRuntimePluginRegistryHandle,
  loadAgentRuntimePluginRegistryHandleAsync,
} from "./runtime-plugins.js";

type PreparedInboundRegistryInput = Pick<
  PreparedModelRuntimeInput,
  "config" | "env" | "workspaceDir" | "allowGatewaySubagentBinding"
>;

export type PreparedInboundRegistryLoader = (
  input: PreparedInboundRegistryInput,
  metadataSnapshot: PluginMetadataSnapshot,
  getConfiguredHarnessRuntimes?: () => readonly string[],
  onPrimaryRegistry?: (registry: PluginRegistry) => void,
) => PluginRegistry;

function inboundRegistryIdentity(input: PreparedInboundRegistryInput): string {
  const env = input.env ?? process.env;
  return JSON.stringify({
    config: getPreparedModelRuntimeConfigFingerprint(input.config, () =>
      hashRuntimeConfigValue(input.config),
    ),
    env: getPreparedModelRuntimeEnvironmentFingerprint(env, () => hashRuntimeConfigValue(env)),
    workspaceDir: input.workspaceDir,
    allowGatewaySubagentBinding: input.allowGatewaySubagentBinding === true,
  });
}

export function preparedModelRuntimeWorkspaceFactsKey(input: PreparedModelRuntimeInput): string {
  const env = input.env ?? process.env;
  return JSON.stringify({
    config: getPreparedModelRuntimeConfigFingerprint(input.config, () =>
      hashRuntimeConfigValue(input.config),
    ),
    env: getPreparedModelRuntimeEnvironmentFingerprint(env, () => hashRuntimeConfigValue(env)),
    readOnly: input.readOnly === true,
    loadRuntimePlugins: input.loadRuntimePlugins === true,
    runtimePluginPurpose: input.runtimePluginPurpose,
    workspaceDir: input.workspaceDir,
    allowGatewaySubagentBinding: input.allowGatewaySubagentBinding === true,
    runtimePluginSelections: input.runtimePluginSelections?.map(({ provider, runtime }) => ({
      provider,
      runtime,
    })),
  });
}

function resolveLendingGatewayRegistry(
  input: PreparedInboundRegistryInput,
): PluginRegistry | undefined {
  if (input.allowGatewaySubagentBinding !== true || input.env !== undefined) {
    return undefined;
  }
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  return requestRegistry && getPluginRegistryGatewayOwner(requestRegistry)?.current();
}

export function loadPreparedInboundPluginRegistry(
  input: PreparedInboundRegistryInput,
  metadataSnapshot = prepareOwnedPluginLoadContext(input, input.env ?? process.env, undefined),
  getConfiguredHarnessRuntimes?: () => readonly string[],
  onPrimaryRegistry?: (registry: PluginRegistry) => void,
): PluginRegistry {
  const gatewayRegistry = resolveLendingGatewayRegistry(input);
  const reusableGatewayRegistry =
    gatewayRegistry &&
    getReusablePluginRuntimeActivation(gatewayRegistry, {
      config: input.config,
      env: process.env,
      workspaceDir: metadataSnapshot.workspaceDir,
      metadataSnapshot,
    }) &&
    listRuntimePluginIdsFromRegistry(gatewayRegistry).every(
      createRuntimePluginManifestLookup(gatewayRegistry, metadataSnapshot.manifestRegistry.plugins),
    )
      ? gatewayRegistry
      : undefined;
  const registry =
    reusableGatewayRegistry ??
    loadAgentRuntimePluginRegistryHandle(
      {
        config: input.config,
        env: input.env ?? process.env,
        ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
        ...(input.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
        metadataSnapshot,
        preferBuiltPluginArtifacts: true,
        getConfiguredHarnessRuntimes,
        borrowRegistry: gatewayRegistry,
      },
      onPrimaryRegistry,
    );
  if (reusableGatewayRegistry) {
    onPrimaryRegistry?.(reusableGatewayRegistry);
  }
  prepareOwnedPluginLoadContext(input, input.env ?? process.env, registry, metadataSnapshot, true);
  return registry;
}

export function createPreparedInboundRegistryLoader(): PreparedInboundRegistryLoader {
  const registries = new Map<
    string,
    {
      metadataSnapshot: PluginMetadataSnapshot;
      registry: PluginRegistry;
      primaryRegistry: PluginRegistry;
    }
  >();
  return (input, metadataSnapshot, getConfiguredHarnessRuntimes, onPrimaryRegistry) => {
    const key = inboundRegistryIdentity(input);
    const existing = registries.get(key);
    if (existing?.metadataSnapshot === metadataSnapshot) {
      onPrimaryRegistry?.(existing.primaryRegistry);
      return existing.registry;
    }
    let primaryRegistry: PluginRegistry | undefined;
    const registry = loadPreparedInboundPluginRegistry(
      input,
      metadataSnapshot,
      getConfiguredHarnessRuntimes,
      (source) => {
        primaryRegistry = source;
      },
    );
    primaryRegistry ??= registry;
    registries.set(key, { metadataSnapshot, registry, primaryRegistry });
    onPrimaryRegistry?.(primaryRegistry);
    return registry;
  };
}

type PreparedWorkspacePluginRegistries = {
  runtimePluginRegistry?: PluginRegistry;
  inboundPluginRegistry?: PluginRegistry;
  primaryRegistry?: PluginRegistry;
};

export function prepareWorkspacePluginRegistries(
  input: PreparedModelRuntimeInput,
  metadataSnapshot: PluginMetadataSnapshot,
  retainRegistry: (registry: PluginRegistry) => void,
  loadInboundRegistry?: PreparedInboundRegistryLoader,
  preferBuiltPluginArtifacts = false,
  reusableGeneration?: PreparedModelRuntimePluginGeneration,
  getConfiguredHarnessRuntimes?: () => readonly string[],
  basePluginIds?: readonly string[],
  loadRuntimeRegistry:
    | PreparedModelRuntimeBuildResources["load"]
    | typeof loadAgentRuntimePluginRegistryHandleAsync = loadAgentRuntimePluginRegistryHandleAsync,
): PreparedWorkspacePluginRegistries | Promise<PreparedWorkspacePluginRegistries> {
  if (input.readOnly && !input.loadRuntimePlugins && !input.runtimePluginSelections) {
    return {};
  }
  let primaryRegistry: PluginRegistry | undefined;
  const inboundPluginRegistry =
    input.readOnly || input.runtimePluginPurpose === "isolated-completion"
      ? undefined
      : (reusableGeneration?.inboundPluginRegistry ??
        loadInboundRegistry?.(input, metadataSnapshot, getConfiguredHarnessRuntimes, (source) => {
          primaryRegistry = source;
        }));
  const baseRegistry = reusableGeneration?.pluginRegistry ?? inboundPluginRegistry;
  for (const registry of new Set([inboundPluginRegistry, baseRegistry])) {
    if (registry) {
      retainRegistry(registry);
    }
  }
  primaryRegistry ??= reusableGeneration?.mediaCapabilityProviderSource?.registry ?? baseRegistry;
  let loadedPrimaryRegistry: PluginRegistry | undefined;
  const runtimePluginRegistry =
    input.runtimePluginSelections || !baseRegistry
      ? loadRuntimeRegistry(
          {
            ...(input.loadRuntimePlugins
              ? { basePluginIds: [] }
              : baseRegistry
                ? { basePluginIds: listRuntimePluginIdsFromRegistry(baseRegistry) }
                : basePluginIds !== undefined
                  ? { basePluginIds }
                  : {}),
            ...(baseRegistry ? { reusableRegistry: baseRegistry } : {}),
            purpose: input.runtimePluginPurpose,
            config: input.config,
            env: input.env ?? process.env,
            ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
            ...(input.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
            metadataSnapshot,
            ...(preferBuiltPluginArtifacts ? { preferBuiltPluginArtifacts: true } : {}),
            selections: input.runtimePluginSelections,
            getConfiguredHarnessRuntimes,
            borrowRegistry: resolveLendingGatewayRegistry(input),
          },
          (source) => {
            loadedPrimaryRegistry =
              reusableGeneration && source === reusableGeneration.pluginRegistry
                ? (reusableGeneration.mediaCapabilityProviderSource?.registry ?? source)
                : source;
          },
        )
      : baseRegistry;
  const prepared = (registry: PluginRegistry): PreparedWorkspacePluginRegistries => {
    retainRegistry(registry);
    return {
      runtimePluginRegistry: registry,
      primaryRegistry:
        registry === baseRegistry
          ? (primaryRegistry ?? registry)
          : (loadedPrimaryRegistry ?? registry),
      ...(inboundPluginRegistry ? { inboundPluginRegistry } : {}),
    };
  };
  return runtimePluginRegistry instanceof Promise
    ? runtimePluginRegistry.then(prepared)
    : prepared(runtimePluginRegistry);
}
