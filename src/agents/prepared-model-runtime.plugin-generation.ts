import { captureRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import { registryContainsRuntimePluginIds } from "../plugins/active-runtime-registry.js";
import { capturePluginLifecycleAuthority } from "../plugins/registry-lifecycle.js";
import { resolveAgentRuntimePluginSelectionOwners } from "./harness/runtime-plugin-load-plan.js";
import { ownPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import type {
  PreparedModelRuntimeCatalogMode,
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
  PreparedMediaCapabilityProviderAcquisition,
  PreparedMediaCapabilityProviderSource,
} from "./prepared-model-runtime.types.js";

export function acquirePreparedMediaCapabilityProviders(
  source: PreparedMediaCapabilityProviderSource,
  providers: PreparedMediaCapabilityProviderAcquisition["providers"],
  registry: PreparedMediaCapabilityProviderSource["registry"],
): PreparedMediaCapabilityProviderAcquisition {
  const isCurrent = capturePluginLifecycleAuthority(source.registry, undefined, {
    scopedRuntime: true,
  });
  let released = false;
  const assertOpen = () => {
    if (released || !isCurrent?.()) {
      throw new Error(
        "The media provider setup changed before generation started. Retry the request with the current provider setup.",
      );
    }
  };
  assertOpen();
  const invocations = source.resources.createInvocationScope(registry);
  const claim = source.resources.retain();
  const wrapProvider = <T>(provider: T) => invocations.wrap(provider);
  return {
    providers: {
      mediaUnderstandingProviders: providers.mediaUnderstandingProviders?.map(wrapProvider),
      imageGenerationProviders: providers.imageGenerationProviders?.map(wrapProvider),
      videoGenerationProviders: providers.videoGenerationProviders?.map(wrapProvider),
      musicGenerationProviders: providers.musicGenerationProviders?.map(wrapProvider),
    },
    assertOpen,
    release: () => {
      released = true;
      invocations.release();
      return claim.release();
    },
  };
}

const derivedGenerationBases = new WeakMap<
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimePluginGeneration
>();
const configuredGenerationBases = new WeakMap<
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimePluginGeneration
>();

export function preparedPluginGenerationSupportsSelections(
  generation: PreparedModelRuntimePluginGeneration,
  input: PreparedModelRuntimeInput,
): boolean {
  if (!input.runtimePluginSelections) {
    return true;
  }
  const registry = generation.pluginRegistry;
  const selection = resolveAgentRuntimePluginSelectionOwners({
    config: input.config,
    workspaceDir:
      generation.pluginMetadataSnapshot.workspaceDir ?? input.workspaceDir ?? process.cwd(),
    selections: input.runtimePluginSelections,
    metadataSnapshot: generation.pluginMetadataSnapshot,
  });
  return (
    registry !== undefined &&
    selection.pluginIds.every(
      (id) =>
        registry.plugins.some(
          (plugin) =>
            plugin.id === id && (plugin.status === "error" || plugin.status === "disabled"),
        ) || registryContainsRuntimePluginIds(registry, [id]),
    )
  );
}

export function preparedPluginGenerationReusesBase(
  generation: PreparedModelRuntimePluginGeneration | undefined,
  base: PreparedModelRuntimePluginGeneration,
): boolean {
  return (
    generation === base ||
    (generation !== undefined && derivedGenerationBases.get(generation) === base)
  );
}

export function markPreparedPluginGenerationConfigured(
  generation: PreparedModelRuntimePluginGeneration,
): void {
  configuredGenerationBases.set(generation, generation);
}

export function bindPreparedPluginGenerationConfiguredBase(
  generation: PreparedModelRuntimePluginGeneration,
  base: PreparedModelRuntimePluginGeneration,
): void {
  const configuredBase = configuredGenerationBases.get(base);
  if (
    configuredBase &&
    preparedPluginGenerationReusesBase(generation, base) &&
    !configuredGenerationBases.has(generation)
  ) {
    configuredGenerationBases.set(generation, configuredBase);
  }
}

export function getPreparedPluginGenerationConfiguredBase(
  generation: PreparedModelRuntimePluginGeneration,
): PreparedModelRuntimePluginGeneration | undefined {
  return configuredGenerationBases.get(generation);
}

export function createPreparedPluginGeneration(params: {
  catalogMode: PreparedModelRuntimeCatalogMode;
  configuredCatalogEntries: PreparedModelRuntimePluginGeneration["configuredCatalogEntries"];
  inboundPluginRegistry: PreparedModelRuntimePluginGeneration["inboundPluginRegistry"];
  inlineProviderModels: PreparedModelRuntimePluginGeneration["inlineProviderModels"];
  mediaCapabilityProviders: PreparedModelRuntimePluginGeneration["mediaCapabilityProviders"];
  mediaCapabilityProviderSource?: PreparedModelRuntimePluginGeneration["mediaCapabilityProviderSource"];
  messageToolCatalog: PreparedModelRuntimePluginGeneration["messageToolCatalog"];
  pluginMetadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"];
  preparedStaticProviderCatalog: PreparedModelRuntimePluginGeneration["preparedStaticProviderCatalog"];
  providerStaticModels: PreparedModelRuntimePluginGeneration["providerStaticModels"];
  preferBuiltPluginArtifacts?: boolean;
  reusablePluginGeneration?: PreparedModelRuntimePluginGeneration;
  runtimePluginRegistry: PreparedModelRuntimePluginGeneration["pluginRegistry"];
}): PreparedModelRuntimePluginGeneration {
  const reusable = params.reusablePluginGeneration;
  if (reusable) {
    if (
      params.pluginMetadataSnapshot === reusable.pluginMetadataSnapshot &&
      params.runtimePluginRegistry === reusable.pluginRegistry
    ) {
      return reusable;
    }
    const derived = Object.freeze({
      ...reusable,
      pluginMetadataSnapshot: params.pluginMetadataSnapshot,
      pluginRegistry: params.runtimePluginRegistry,
      mediaCapabilityProviders: params.mediaCapabilityProviders,
      mediaCapabilityProviderSource: params.mediaCapabilityProviderSource,
      messageToolCatalog: params.messageToolCatalog,
      preparedStaticProviderCatalog: params.preparedStaticProviderCatalog,
    });
    if (params.pluginMetadataSnapshot === reusable.pluginMetadataSnapshot) {
      derivedGenerationBases.set(derived, reusable);
    }
    ownPreparedPluginGeneration(derived);
    return derived;
  }
  const generation = Object.freeze({
    remoteCatalog: captureRemoteModelCatalogSnapshot(),
    pluginMetadataSnapshot: params.pluginMetadataSnapshot,
    inlineProviderModels: Object.freeze([...params.inlineProviderModels]),
    configuredCatalogEntries: Object.freeze([...params.configuredCatalogEntries]),
    ...(params.messageToolCatalog ? { messageToolCatalog: params.messageToolCatalog } : {}),
    ...(params.runtimePluginRegistry ? { pluginRegistry: params.runtimePluginRegistry } : {}),
    ...(params.inboundPluginRegistry
      ? { inboundPluginRegistry: params.inboundPluginRegistry }
      : {}),
    ...(params.preferBuiltPluginArtifacts ? { preferBuiltPluginArtifacts: true } : {}),
    ...(params.mediaCapabilityProviders
      ? { mediaCapabilityProviders: params.mediaCapabilityProviders }
      : {}),
    ...(params.mediaCapabilityProviderSource
      ? { mediaCapabilityProviderSource: params.mediaCapabilityProviderSource }
      : {}),
    ...(params.preparedStaticProviderCatalog
      ? { preparedStaticProviderCatalog: params.preparedStaticProviderCatalog }
      : {}),
    ...(params.catalogMode === "live"
      ? { providerStaticModels: Object.freeze([...(params.providerStaticModels ?? [])]) }
      : {}),
  });
  ownPreparedPluginGeneration(generation);
  return generation;
}
