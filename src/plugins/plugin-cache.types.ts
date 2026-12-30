import type { PluginHostCleanupResult } from "./host-hook-cleanup.types.js";
import type {
  InspectionNativeEsmPolicy,
  PluginCacheArtifacts,
  PluginRootArtifactCache,
} from "./plugin-cache-artifacts.js";
import type {
  PluginDirectoryCacheEntry,
  PluginEntryCheck,
  PluginFileCacheEntry,
  PluginPathCacheEntry,
} from "./plugin-cache-files.types.js";
import type { PluginCacheManagement } from "./plugin-cache-management.js";
import type { PluginCacheMetadata } from "./plugin-cache-metadata.js";
import type { PluginCacheSdk } from "./plugin-cache-sdk.js";
import type { PluginInstanceResource, PluginModuleLoaderOwner } from "./plugin-instance.types.js";
import type { AdmissionState } from "./plugin-native-admission-state.types.js";

export type PluginRootCacheRecord = PluginRootArtifactCache & {
  rootDir: string;
  files: Map<string, PluginFileCacheEntry>;
  checkedEntries: Map<string, PluginEntryCheck>;
  paths: Map<string, PluginPathCacheEntry>;
  directory?: PluginDirectoryCacheEntry;
};

export interface PluginCache
  extends PluginCacheMetadata, PluginCacheManagement<PluginCache>, PluginCacheArtifacts {
  kind: "process" | "operation";
  // Fixed for this cache's lifetime: startup's artifact-preserving database
  // reads still need ordinary discovery repair, unlike retained-resource scans.
  readonly discoveryPermissionPolicy: "repair" | "preserve";
  roots: Map<string, PluginRootCacheRecord>;
  rootAliases: Map<string, string>;
  sdk: PluginCacheSdk;
  retireRegistryLoads?: () => Promise<PluginHostCleanupResult>;
  setupModules: Map<string, PluginModuleLoaderOwner>;
  instances: Set<PluginInstanceResource>;
  sourceAdmissions?: {
    held: Set<AdmissionState>;
    views: Map<string, AdmissionState>;
    invalidate(): void;
    dispose(): Promise<void>;
  };
  inspectionNativeEsmPolicy?: InspectionNativeEsmPolicy & { viewKeys: ReadonlySet<string> };
  retirement?: Promise<PluginHostCleanupResult>;
  [Symbol.asyncDispose](): Promise<void>;
}

export type PluginCacheScope = { cache: PluginCache; parent?: PluginCacheScope };
