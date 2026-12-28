import type { captureDefaultedModelInputs } from "../config/model-provider-rows.js";
import type { serializeConfigResolutionFacts } from "../config/resolution-facts.js";
import type { Model } from "../llm/types.js";
import type { ActiveRemoteModelCatalog } from "../model-catalog/remote-overlay.js";
import type { RemoteModelCatalogWorkerTransfer } from "../model-catalog/remote-startup-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginSourceAdmissionPublication } from "../plugins/plugin-source-admission.types.js";
import type {
  ProfileDefaultBinding,
  ProfileDefaultSource,
} from "../plugins/provider-manifest-defaults.types.js";
import type { PreparedSyntheticAuthFacts } from "../plugins/provider-synthetic-auth.js";
import type { AuthProfileCredentialReceipts } from "../state/user-model-account-authority.js";
import type { captureTemplateInstallSchemaVersionFacts } from "../templates/provenance-runtime-read.js";
import type { AuthProfileStore, SharedAuthStoreOwnership } from "./auth-profiles/types.js";
import type { ModelCatalogAuthLabels } from "./model-catalog-auth-labels.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog.kernel.js";
import type { PreparedModelRuntimeAuth } from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogFacts,
} from "./prepared-model-runtime.catalog-contract.js";
import type { PreparedModelRuntimeInput } from "./prepared-model-runtime.types.js";
import type { AuthStorageData } from "./sessions/auth-storage.js";

export type PreparedModelCatalogWorkerInput = Readonly<{
  remoteCatalog: ActiveRemoteModelCatalog | null;
  input: PreparedModelRuntimeInput & { env: NodeJS.ProcessEnv };
  sourceConfigForSecrets: PreparedModelRuntimeInput["config"];
  defaultedModelInputs?: ReturnType<typeof captureDefaultedModelInputs>;
  defaultedModelOutputLimits?: Array<{
    config: "runtime" | "source";
    provider: string;
    index: number;
    maxTokens: number;
  }>;
  configResolutionFacts: ReturnType<typeof serializeConfigResolutionFacts>;
  sourceConfigResolutionFacts: ReturnType<typeof serializeConfigResolutionFacts>;
  authStore: AuthProfileStore;
  sharedAuthStoreOwnership?: SharedAuthStoreOwnership;
  providerIds: readonly string[];
  catalogFacts: Pick<
    PreparedModelRuntimeAgentFacts,
    "configuredModelRefs" | "configuredRuntimeModels"
  >;
  preferBuiltPluginArtifacts: boolean;
  installedIndexFingerprint: string;
  pluginMetadataSnapshot: Omit<PluginMetadataSnapshot, "normalizePluginId">;
  profileDefaultSources?: readonly ProfileDefaultSource[];
  metadataProfileDefaultBindings?: readonly ProfileDefaultBinding[];
  configuredProfileDefaultBindings?: readonly ProfileDefaultBinding[];
}>;

export type PreparedModelCatalogWorkerTask = {
  context: {
    workspaceDir: string | undefined;
    fingerprint: string;
    registrationFingerprint: string;
  };
  value:
    | (Omit<PreparedModelCatalogWorkerInput, "remoteCatalog"> & {
        remoteCatalog: RemoteModelCatalogWorkerTransfer | null;
      })
    | Omit<
        PreparedModelCatalogWorkerInput,
        | "remoteCatalog"
        | "pluginMetadataSnapshot"
        | "profileDefaultSources"
        | "metadataProfileDefaultBindings"
      >;
  request: PreparedModelWorkerRequest;
};

export type PreparedModelCatalogHostRequest = null | {
  kind: "source-admission";
  publication: PluginSourceAdmissionPublication;
};

export type PreparedModelWorkerCommand =
  | Readonly<{ kind: "catalog"; providerIds?: readonly string[]; refresh?: boolean }>
  | Readonly<{
      kind: "auth-refresh";
      profileIds?: readonly string[];
      providerIds: readonly string[];
    }>;

export type PreparedModelWorkerRequest = PreparedModelWorkerCommand &
  Readonly<{
    syntheticAuth: PreparedSyntheticAuthFacts;
    templateInstallSchemaVersions: ReturnType<typeof captureTemplateInstallSchemaVersionFacts>;
  }>;

export type PreparedModelWorkerResult = PreparedModelWorkerOutcome &
  Readonly<{ authCredentials: AuthProfileCredentialReceipts }>;

export type PreparedModelWorkerOutcome =
  | Readonly<
      PreparedModelRuntimeAuth & {
        status: "ok";
        credentials: Readonly<AuthStorageData>;
      } & (
          | {
              kind: "catalog";
              snapshot: ModelCatalogSnapshot;
              profileDefaultBindings?: readonly ProfileDefaultBinding[];
              runtimeModels: Map<string, Model[]>;
              providerExpiries: Map<string, number>;
              refreshedResponseKeys?: ReadonlySet<string>;
              pluginCatalogs: readonly PersistedPluginModelCatalog[];
              configuredRuntimeModels: PreparedModelRuntimeCatalogFacts["configuredRuntimeModels"];
              providerAuthLabels: ModelCatalogAuthLabels;
              oauthRefreshProviders: readonly string[];
            }
          | { kind: "auth-refresh" }
        )
    >
  | Readonly<{ status: "failed"; error: string }>;
