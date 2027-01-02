import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { loadPluginRegistrySnapshotWithMetadata } from "./plugin-registry.js";
import type {
  LoadPluginRegistryParams,
  PluginRegistrySnapshot,
  PluginRegistrySnapshotDiagnostic,
} from "./plugin-registry.js";
import { getPluginRegistryState } from "./runtime-state.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";

function uniqueProviderRefs(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    const normalized = normalizeProviderId(trimmed);
    if (!trimmed || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    next.push(trimmed);
  }
  return next;
}

export function listManifestSyntheticAuthProviderRefs(index: PluginRegistrySnapshot): string[] {
  return uniqueProviderRefs(index.plugins.flatMap((plugin) => plugin.syntheticAuthRefs ?? []));
}

function isDerivedFromChangedSources(diagnostics: RegistryDiagnosticCodes): boolean {
  return diagnostics.some(({ code }) => code === "persisted-registry-stale-source");
}

export function resolveManifestSyntheticAuthProviderRefState(
  params: SyntheticAuthProviderRefParams = {},
): { refs: string[]; complete: boolean } {
  const { index, registryDiagnostics = [] } = params;
  if (
    index &&
    registryDiagnostics.length > 0 &&
    !isDerivedFromChangedSources(registryDiagnostics)
  ) {
    return { refs: [], complete: false };
  }
  const result = loadPluginRegistrySnapshotWithMetadata(params);
  if (result.source === "derived" && !isDerivedFromChangedSources(result.diagnostics)) {
    return { refs: [], complete: false };
  }
  return {
    refs: listManifestSyntheticAuthProviderRefs(result.snapshot),
    complete: true,
  };
}

type RegistryDiagnosticCodes = readonly Pick<PluginRegistrySnapshotDiagnostic, "code">[];

type SyntheticAuthProviderRefParams = LoadPluginRegistryParams & {
  index?: PluginRegistrySnapshot;
  registryDiagnostics?: RegistryDiagnosticCodes;
};

export function resolveRuntimeSyntheticAuthProviderRefs(
  params: SyntheticAuthProviderRefParams = {},
): string[] {
  return resolveRuntimeSyntheticAuthProviderRefState(params).refs;
}

export function resolveRuntimeSyntheticAuthProviderRefState(
  params: SyntheticAuthProviderRefParams = {},
): { refs: string[]; complete: boolean } {
  const registry = getPluginRuntimeGenerationRegistry() ?? getPluginRegistryState()?.activeRegistry;
  if (registry) {
    return {
      refs: uniqueProviderRefs([
        ...registry.plugins.flatMap((plugin) => plugin.syntheticAuthRefs ?? []),
        ...(registry.providers ?? [])
          .filter(
            (entry) =>
              typeof entry.provider.resolveSyntheticAuth === "function" ||
              typeof entry.provider.prepareSyntheticAuth === "function",
          )
          .map((entry) => entry.provider.id),
        ...registry.cliBackends
          .filter(
            (entry) =>
              "resolveSyntheticAuth" in entry.backend &&
              typeof entry.backend.resolveSyntheticAuth === "function",
          )
          .map((entry) => entry.backend.id),
      ]),
      complete: true,
    };
  }
  return resolveManifestSyntheticAuthProviderRefState(params);
}
