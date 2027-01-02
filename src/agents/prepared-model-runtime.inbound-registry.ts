import { hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import {
  listRuntimePluginIdsFromRegistry,
  createRuntimePluginManifestLookup,
} from "../plugins/active-runtime-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import {
  getPluginRegistryGatewayOwner,
  isPluginRegistryRecordSetAdmitting,
} from "../plugins/registry-lifecycle.js";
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
import { retainRuntimePluginWork } from "./runtime-plugin-work.js";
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
  onRegistryReady?: (registry: PluginRegistry) => void,
) => Promise<PluginRegistry>;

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

function resolveInboundRegistryLoad(
  input: PreparedInboundRegistryInput,
  metadataSnapshot: PluginMetadataSnapshot,
  getConfiguredHarnessRuntimes?: () => readonly string[],
) {
  const env = input.env ?? process.env;
  const gatewayRegistry = resolveLendingGatewayRegistry(input);
  const reusableGatewayRegistry =
    gatewayRegistry &&
    isPluginRegistryRecordSetAdmitting(gatewayRegistry) &&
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
  return {
    reusableGatewayRegistry,
    params: {
      config: input.config,
      env,
      ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
      ...(input.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
      metadataSnapshot,
      preferBuiltPluginArtifacts: true,
      getConfiguredHarnessRuntimes,
      borrowRegistry: gatewayRegistry,
    },
  };
}

export function loadPreparedInboundPluginRegistry(
  input: PreparedInboundRegistryInput,
  metadataSnapshot = prepareOwnedPluginLoadContext(input, input.env ?? process.env, undefined),
  getConfiguredHarnessRuntimes?: () => readonly string[],
  onPrimaryRegistry?: (registry: PluginRegistry) => void,
): PluginRegistry {
  const { reusableGatewayRegistry, params } = resolveInboundRegistryLoad(
    input,
    metadataSnapshot,
    getConfiguredHarnessRuntimes,
  );
  const registry =
    reusableGatewayRegistry ?? loadAgentRuntimePluginRegistryHandle(params, onPrimaryRegistry);
  if (reusableGatewayRegistry) {
    onPrimaryRegistry?.(reusableGatewayRegistry);
  }
  prepareOwnedPluginLoadContext(input, params.env, registry, metadataSnapshot, true);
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
  return async (
    input,
    metadataSnapshot,
    getConfiguredHarnessRuntimes,
    onPrimaryRegistry,
    onRegistryReady,
  ) => {
    const key = inboundRegistryIdentity(input);
    const existing = registries.get(key);
    if (existing?.metadataSnapshot === metadataSnapshot) {
      onPrimaryRegistry?.(existing.primaryRegistry);
      onRegistryReady?.(existing.registry);
      return existing.registry;
    }
    const { reusableGatewayRegistry, params } = resolveInboundRegistryLoad(
      input,
      metadataSnapshot,
      getConfiguredHarnessRuntimes,
    );
    const releaseLender =
      params.borrowRegistry && !reusableGatewayRegistry
        ? retainRuntimePluginWork([params.borrowRegistry], "registry-construction")
        : undefined;
    try {
      let sourceRegistry: PluginRegistry | undefined;
      const registry =
        reusableGatewayRegistry ??
        (await loadAgentRuntimePluginRegistryHandleAsync(
          params,
          (source) => {
            sourceRegistry = source;
          },
          onRegistryReady,
        ));
      prepareOwnedPluginLoadContext(input, params.env, registry, metadataSnapshot, true);
      onRegistryReady?.(registry);
      const primaryRegistry = sourceRegistry ?? registry;
      registries.set(key, { metadataSnapshot, registry, primaryRegistry });
      onPrimaryRegistry?.(primaryRegistry);
      return registry;
    } finally {
      releaseLender?.();
    }
  };
}

type PreparedWorkspacePluginRegistries = {
  runtimePluginRegistry?: PluginRegistry;
  inboundPluginRegistry?: PluginRegistry;
  primaryRegistry?: PluginRegistry;
};

export async function prepareWorkspacePluginRegistries(
  input: PreparedModelRuntimeInput,
  metadataSnapshot: PluginMetadataSnapshot,
  retainRegistry: (registry: PluginRegistry) => void,
  loadInboundRegistry?: PreparedInboundRegistryLoader,
  preferBuiltPluginArtifacts = false,
  reusableGeneration?: PreparedModelRuntimePluginGeneration,
  getConfiguredHarnessRuntimes?: () => readonly string[],
  basePluginIds?: readonly string[],
  loadRuntimeRegistry: PreparedModelRuntimeBuildResources["load"] = (params, onPrimary) =>
    loadAgentRuntimePluginRegistryHandleAsync(params, onPrimary, retainRegistry),
  signal?: AbortSignal,
): Promise<PreparedWorkspacePluginRegistries> {
  if (input.readOnly && !input.loadRuntimePlugins && !input.runtimePluginSelections) {
    return {};
  }
  let primaryRegistry: PluginRegistry | undefined;
  const inboundPluginRegistry =
    input.readOnly || input.runtimePluginPurpose === "isolated-completion"
      ? undefined
      : (reusableGeneration?.inboundPluginRegistry ??
        (await loadInboundRegistry?.(
          input,
          metadataSnapshot,
          getConfiguredHarnessRuntimes,
          (source) => {
            primaryRegistry = source;
          },
          retainRegistry,
        )));
  const baseRegistry = reusableGeneration?.pluginRegistry ?? inboundPluginRegistry;
  for (const registry of new Set([inboundPluginRegistry, baseRegistry])) {
    if (registry) {
      retainRegistry(registry);
    }
  }
  signal?.throwIfAborted();
  primaryRegistry ??= reusableGeneration?.mediaCapabilityProviderSource?.registry ?? baseRegistry;
  let loadedPrimaryRegistry: PluginRegistry | undefined;
  const registry =
    input.runtimePluginSelections || !baseRegistry
      ? await loadRuntimeRegistry(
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
  retainRegistry(registry);
  return {
    runtimePluginRegistry: registry,
    primaryRegistry:
      registry === baseRegistry
        ? (primaryRegistry ?? registry)
        : (loadedPrimaryRegistry ?? registry),
    ...(inboundPluginRegistry ? { inboundPluginRegistry } : {}),
  };
}
