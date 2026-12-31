import type { PreparedMessageToolCatalog } from "../channels/plugins/message-action-discovery.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { ActiveRemoteModelCatalog } from "../model-catalog/remote-overlay.js";
import type { prepareMediaCapabilityProviders } from "../plugins/capability-provider-runtime.js";
import type { PluginGenerationMetrics } from "../plugins/plugin-generation-metrics.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PreparedProviderStaticCatalog } from "../plugins/provider-discovery.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { PluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { InlineModelEntry } from "./embedded-agent-runner/model.inline-provider.js";
import type {
  AgentHarnessPluginSelection,
  RuntimePluginLoadPurpose,
} from "./harness/runtime-plugin-load-plan.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { PublishedModelCatalogOwnerCandidate } from "./prepared-model-catalog.types.js";
import type { AuthStorage, AuthStorageData } from "./sessions/auth-storage.js";
import type { ModelRegistry } from "./sessions/model-registry.js";

export const PREPARED_MODEL_RUNTIME_LIFETIMES_KEY = Symbol.for(
  "openclaw.preparedModelRuntimeLifetimes",
);

export type PreparedConfiguredRuntimeModel = Readonly<{
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel;
}>;

export type PreparedRuntimeCapabilityModel = PreparedConfiguredRuntimeModel;

export type PreparedModelRuntimeCatalogMode = "live" | "static";

export type PreparedModelCatalogRefreshOptions = {
  refresh?: boolean;
  providerIds?: readonly string[];
  includeNative?: boolean;
  changedOnly?: boolean;
  requireNativeProviderOwnership?: boolean;
  wait?: boolean;
};

export type PreparedNativeModelSelection = {
  provider: string;
  modelId: string;
  runtime: string;
};

export type PreparedModelRuntimeResourceClaim = { release: () => Promise<void> };

export type PreparedMediaCapabilityProviderSource = Readonly<{
  registry: PluginRegistry;
  resources: Pick<PluginRegistryInspectionResources, "retain" | "createInvocationScope">;
}>;

export type PreparedMediaCapabilityProviderAcquisition = Readonly<{
  providers: ReturnType<typeof prepareMediaCapabilityProviders>;
  assertOpen: () => void;
  release: () => Promise<void>;
}>;

export type PreparedModelRuntimePluginGeneration = Readonly<{
  remoteCatalog: ActiveRemoteModelCatalog | null;
  pluginMetadataSnapshot: PluginMetadataSnapshot;
  messageToolCatalog?: PreparedMessageToolCatalog;
  mediaCapabilityProviders?: ReturnType<typeof prepareMediaCapabilityProviders>;
  mediaCapabilityProviderSource?: PreparedMediaCapabilityProviderSource;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerStaticModels?: readonly ProviderRuntimeModel[];
  inlineProviderModels: readonly InlineModelEntry[];
  configuredCatalogEntries: readonly ModelCatalogEntry[];
  pluginRegistry?: PluginRegistry;
  inboundPluginRegistry?: PluginRegistry;
  preferBuiltPluginArtifacts?: boolean;
}>;

export type PreparedModelRuntimeSnapshot = Omit<PublishedModelCatalogOwnerCandidate, "authStore"> &
  Readonly<{
    inheritedAuthDir?: string;
    repoRoot?: string | null;
    projectKey?: string | null;
    activeProjectKeys: readonly string[];
    messageToolCatalog?: PreparedMessageToolCatalog;
    mediaCapabilityProviders?: ReturnType<typeof prepareMediaCapabilityProviders>;
    acquireMediaCapabilityProviders?: () => PreparedMediaCapabilityProviderAcquisition;
    allowGatewaySubagentBinding: boolean;
    readFullModelCatalog?: () => ModelCatalogSnapshot | undefined;
    readPendingScopedNativeRefresh?: () => readonly string[] | undefined;
    capturedModelCatalog?: Readonly<{
      admitted: ModelCatalogSnapshot;
      published: ModelCatalogSnapshot;
    }>;
    refreshExpiredModelCatalog?: () => void;
    recheckNativeLogin?: (options?: { force?: boolean }) => void | Promise<void>;
    readPublishedModels?: () => ReadonlyMap<string, readonly Model[]> | undefined;
    loadFullModelCatalog?: (
      options?: PreparedModelCatalogRefreshOptions,
    ) => Promise<ModelCatalogSnapshot>;
    loadNativeModelCatalog?: (
      selection?: PreparedNativeModelSelection,
      options?: Pick<PreparedModelCatalogRefreshOptions, "wait">,
    ) => Promise<ModelCatalogSnapshot>;
    configuredRuntimeModels: readonly PreparedConfiguredRuntimeModel[];
    fallbackRateLimitModels?: ReadonlyMap<string, Model | undefined>;
    findConfiguredRuntimeModel: (
      provider: string,
      modelId: string,
    ) => ProviderRuntimeModel | undefined;
    configuredModelAliases?: readonly Readonly<{
      alias: string;
      provider: string;
      model: string;
    }>[];
    inlineProviderModels: readonly InlineModelEntry[];
    createStores: (
      publishedModels?: ReadonlyMap<string, readonly Model[]>,
      selectedModel?: { provider: string; modelId: string },
    ) => PreparedModelRuntimeStores;
    routeModelResolutionMemo?: Map<string, Promise<Model>>;
  }>;

export type PreparedReplyDispatchRuntime = Readonly<{
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  config: OpenClawConfig;
  readPolicyConfig?: () => OpenClawConfig;
  modelCatalog: ModelCatalogSnapshot;
  readFullModelCatalog?: () => ModelCatalogSnapshot | undefined;
  inboundPluginRegistry: PluginRegistry;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
}>;

export type PreparedModelRuntimeStores = {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
};

export type PreparedModelRuntimeInput = {
  agentId?: string;
  agentDir: string;
  inheritedAuthDir?: string;
  workspaceDir?: string;
  preserveWorkspaceDirOnRefresh?: boolean;
  readOnly?: boolean;
  loadRuntimePlugins?: boolean;
  runtimePluginPurpose?: RuntimePluginLoadPurpose;
  skipCredentials?: boolean;
  env?: NodeJS.ProcessEnv;
  allowGatewaySubagentBinding?: boolean;
  runtimePluginSelections?: readonly AgentHarnessPluginSelection[];
  readPolicyConfig?: () => OpenClawConfig;
  config: OpenClawConfig;
};

export type PreparedModelRuntimeLease = Readonly<{
  snapshot: PreparedModelRuntimeSnapshot;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
  run<T>(run: () => T): T;
  [Symbol.asyncDispose](): Promise<void>;
}>;

export type PreparedModelRuntimeLeaseOptions = {
  retainIdleRunOwner?: boolean;
  catalogMode?: PreparedModelRuntimeCatalogMode;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  abortSignal?: AbortSignal;
  waitForReplacementPublication?: boolean;
  deriveRuntimePluginSelections?: (context: {
    config: OpenClawConfig;
    metadataSnapshot: PluginMetadataSnapshot;
  }) => readonly AgentHarnessPluginSelection[];
} & (
  | {
      /** Admitted generation: the lease never leaves it. */
      pluginGeneration?: PreparedModelRuntimePluginGeneration;
      selectedPluginGeneration?: never;
    }
  | {
      pluginGeneration?: never;
      /** Captured before execution; a superseded selection re-admits on the current generation. */
      selectedPluginGeneration?: PreparedModelRuntimePluginGeneration;
    }
);

export type PreparedModelRuntimePublicationOptions = {
  force?: boolean;
  provenance?: PreparedModelRuntimeOwner["provenance"];
  catalogMode?: PreparedModelRuntimeCatalogMode;
  providerDiscoveryTimeoutMs?: number;
};

export type PreparedModelRuntimeRefreshOptions = {
  gatewayLifecycle?: boolean;
  startup?: boolean | "background";
  defaultWorkspaceDir?: string;
  catalogMode?: PreparedModelRuntimeCatalogMode;
  onBuildStats?: (stats: PreparedModelRuntimeBuildStats) => void;
  allowGatewaySubagentBinding?: boolean;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  isStartupCurrent?: () => boolean;
  isPublicationCurrent?: () => boolean;
  joinSupersedingPublication?: boolean;
  retryRetiredPluginGeneration?: boolean;
  agentIds?: ReadonlySet<string>;
  preservePluginGenerations?: boolean;
  retainNativeInventory?: boolean;
};

export type PreparedModelRuntimeBuildStats = Readonly<{
  agentCount: number;
  workspaceGroupCount: number;
  configuredFactsGroupCount: number;
  catalogSourceCount: number;
  credentialGroupCount: number;
  catalogGroupCount: number;
  runtimeRegistryCount: number;
  configuredRuntimeModelCount: number;
  generatedCatalogPluginCount: number;
  generatedCatalogReadCount: number;
  workspaceFactsMs: number;
  runtimePluginMs: number;
  pluginPreparation?: Readonly<PluginGenerationMetrics>;
  pluginMetadataMs: number;
  staticProviderCatalogMs: number;
  ambientCredentialsMs: number;
  agentFactsMs: number;
  configuredProjectionMs: number;
  catalogSourceMs: number;
  registryMs: number;
  sourceConcurrencyLimit: number;
  fullCatalogConcurrencyLimit: number;
}>;

export type PreparedModelCatalogProviderFacts = {
  source: string;
  credentials: string;
  expiresAt?: number;
  discoveryFailures?: number;
  provisional?: true;
  legacyAcquired?: boolean;
};

export type PreparedModelCatalogInventory = {
  catalog: ModelCatalogSnapshot;
  acquiredProviderIds?: ReadonlySet<string>;
  fullProviderDiscovery?: true;
  runtimeModels: ReadonlyMap<string, readonly Model[]>;
  key: string;
  pluginFingerprint: string;
  nativeSource: string;
  providers: ReadonlyMap<string, PreparedModelCatalogProviderFacts>;
  discoveryOrigins: NonNullable<ModelCatalogSnapshot["acceptedDiscoveryOrigins"]>;
};

export type PreparedModelCatalogAcquisitionKind = "provider" | "native";

export type PreparedModelCatalogAttempt = {
  source: {
    key: string;
    pluginFingerprint: string;
    credentials: Readonly<AuthStorageData>;
  };
  failedProviders: Record<PreparedModelCatalogAcquisitionKind, Set<string | undefined>>;
};

export type PreparedModelRuntimeOwner = {
  input: PreparedModelRuntimeInput;
  catalogOwner: PublishedModelCatalogOwnerCandidate["catalogOwner"];
  environmentFingerprint: string;
  catalogMode: PreparedModelRuntimeCatalogMode;
  provenance: "configured" | "standalone" | "explicit" | "run" | "ephemeral";
  generation: number;
  generationRetirement?: AbortController;
  authCaptureStarted?: boolean;
  needsRefresh: boolean;
  catalogStale: boolean;
  catalogInventory?: PreparedModelCatalogInventory;
  catalogAttempt?: PreparedModelCatalogAttempt;
  refreshError?: Error;
  catalogRecovery?: {
    error: Error;
    scheduledAttempted: boolean;
    retryAfter: number;
    thawEpoch?: number;
    replacementGateId?: PreparedModelRuntimeReplacementGateId;
    pending?: Promise<void>;
  };
  onPluginGenerationRetired?: () => void;
  snapshot?: PreparedModelRuntimeSnapshot;
  pluginGeneration?: PreparedModelRuntimePluginGeneration;
  pendingPluginGeneration?: PreparedModelRuntimePluginGeneration;
  pending?: Promise<PreparedModelRuntimeSnapshot>;
  buildCompletion?: Promise<void>;
  admissionCount?: number;
  leaseCount?: number;
};

export type PreparedModelRuntimeReplacement = {
  agentIds?: ReadonlySet<string>;
  degraded?: boolean;
  checkBuildExtension?: () => void;
  restoreReadyProfiles?: () => boolean;
  deferredAgentIds?: ReadonlySet<string>;
  gateId: PreparedModelRuntimeReplacementGateId;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export type PreparedModelRuntimeReplacementGateId = symbol;
