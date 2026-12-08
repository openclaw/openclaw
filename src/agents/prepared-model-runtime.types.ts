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

/**
 * A concrete runtime contract attached to the logical provider/model ref that
 * selects it. Prepared catalog rows retain this fact after runtime-only rows
 * are intentionally omitted from the configured view.
 */
export type PreparedRuntimeCapabilityModel = PreparedConfiguredRuntimeModel;

export type PreparedModelRuntimeCatalogMode = "live" | "static";

export type PreparedModelCatalogRefreshOptions = {
  refresh?: boolean;
  providerIds?: readonly string[];
  /** Provider-backed attempts need provider evidence, not native harness inventory. */
  includeNative?: boolean;
  /** Lifecycle publication renews changed providers; native harnesses wait for demand. */
  changedOnly?: boolean;
  /** Replacement may resume declared native scopes, never probe unknown harnesses. */
  requireNativeProviderOwnership?: boolean;
  /** Await acquisition instead of returning published rows after the foreground deadline. */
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
  /** Captured static rows; cleared when catalog discovery expands the provider registry. */
  providerStaticModels?: readonly ProviderRuntimeModel[];
  inlineProviderModels: readonly InlineModelEntry[];
  configuredCatalogEntries: readonly ModelCatalogEntry[];
  pluginRegistry?: PluginRegistry;
  inboundPluginRegistry?: PluginRegistry;
  /** Immutable artifact choice for every registry reuse in this generation. */
  preferBuiltPluginArtifacts?: boolean;
}>;

export type PendingModelListing = (
  provider: string,
) =>
  | Promise<Pick<PreparedModelCatalogInventory, "catalog" | "runtimeModels"> | undefined>
  | undefined;

export type PreparedModelRuntimeSnapshot = Omit<PublishedModelCatalogOwnerCandidate, "authStore"> &
  Readonly<{
    inheritedAuthDir?: string;
    /** Run-prepared repository root; null means discovery completed without a match. */
    repoRoot?: string | null;
    /** Stable identity derived from repoRoot; null means the run is outside a repository. */
    projectKey?: string | null;
    /** Session active project set, ordered most-recent first; empty before run binding. */
    activeProjectKeys: readonly string[];
    messageToolCatalog?: PreparedMessageToolCatalog;
    mediaCapabilityProviders?: ReturnType<typeof prepareMediaCapabilityProviders>;
    /** Borrows an inspected source; raw prepared hosts retain their existing external ownership. */
    acquireMediaCapabilityProviders?: () => PreparedMediaCapabilityProviderAcquisition;
    allowGatewaySubagentBinding: boolean;
    /** Reads accepted inventory without scheduling discovery or expiry renewal. */
    readFullModelCatalog?: () => ModelCatalogSnapshot | undefined;
    readPendingModelListing?: () => PendingModelListing | undefined;
    /** Explicit provider-scoped native discovery still running on this catalog owner. */
    readPendingScopedNativeRefresh?: () => readonly string[] | undefined;
    /** Admission facts travel with run projections; never reread live inventory for a started turn. */
    capturedModelCatalog?: Readonly<{
      admitted: ModelCatalogSnapshot;
      pendingListing?: PendingModelListing;
      published: ModelCatalogSnapshot;
    }>;
    /** Inventory demand may renew expired providers without waiting or replacing saved rows. */
    refreshExpiredModelCatalog?: () => void;
    /** Rechecks native CLI login availability without refreshing provider inventory. */
    recheckNativeLogin?: (options?: { force?: boolean }) => void | Promise<void>;
    /** Reads validated executable rows from this owner's accepted provider publication. */
    readPublishedModels?: () => ReadonlyMap<string, readonly Model[]> | undefined;
    /** Builds this generation's full control-plane catalog without replacing turn facts. */
    loadFullModelCatalog?: (
      options?: PreparedModelCatalogRefreshOptions,
    ) => Promise<ModelCatalogSnapshot>;
    /** Acquires native inventory on demand, or just the runtime selected for execution. */
    loadNativeModelCatalog?: (
      selection?: PreparedNativeModelSelection,
    ) => Promise<ModelCatalogSnapshot>;
    /** Full static models for configured refs, resolved once at the lifecycle boundary. */
    configuredRuntimeModels: readonly PreparedConfiguredRuntimeModel[];
    /** Configured fallback health routes, normalized once in the owning plugin generation. */
    fallbackRateLimitModels?: ReadonlyMap<string, Model | undefined>;
    /** Exact logical IDs precede static equivalence within this policy generation. */
    findConfiguredRuntimeModel: (
      provider: string,
      modelId: string,
    ) => ProviderRuntimeModel | undefined;
    /** Supported aliases for this immutable turn generation, separate from catalog metadata. */
    configuredModelAliases?: readonly Readonly<{
      alias: string;
      provider: string;
      model: string;
    }>[];
    /** Inline provider projection prepared once for all resolutions owned by this snapshot. */
    inlineProviderModels: readonly InlineModelEntry[];
    createStores: (
      publishedModels?: ReadonlyMap<string, readonly Model[]>,
      selectedModel?: { provider: string; modelId: string },
    ) => PreparedModelRuntimeStores;
    /** Bounded metadata shared by runs; replacing the model/auth generation drops the memo. */
    routeModelResolutionMemo?: Map<string, Promise<Model>>;
  }>;

