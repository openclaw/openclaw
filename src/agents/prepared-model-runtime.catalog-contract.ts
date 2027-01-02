import type { ModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { Model } from "../llm/types.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { ProviderModelObservations } from "./model-serving-context.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog.js";
import type {
  PreparedAccountCatalogAccess,
  PreparedModelCatalogAuth,
  PreparedModelRuntimeAuth,
  PreparedModelRuntimeAuthScope,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedConfiguredRuntimeModel,
  PreparedModelCatalogInventory,
  PreparedModelCatalogRefreshOptions,
  PreparedNativeModelSelection,
  PreparedRuntimeCapabilityModel,
  PreparedModelRuntimeInput,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";
import type { AuthStorage, AuthStorageData } from "./sessions/auth-storage.js";
import type { ModelRegistry } from "./sessions/model-registry.js";

export type PreparedModelRuntimeAgentBaseFacts = {
  input: PreparedModelRuntimeInput;
  env: NodeJS.ProcessEnv;
  authStore: AuthProfileStore;
  templateAuthStorage: AuthStorage;
  credentials: Readonly<AuthStorageData>;
  selectedProfileIds?: ReadonlyMap<string, string>;
  providerIds: string[];
  configuredModelRefs: readonly ModelCatalogRef[];
};

export type PreparedModelRuntimeAgentFacts = PreparedModelRuntimeAgentBaseFacts & {
  configuredRuntimeModels: readonly PreparedConfiguredRuntimeModel[];
  runtimeCapabilityModels: readonly PreparedRuntimeCapabilityModel[];
  configuredGeneratedCatalogPluginIds: readonly string[];
};

export type PreparedModelRuntimeCatalogFacts = {
  templateModelRegistry: ModelRegistry;
  modelCatalog: ModelCatalogSnapshot;
  configuredRuntimeModels: readonly PreparedConfiguredRuntimeModel[];
};

export type PreparedModelRuntimeCatalogSource = Readonly<{
  providerExpiries?: Map<string, number>;
  refreshedResponseKeys?: ReadonlySet<string>;
  modelObservations?: ReadonlyMap<string, ProviderModelObservations>;
  modelsJsonContents: string | null;
  pluginCatalogs: readonly PersistedPluginModelCatalog[];
  providerOutcomes?: readonly ProviderCatalogOutcome[];
}>;

export type PreparedModelRuntimeCatalogAccessParams = {
  catalogOwner: PreparedModelRuntimeSnapshot["catalogOwner"];
  agentFacts: PreparedModelRuntimeAgentFacts;
  nativeConfigFingerprint: string;
  retainNativeInventory?: boolean;
  initialConfiguredCatalog?: ModelCatalogSnapshot;
  catalogFacts: PreparedModelRuntimeCatalogFacts;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
  isCurrent: () => boolean;
  retirementSignal: AbortSignal;
  inventoryOwner: Pick<PreparedModelRuntimeOwner, "catalogInventory" | "catalogAttempt"> &
    Partial<Pick<PreparedModelRuntimeOwner, "provenance">>;
  seedInventory?: PreparedModelCatalogInventory;
  prospectiveSeedCandidates?: readonly PreparedModelCatalogSeedCandidate[];
};

export type PreparedModelCatalogSeedCandidate = Readonly<{
  agentId?: string;
  inventory: PreparedModelCatalogInventory;
}>;

export type PreparedModelCatalogCandidate = {
  inventory: PreparedModelCatalogInventory | undefined;
  configuredRuntimeModels: PreparedModelRuntimeCatalogFacts["configuredRuntimeModels"];
  nativeCatalogAcquired: boolean;
};

export type PreparedModelRuntimeCatalogAccess = Readonly<{
  initialAuth: PreparedModelCatalogAuth;
  readUsage: (store: AuthProfileStore) => AuthProfileStore;
  accountCatalog?: PreparedAccountCatalogAccess;
  isCurrent: () => boolean;
  withRefreshStatus: (catalog: ModelCatalogSnapshot) => ModelCatalogSnapshot;
  readFullModelCatalog: () => ModelCatalogSnapshot | undefined;
  readPendingScopedNativeRefresh?: () => readonly string[] | undefined;
  recheckNativeLogin: (options?: { force?: boolean }) => void | Promise<void>;
  refreshExpiredModelCatalog: () => void;
  readPublishedModels: () => ReadonlyMap<string, readonly Model[]> | undefined;
  loadFullModelCatalog: (
    options?: PreparedModelCatalogRefreshOptions,
  ) => Promise<ModelCatalogSnapshot>;
  loadNativeModelCatalog: (
    selection?: PreparedNativeModelSelection,
    options?: Pick<PreparedModelCatalogRefreshOptions, "wait">,
  ) => Promise<ModelCatalogSnapshot>;
  loadAuth: (scope: PreparedModelRuntimeAuthScope) => Promise<PreparedModelRuntimeAuth>;
}>;
