import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "./plugin-cache.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { resolveProviderPolicySurface } from "./provider-public-artifacts.js";
import { matchesProviderPluginRef } from "./provider-registry-shared.js";
import { resolveActiveProviderThinkingProfile } from "./provider-thinking-active.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
  type ThinkingCatalogPolicyCarrier,
} from "./provider-thinking-catalog.js";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingRegistry,
} from "./provider-thinking.types.js";
import type { PluginRegistry } from "./registry-types.js";

/** Capture policy before publication; row projections cannot activate a lazy provider. */
export function prepareModelCatalogThinkingPolicies(params: {
  catalog: ModelCatalogSnapshot;
  metadataSnapshot: PluginMetadataSnapshot;
  pluginRegistry?: PluginRegistry;
}): void {
  const policies = new Map<string, PreparedThinkingPolicy | null>();
  withPluginCache(getPluginMetadataSnapshotCache(params.metadataSnapshot), () => {
    const ownedEntries = new Map<ModelCatalogEntry, ModelCatalogEntry>();
    const capture = (entry: ModelCatalogEntry): ModelCatalogEntry => {
      const existing = ownedEntries.get(entry);
      if (existing) {
        return existing;
      }
      const provider = normalizeProviderId(entry.thinkingPolicyProvider ?? entry.provider);
      let policy = policies.get(provider);
      if (policy === undefined) {
        const runtimeProvider = params.pluginRegistry?.providers.find(({ provider: candidate }) =>
          matchesProviderPluginRef(candidate, provider),
        )?.provider;
        const resolve =
          runtimeProvider?.resolveThinkingProfile ??
          resolveProviderPolicySurface(provider, {
            manifestRegistry: params.metadataSnapshot.manifestRegistry,
          })?.resolveThinkingProfile;
        policy = resolve ? { resolve } : null;
        policies.set(provider, policy);
      }
      // Configured rows can be shared across generations. Bind a private copy so
      // publishing another owner cannot replace the policy behind retained rows.
      const owned = { ...entry, [PREPARED_THINKING_POLICY]: policy };
      ownedEntries.set(entry, owned);
      return owned;
    };
    params.catalog.entries = params.catalog.entries.map(capture);
    params.catalog.routeVariants = params.catalog.routeVariants.map(capture);
    if (params.catalog.staticEntries) {
      params.catalog.staticEntries = params.catalog.staticEntries.map(capture);
    }
  });
}

export function rebindModelCatalogThinkingPolicies<
  T extends { provider: string; thinkingPolicyProvider?: string },
>(rows: T[], published: ModelCatalogSnapshot): T[] {
  const ownerKey = (entry: { provider: string; thinkingPolicyProvider?: string }) =>
    normalizeProviderId(entry.thinkingPolicyProvider ?? entry.provider);
  const policies = new Map<string, PreparedThinkingPolicy | null>();
  for (const entry of [
    ...published.entries,
    ...published.routeVariants,
    ...(published.staticEntries ?? []),
  ]) {
    const carrier: ThinkingCatalogPolicyCarrier = entry;
    const policy = carrier[PREPARED_THINKING_POLICY];
    const key = ownerKey(entry);
    if (policy !== undefined && !policies.has(key)) {
      policies.set(key, policy);
    }
  }
  return rows.map((row) => {
    const carrier: ThinkingCatalogPolicyCarrier = row;
    const captured = carrier[PREPARED_THINKING_POLICY];
    const key = ownerKey(row);
    const policy = policies.get(key);
    if (captured === undefined || !policies.has(key) || policy === captured) {
      return row;
    }
    return { ...row, [PREPARED_THINKING_POLICY]: policy };
  });
}

function resolveProviderPublicPolicySurface(providerId: string) {
  const metadataSnapshot = getCurrentPluginMetadataSnapshot({
    allowScopedSnapshot: true,
    allowWorkspaceScopedSnapshot: true,
  });
  return resolveProviderPolicySurface(providerId, {
    manifestRegistry: metadataSnapshot?.manifestRegistry,
  });
}

/** Resolves a provider thinking profile from active plugins or bundled policy surface. */
export function resolveEffectiveThinkingProfile(
  params: {
    provider: string;
    context: ProviderDefaultThinkingPolicyContext;
    catalogEntry?: ThinkingCatalogPolicyCarrier;
  },
  options?: { allowPublicArtifactFallback?: boolean; registry?: ProviderThinkingRegistry },
) {
  // The catalog's exact provider owner outranks ambient runtime registration.
  // Keep this process-local so worker transport and public catalog JSON stay data-only.
  const preparedPolicy = params.catalogEntry?.[PREPARED_THINKING_POLICY];
  // A reload may retire this callback before catalog refresh; retry against the new catalog.
  if (preparedPolicy !== undefined) {
    return preparedPolicy?.resolve(params.context);
  }
  const activeProfile = resolveActiveProviderThinkingProfile(params, options?.registry);
  if (activeProfile !== undefined) {
    return activeProfile;
  }
  // A captured owner is authoritative even when its registry has no matching hook.
  if (options?.registry || options?.allowPublicArtifactFallback === false) {
    return undefined;
  }
  return resolveProviderPublicPolicySurface(params.provider)?.resolveThinkingProfile?.(
    params.context,
  );
}