/** Closed Gateway turn facts published atomically for one configured agent. */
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
  /** Load the exact runtime plugin generation for an isolated executable probe. */
  loadRuntimePlugins?: boolean;
  /** Prompt-only inference selects providers/harnesses without agent capabilities. */
  runtimePluginPurpose?: RuntimePluginLoadPurpose;
  skipCredentials?: boolean;
  env?: NodeJS.ProcessEnv;
  allowGatewaySubagentBinding?: boolean;
  runtimePluginSelections?: readonly AgentHarnessPluginSelection[];
  /** Admission binding independent of the shared model/discovery cache identity. */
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
  pluginGeneration?: PreparedModelRuntimePluginGeneration;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  abortSignal?: AbortSignal;
  /**
   * A plugin-runtime refresh continuation already ran tools on
   * the previous generation, so it waits for every pending reload to settle
   * instead of failing after the usual three publication gates.
   */
  waitForReplacementPublication?: boolean;
  /** Pure planning against admitted facts; requested selections remain explicit and additive. */
  deriveRuntimePluginSelections?: (context: {
    config: OpenClawConfig;
    metadataSnapshot: PluginMetadataSnapshot;
  }) => readonly AgentHarnessPluginSelection[];
};

export type PreparedModelRuntimePublicationOptions = {
  force?: boolean;
  provenance?: PreparedModelRuntimeOwner["provenance"];
  catalogMode?: PreparedModelRuntimeCatalogMode;
  /** Discovery deadline for this publication only; omitted publications retain the short default. */
  providerDiscoveryTimeoutMs?: number;
};

export type PreparedModelRuntimeRefreshOptions = {
  gatewayLifecycle?: boolean;
  /** Startup may serve settled agents while the remaining publication continues. */
  startup?: boolean;
  defaultWorkspaceDir?: string;
  catalogMode?: PreparedModelRuntimeCatalogMode;
  onBuildStats?: (stats: PreparedModelRuntimeBuildStats) => void;
  allowGatewaySubagentBinding?: boolean;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  isPublicationCurrent?: () => boolean;
  /** Lifecycle callers may join a newer refresh after their own publication is superseded. */
  joinSupersedingPublication?: boolean;
  /** Restricts replacement to configured owners whose normalized agent id is present. */
  agentIds?: ReadonlySet<string>;
  /** Auth-only config publications rebuild credentials without replacing plugin capabilities. */
  preservePluginGenerations?: boolean;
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
  /** Consecutive failed discoveries; their backed-off retry deadline is `expiresAt`. */
  discoveryFailures?: number;
  /** Rows carried from another plugin generation; visible until this generation reacquires them. */
  provisional?: true;
  legacyAcquired?: boolean;
};

export type PreparedModelCatalogInventory = {
  catalog: ModelCatalogSnapshot;
  /** Acquired scopes stay live-owned even when replacement auth discards their rows. */
  acquiredProviderIds?: ReadonlySet<string>;
  /** An unscoped provider acquisition completed; retained across provider-local refreshes. */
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
  /** Undefined records a failure before an individual provider scope starts. */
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
  /** First-build auth events need replay only once this owner has begun reading credentials. */
  authCaptureStarted?: boolean;
  needsRefresh: boolean;
  catalogStale: boolean;
  /** Completed discovery facts; runtime capability projection belongs to each generation. */
  catalogInventory?: PreparedModelCatalogInventory;
  /** Source-bound attempt status, including failure before any inventory was published. */
  catalogAttempt?: PreparedModelCatalogAttempt;
  refreshError?: Error;
  /** Demand may recheck a failed publication; scheduled demand gets one attempt. */
  catalogRecovery?: {
    error: Error;
    scheduledAttempted: boolean;
    retryAfter: number;
    replacementGateId?: PreparedModelRuntimeReplacementGateId;
    pending?: Promise<void>;
  };
  /** The configured publication owner recovers when an idle Gateway lender retires. */
  onPluginGenerationRetired?: () => void;
  snapshot?: PreparedModelRuntimeSnapshot;
  pluginGeneration?: PreparedModelRuntimePluginGeneration;
  /** Explicit generation admitted for the current publication, when known. */
  pendingPluginGeneration?: PreparedModelRuntimePluginGeneration;
  pending?: Promise<PreparedModelRuntimeSnapshot>;
  buildCompletion?: Promise<void>;
  admissionCount?: number;
  leaseCount?: number;
};

export type PreparedModelRuntimeReplacement = {
  agentIds?: ReadonlySet<string>;
  degraded?: boolean;
  gateId: PreparedModelRuntimeReplacementGateId;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export type PreparedModelRuntimeReplacementGateId = symbol;
