/** Lightweight direct loader for bundled provider policy public artifacts. */
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { resolveRuntimeFacadeOwner } from "../plugin-sdk/facade-resolution-shared.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";
import { getPluginCache } from "./plugin-cache.js";
import { getPluginInstance, getPluginValueInstance } from "./plugin-instance-scope.js";
import type {
  BundledProviderPolicySurface,
  ProviderPolicySurface,
} from "./provider-policy-surface.types.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "./public-surface-loader.js";
import { getPluginRegistryState, getPluginRegistryVersion } from "./runtime-state.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";

export type {
  BundledProviderPolicySurface,
  InspectEmbeddingProviderSetup,
  ProviderPolicySurface,
  RealtimeVoicePublicClientHints,
  RealtimeVoicePublicProjection,
} from "./provider-policy-surface.types.js";

export const PROVIDER_POLICY_ARTIFACT = "provider-policy-api.js";

const PROVIDER_POLICY_HOOK_KEYS = [
  "resolveModelProfileClasses",
  "prepareModelProfileExtraParams",
  "resolveModelAuthPolicy",
  "resolveFastModeSupport",
  "resolveServiceTiers",
  "normalizeConfig",
  "applyConfigDefaults",
  "resolveProactiveCadenceMs",
  "resolveConfigApiKey",
  "resolveThinkingProfile",
  "resolveToolSearchMode",
  "resolveNativeWebSearch",
  "resolveModelRoutes",
  "normalizeModelCatalogId",
  "isResponseModelEquivalent",
  "inspectEmbeddingProviderSetup",
] as const satisfies readonly (keyof ProviderPolicySurface)[];

export function extractProviderPolicySurface(
  mod: Record<string, unknown>,
): ProviderPolicySurface | null {
  const surface: ProviderPolicySurface = {};
  if (isStringArray(mod.deprecatedProfileIds)) {
    surface.deprecatedProfileIds = mod.deprecatedProfileIds;
  }
  for (const key of PROVIDER_POLICY_HOOK_KEYS) {
    const hook = mod[key];
    if (typeof hook === "function") {
      Object.assign(surface, { [key]: hook });
    }
  }
  return Object.keys(surface).length > 0 ? surface : null;
}

function extractBundledProviderPolicySurface(
  mod: Record<string, unknown>,
): BundledProviderPolicySurface | null {
  const surface: BundledProviderPolicySurface = extractProviderPolicySurface(mod) ?? {};
  if (typeof mod.projectRealtimeVoicePublicProjection === "function") {
    Object.assign(surface, {
      projectRealtimeVoicePublicProjection: mod.projectRealtimeVoicePublicProjection,
    });
  }
  return Object.keys(surface).length > 0 ? surface : null;
}

/** Loads policy hooks directly by canonical bundled plugin id. */
export function resolveDirectBundledProviderPolicySurface(
  pluginId: string,
): BundledProviderPolicySurface | null {
  // Provider refs are not necessarily plugin directories. Let manifest-owned
  // policy resolution handle namespaced refs without weakening artifact path checks.
  if (
    pluginId === "." ||
    pluginId === ".." ||
    pluginId.includes("/") ||
    pluginId.includes("\\") ||
    pluginId.includes(":")
  ) {
    return null;
  }
  const registry = getPluginRegistryForContext();
  const version = getPluginRegistryVersion(registry);
  // Private registries become immutable when their loader publishes its identity.
  const cacheable =
    !getPluginRegistryState()?.registrationContext &&
    (!registry ||
      version !== undefined ||
      getPluginRuntimeLoadContextState(registry)?.loaderCacheIdentity !== undefined);
  const metadata = getPluginCache().metadata;
  resolveBundledPluginsDir();
  const selection = metadata.bundledPluginsDir;
  const owner = registry ?? metadata;
  const record = registry && resolveRuntimeFacadeOwner(registry.plugins, pluginId);
  const current = record ? getPluginInstance(record) : undefined;
  // A retained registry view can outlive one managed instance, including a policy miss.
  const sourceOwner = current ?? record ?? owner;
  let surfaces = metadata.bundledProviderPolicySurfaces.get(owner);
  const cached = cacheable ? surfaces?.get(pluginId) : undefined;
  if (cached && cached.version === version && cached.selection === selection) {
    const surface = cached.byOwner.get(sourceOwner);
    if (surface !== undefined) {
      return cached.managed && current ? current.run(() => surface) : surface;
    }
  }
  const mod = loadBundledPluginPublicArtifactModuleFromCandidatesSync<Record<string, unknown>>({
    dirName: pluginId,
    artifactCandidates: [PROVIDER_POLICY_ARTIFACT],
  });
  const surface = mod ? extractBundledProviderPolicySurface(mod) : null;
  const instance = mod ? getPluginValueInstance(mod) : undefined;
  if (cacheable && (!instance || instance === current)) {
    if (!surfaces) {
      surfaces = new Map();
      metadata.bundledProviderPolicySurfaces.set(owner, surfaces);
    }
    surfaces.set(pluginId, {
      version,
      selection,
      byOwner: new WeakMap([[sourceOwner, surface]]),
      managed: instance !== undefined,
    });
  }
  return surface;
}
