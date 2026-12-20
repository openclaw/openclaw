import type { BundledStaticCatalogState } from "../agents/embedded-agent-runner/model.static-catalog.types.js";
import type { BundledChannelCatalogEntry } from "../channels/bundled-channel-catalog.types.js";
import type { ManifestChannelPlugin } from "../channels/plugins/manifest-channel-plugin.types.js";
import type { PluginAutoEnableConfigCache } from "../config/plugin-auto-enable.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { EnabledBundleMcpConfigResult } from "./bundle-mcp.types.js";
import type { PluginCandidate, PluginDiscoveryResult } from "./discovery.types.js";
import type {
  InstalledPluginIndex,
  InstalledPluginIndexFacts,
} from "./installed-plugin-index-types.js";
import type { ManifestModelSuppressionResolver } from "./manifest-model-suppression.types.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.types.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import type { BundledProviderPolicySurface } from "./provider-policy-surface.types.js";

export type PluginMcpAuthDeclarations = {
  byPluginId: ReadonlyMap<string, readonly { serverName: string; url: string }[]>;
  bundled: EnabledBundleMcpConfigResult;
};

export type ProviderPolicyOwnerIndex = {
  bundled: Map<string, PluginManifestRecord>;
  trusted: Map<string, PluginManifestRecord[]>;
};

type CurrentPluginMetadataCacheState = {
  snapshot: PluginMetadataSnapshot | undefined;
  owner: "gateway" | "operation";
  configFingerprint: string | undefined;
  agentWorkspaceFingerprint: string | undefined;
  envFingerprint: string | undefined;
  defaultDiscoveryCompatible: boolean;
  compatibleConfigFingerprints: readonly string[] | undefined;
  configIdentities: WeakSet<OpenClawConfig>;
};

export type PluginCacheMetadata = {
  metadata: {
    autoEnable: PluginAutoEnableConfigCache;
    bundledPluginsDir?: {
      moduleUrl: string;
      disabled: boolean;
      resolvedOverride: string | undefined;
      trustOverride: boolean;
      argv1: string | undefined;
      execPath: string;
      cwd: string | undefined;
      value: string | undefined;
    };
    bundledProviderPolicySurfaces: WeakMap<
      object,
      Map<
        string,
        {
          version: number | undefined;
          selection: PluginCacheMetadata["metadata"]["bundledPluginsDir"];
          byOwner: WeakMap<object, BundledProviderPolicySurface | null>;
          managed: boolean;
        }
      >
    >;
    current: CurrentPluginMetadataCacheState;
    snapshots: Map<string, PluginMetadataSnapshot>;
    derivedIndexes: WeakMap<
      OpenClawConfig,
      Map<string, { index: InstalledPluginIndex; manifestRegistry: PluginManifestRegistry }>
    >;
    preparedManifests: WeakMap<PluginManifestRegistry, Map<string, PluginManifestRegistry>>;
    snapshotManifestFacts: WeakMap<
      PluginManifestRegistry,
      Map<
        string,
        Pick<
          PluginMetadataSnapshot,
          | "manifestRegistry"
          | "plugins"
          | "diagnostics"
          | "byPluginId"
          | "owners"
          | "declaredProviderOwners"
        >
      >
    >;
    discovery: Map<string, PluginDiscoveryResult>;
    sharedDiscovery: Map<
      string,
      {
        candidates: ReadonlyArray<{ candidate: PluginCandidate; usesWorkspace: boolean }>;
        diagnostics: PluginDiscoveryResult["diagnostics"];
        resourceDeclarations?: PluginDiscoveryResult["resourceDeclarations"];
      }
    >;
    discoveryMountPoints?: ReadonlySet<string>;
    projections: WeakMap<PluginMetadataSnapshot, Map<string, PluginMetadataSnapshot>>;
    projectionSources: WeakMap<PluginMetadataSnapshot, PluginMetadataSnapshot>;
    completions: WeakMap<PluginMetadataSnapshot, PluginMetadataSnapshot>;
    indexFacts: WeakMap<InstalledPluginIndex, InstalledPluginIndexFacts>;
    providerPolicyOwners: WeakMap<object, ProviderPolicyOwnerIndex>;
    channelAdapters: WeakMap<PluginManifestRecord, Map<string, ManifestChannelPlugin | undefined>>;
    bundledChannelCatalogs: Map<string, BundledChannelCatalogEntry[]>;
    staticCatalogStates: WeakMap<object, WeakMap<OpenClawConfig, BundledStaticCatalogState>>;
    modelSuppressionResolvers: WeakMap<
      PluginMetadataSnapshot,
      {
        unconfigured?: ManifestModelSuppressionResolver;
        byConfig: WeakMap<OpenClawConfig, ManifestModelSuppressionResolver>;
      }
    >;
    mcpAuthDeclarations: WeakMap<
      PluginMetadataSnapshot,
      WeakMap<OpenClawConfig, { configKey: string; declarations: PluginMcpAuthDeclarations }>
    >;
  };
};
