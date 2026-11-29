/** Worker-thread entrypoint for complete model-catalog discovery. */
import { parentPort, workerData } from "node:worker_threads";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withClawInstallSchemaVersionFacts } from "../claws/provenance-runtime-read.js";
import {
  copyConfigResolutionFacts,
  restoreConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { serveWorkerTasks } from "../infra/worker-task-server.js";
import type { Model } from "../llm/types.js";
import { withRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import { withHandedOffCodexClientVersion } from "../plugin-sdk/codex-client-version-handoff.internal.js";
import { normalizePluginsConfigWithResolverCore } from "../plugins/config-normalization-shared.js";
import { isManifestPluginAvailableForControlPlane } from "../plugins/manifest-contract-eligibility.js";
import { restorePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  nativeReferenceProgress,
  type NativeReferenceProgress,
} from "../plugins/plugin-native-reference.js";
import { withPluginSourceCaptureDirectory } from "../plugins/plugin-package-metadata-capture.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import { planRuntimePluginDiscovery } from "../plugins/provider-discovery.js";
import { restorePreparedSyntheticAuthFacts } from "../plugins/provider-synthetic-auth.js";
import { manifestPluginResolvesRuntimeModelCatalogAugment } from "../plugins/providers.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import {
  listManifestSyntheticAuthProviderRefs,
  resolveRuntimeSyntheticAuthProviderRefs,
} from "../plugins/synthetic-auth.runtime.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { captureAuthProfileCredentialCommits } from "../state/user-model-account-authority.js";
import {
  resolveAgentCredentialMapFromStore,
  resolveUsableAgentCredentialModes,
} from "./agent-auth-credentials.js";
import { resolveAmbientAgentCredentialsForDiscovery } from "./agent-auth-discovery.js";
import {
  registerResolvedAgentDir,
  resolveRegisteredAgentIdForDir,
  unregisterResolvedAgentDir,
} from "./agent-dir-registry.js";
import { hasUsableOAuthCredential } from "./auth-profiles/credential-state.js";
import { overlayExternalAuthProfiles } from "./auth-profiles/external-auth-runtime.js";
import { listExternalCliSyncProviderIds } from "./auth-profiles/external-cli-sync.js";
import { noteCommittedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import { mergeRuntimeExternalProfileReferences } from "./auth-profiles/runtime-external-profile-references.js";
import { withWorkerAuthProfileWrites } from "./auth-profiles/runtime-scope.js";
import { replaceRuntimeAuthProfileStoreSnapshotsAsync } from "./auth-profiles/runtime-snapshots.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "./auth-profiles/store-runtime.js";
import { preserveResolvedSecretBackedCredentials } from "./auth-profiles/store.js";
import { prepareModelCatalogAuthLabels } from "./model-catalog-auth-labels.js";
import { modelCatalogRouteVariantKey, modelCatalogRowToEntry } from "./model-catalog-entry.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import { PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import { resolveImplicitProviderDiscoveryScope } from "./models-config.providers.discovery-scope.js";
import { prepareImplicitProviderStaticCatalog } from "./models-config.providers.implicit.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import {
  fingerprintPreparedModelCatalogGeneration,
  fingerprintPreparedModelCatalogPluginContext,
  fingerprintPreparedModelWorkerRequest,
} from "./prepared-model-catalog-fingerprints.js";
import type { PreparedModelCatalogWorkerData } from "./prepared-model-catalog-worker.pool.js";
import type {
  PreparedModelCatalogWorkerInput,
  PreparedModelCatalogWorkerTask,
  PreparedModelWorkerOutcome,
  PreparedModelWorkerRequest,
} from "./prepared-model-catalog-worker.types.js";
import { prepareOwnedPluginLoadContext } from "./prepared-model-runtime.plugin-context.js";
import {
  ownPreparedPluginGeneration,
  retainPreparedPluginRegistry,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import { scopeSyntheticAuthProviderRefs } from "./prepared-model-runtime.synthetic-auth.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";
import { AuthStorage } from "./sessions/auth-storage.js";

type WorkerGeneration = {
  pluginGeneration: Omit<
    PreparedModelRuntimePluginGeneration,
    "inlineProviderModels" | "configuredCatalogEntries"
  > & { pluginRegistry: PluginRegistry };
  pluginIds: ReadonlySet<string>;
  staticProviderIds: ReadonlySet<string>;
  release: () => void | Promise<void>;
};

async function refreshAuthStore(params: {
  agentDir: string;
  inheritedAuthDir?: string;
  authStore: PreparedModelCatalogWorkerInput["authStore"];
  config: PreparedModelCatalogWorkerInput["input"]["config"];
  env: NodeJS.ProcessEnv;
  profileIds?: readonly string[];
  providerIds?: readonly string[];
  pluginGeneration: Pick<
    PreparedModelRuntimePluginGeneration,
    "pluginMetadataSnapshot" | "pluginRegistry"
  >;
}) {
  const durable = preserveResolvedSecretBackedCredentials({
    next: await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir, {
      allowKeychainPrompt: false,
      ...(params.inheritedAuthDir ? { inheritedAuthDir: params.inheritedAuthDir } : {}),
    }),
    existing: params.authStore,
  });
  const persistedProfileIds = new Set(params.authStore.runtimePersistedProfileIds ?? []);
  const externalProfileIds = new Set(params.authStore.runtimeExternalProfileIds ?? []);
  for (const [profileId, credential] of Object.entries(params.authStore.profiles)) {
    if (
      !persistedProfileIds.has(profileId) &&
      !externalProfileIds.has(profileId) &&
      durable.profiles[profileId] === undefined
    ) {
      durable.profiles[profileId] = credential;
    }
  }
  const prepared = mergeRuntimeExternalProfileReferences({
    next: durable,
    existing: params.authStore,
  });
  return withPluginRuntimeGenerationScope(
    {
      metadataSnapshot: params.pluginGeneration.pluginMetadataSnapshot,
      pluginRegistry: params.pluginGeneration.pluginRegistry,
    },
    () =>
      overlayExternalAuthProfiles(prepared, {
        config: params.config,
        env: params.env,
        ...(params.providerIds ? { externalCliProviderIds: params.providerIds } : {}),
        ...(params.profileIds ? { externalCliProfileIds: params.profileIds } : {}),
        allowKeychainPrompt: false,
      }),
  );
}

function restoreWorkerConfig(value: PreparedModelCatalogWorkerInput) {
  // Restore the captured pair before discovery, including known-empty facts and shared identity.
  // Without loader facts, decoded literal strings can be reparsed as references.
  restoreConfigResolutionFacts(value.input.config, value.configResolutionFacts);
  if (value.sourceConfigResolutionFacts === value.configResolutionFacts) {
    copyConfigResolutionFacts(value.input.config, value.sourceConfigForSecrets);
  } else {
    restoreConfigResolutionFacts(value.sourceConfigForSecrets, value.sourceConfigResolutionFacts);
  }
  setRuntimeConfigSnapshot(value.input.config, value.sourceConfigForSecrets);
}

async function prepareWorkerGeneration(
  value: PreparedModelCatalogWorkerInput,
  previous?: WorkerGeneration,
  pluginIds?: readonly string[],
): Promise<WorkerGeneration> {
  // Rediscovery under agent workspaces or runtime activation overlays loses the owner's
  // metadata generation. Its source/built artifact selection must survive reconstruction too.
  const metadata =
    previous?.pluginGeneration.pluginMetadataSnapshot ??
    restorePluginMetadataSnapshot(value.pluginMetadataSnapshot);
  // The parent owns native harness observations; this worker owns provider catalog hooks.
  // An empty eligible set stays empty instead of reopening unscoped plugin discovery.
  const normalizedConfig = normalizePluginsConfigWithResolverCore(
    value.input.config.plugins,
    metadata.normalizePluginId,
  );
  const basePluginIds =
    pluginIds ??
    metadata.plugins
      .filter(
        (plugin) =>
          manifestPluginResolvesRuntimeModelCatalogAugment(plugin) &&
          isManifestPluginAvailableForControlPlane({
            snapshot: metadata,
            plugin,
            config: value.input.config,
            normalizedConfig,
            ...(value.input.env ? { env: value.input.env } : {}),
          }),
      )
      .map((plugin) => plugin.id)
      .toSorted((left, right) => left.localeCompare(right));
  await using resources = new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry);
  const pluginRegistry = await resources.load(
    {
      ...value.input,
      metadataSnapshot: metadata,
      preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
      basePluginIds,
      reusableRegistry: previous?.pluginGeneration.pluginRegistry,
      purpose: "model-catalog",
    },
    () => {},
  );
  prepareOwnedPluginLoadContext(
    value.input,
    value.input.env,
    pluginRegistry,
    metadata,
    value.preferBuiltPluginArtifacts,
  );
  const pluginGeneration = Object.freeze({
    // Configured model facts arrive with each request; retaining host-only projections here
    // duplicates those rows for every workspace without contributing to discovery.
    ...previous?.pluginGeneration,
    remoteCatalog: value.remoteCatalog,
    pluginMetadataSnapshot: metadata,
    pluginRegistry,
    preparedStaticProviderCatalog: undefined,
    preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
  });
  return {
    pluginGeneration,
    pluginIds: new Set([...basePluginIds, ...pluginRegistry.plugins.map((plugin) => plugin.id)]),
    staticProviderIds: previous?.staticProviderIds ?? new Set(),
    release: ownPreparedPluginGeneration(pluginGeneration).retain(),
  };
}

async function runCatalogRequest(
  value: PreparedModelCatalogWorkerInput,
  request: PreparedModelWorkerRequest,
  work: AsyncWorkScope,
  prepareGeneration: () => Promise<WorkerGeneration>,
  beginDiscovery: () => Promise<void>,
): Promise<PreparedModelWorkerOutcome> {
  const directoryOwner = value.input.agentId
    ? { agentId: value.input.agentId, agentDir: value.input.agentDir, env: value.input.env }
    : undefined;
  let registeredDirectoryOwner = false;
  let prepared: WorkerGeneration | undefined;
  let acquiredGeneration: WorkerGeneration | undefined;
  try {
    if (value.sharedAuthStoreOwnership) {
      noteCommittedSharedAuthStoreOwnership(value.sharedAuthStoreOwnership, value.input.env);
    }
    if (directoryOwner) {
      registeredDirectoryOwner = registerResolvedAgentDir(directoryOwner);
      if (
        resolveRegisteredAgentIdForDir(directoryOwner.agentDir, directoryOwner.env) !==
        normalizeAgentId(directoryOwner.agentId)
      ) {
        throw new Error(`Conflicting registered agent owners for ${directoryOwner.agentDir}`);
      }
    }
    // Structured-cloned requests need their own provenance even when preparation is reused.
    restoreWorkerConfig(value);
    restorePreparedSyntheticAuthFacts(value.input.config, request.syntheticAuth, {
      env: value.input.env,
      workspaceDir: value.input.workspaceDir,
    });
    restorePreparedSyntheticAuthFacts(value.input.config, request.syntheticAuth, {
      workspaceDir: value.input.workspaceDir,
    });
    const generationFingerprint = fingerprintPreparedModelWorkerRequest(value, request);
    prepared = await prepareGeneration();
    // Sharing plugin registrations does not relax the exact agent/config publication contract.
    // Mismatched transferred facts still retire this request's worker through the owner.
    const reconstructedFingerprint = fingerprintPreparedModelCatalogGeneration({
      ...value,
      preferBuiltPluginArtifacts: prepared.pluginGeneration.preferBuiltPluginArtifacts === true,
      pluginMetadataSnapshot: prepared.pluginGeneration.pluginMetadataSnapshot,
    });
    if (reconstructedFingerprint !== value.generationFingerprint) {
      return {
        status: "generation-mismatch",
        generationFingerprint: value.generationFingerprint,
        reconstructedFingerprint,
      };
    }
    // Cached registrations retain their code, while request lookups use this clone's
    // config/environment objects and the synthetic-auth facts restored on them above.
    prepareOwnedPluginLoadContext(
      value.input,
      value.input.env,
      prepared.pluginGeneration.pluginRegistry,
      prepared.pluginGeneration.pluginMetadataSnapshot,
      value.preferBuiltPluginArtifacts,
    );
    const pluginGenerationScope = {
      metadataSnapshot: prepared.pluginGeneration.pluginMetadataSnapshot,
      pluginRegistry: prepared.pluginGeneration.pluginRegistry,
    };
    const resolveSyntheticCredentials = (providerIds: readonly string[]) =>
      withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
        resolveAmbientAgentCredentialsForDiscovery({
          config: value.input.config,
          env: value.input.env,
          authoritativeSyntheticAuthProviderRefs:
            pluginGenerationScope.metadataSnapshot.owners.cliBackends.keys(),
          syntheticAuthProviderRefs: scopeSyntheticAuthProviderRefs(
            [
              ...new Set([
                ...listManifestSyntheticAuthProviderRefs(
                  pluginGenerationScope.metadataSnapshot.index,
                ),
                ...resolveRuntimeSyntheticAuthProviderRefs(),
                ...request.syntheticAuth.map(({ providerRef }) => providerRef),
              ]),
            ],
            providerIds,
          ),
          ...(value.input.workspaceDir ? { workspaceDir: value.input.workspaceDir } : {}),
        }),
      );
    if (request.kind === "auth-refresh") {
      await beginDiscovery();
    }
    // Full discovery is one point-in-time operation: refresh first, then let every provider hook
    // and the returned availability projection consume the same exact store.
    const authStore = await refreshAuthStore({
      agentDir: value.input.agentDir,
      inheritedAuthDir: value.input.inheritedAuthDir,
      authStore: value.authStore,
      config: value.input.config,
      env: value.input.env,
      ...(request.kind === "auth-refresh" && request.profileIds
        ? { profileIds: request.profileIds }
        : {}),
      providerIds: request.providerIds ?? listExternalCliSyncProviderIds(),
      pluginGeneration: prepared.pluginGeneration,
    });
    if (request.kind === "catalog") {
      await replaceRuntimeAuthProfileStoreSnapshotsAsync([
        { agentDir: value.input.agentDir, store: authStore },
      ]);
    }
    const credentials = {
      ...resolveSyntheticCredentials(request.providerIds ?? value.providerIds),
      ...resolveAgentCredentialMapFromStore(authStore, { config: value.input.config }),
    };
    if (request.kind === "auth-refresh") {
      return {
        status: "ok",
        kind: "auth-refresh",
        generationFingerprint,
        authStore,
        credentials,
        authModes: resolveUsableAgentCredentialModes(credentials),
      };
    }
    const { prepareAgentCatalogSource } =
      await import("./prepared-model-runtime.scoped-catalog.js");
    const { prepareFullCatalogFacts } = await import("./prepared-model-runtime.full-catalog.js");
    const startupProviderIds = new Set(value.providerIds.map(normalizeProviderId));
    const exactAgentFacts = {
      ...value.catalogFacts,
      input: value.input,
      env: value.input.env,
      templateAuthStorage: AuthStorage.inMemory(credentials),
      credentials,
      providerIds: [
        ...new Set(request.providerIds ?? [...value.providerIds, ...Object.keys(credentials)]),
      ].toSorted((left, right) => left.localeCompare(right)),
    };
    const { pluginMetadataSnapshot } = prepared.pluginGeneration;
    const discoveryScope = resolveImplicitProviderDiscoveryScope({
      config: value.input.config,
      env: value.input.env,
      workspaceDir: value.input.workspaceDir,
      pluginMetadataSnapshot,
      providerDiscoveryProviderIds: [
        ...new Set([
          ...value.providerIds,
          ...Object.keys(credentials),
          ...exactAgentFacts.providerIds,
        ]),
      ],
    });
    const discoveryPluginIds = [...(discoveryScope?.keys() ?? [])];
    const discoveryPlan = await withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
      planRuntimePluginDiscovery({
        config: value.input.config,
        env: value.input.env,
        workspaceDir: value.input.workspaceDir,
        pluginMetadataSnapshot,
        onlyPluginIds: discoveryPluginIds,
      }),
    );
    const runtimePluginIds = new Set(
      discoveryPlan.kind === "runtime" ? (discoveryPlan.pluginIds ?? discoveryPluginIds) : [],
    );
    if (
      discoveryScope &&
      Object.values(authStore.profiles).some(
        (profile) =>
          profile.type === "oauth" && !profile.oauthRef && !hasUsableOAuthCredential(profile),
      )
    ) {
      await withPluginRuntimeGenerationScope(pluginGenerationScope, async () => {
        const { addCatalogOAuthRuntimeOwners } =
          await import("./models-config.providers.discovery-auth.runtime.js");
        addCatalogOAuthRuntimeOwners({
          providers: discoveryPlan.providers,
          providerIds: exactAgentFacts.providerIds,
          discoveryScope,
          registered: prepared.pluginIds,
          runtimePluginIds,
          manifests: pluginMetadataSnapshot.byPluginId,
          config: value.input.config,
          sourceConfig: value.sourceConfigForSecrets,
          authStore,
          env: value.input.env,
          workspaceDir: value.input.workspaceDir,
        });
      });
    }
    let catalogGeneration = prepared.pluginGeneration;
    if (runtimePluginIds.size) {
      // Keep newly observed owners in this bounded metadata generation. Alternating agents
      // must not reconstruct each other's registrations or retry recorded load failures.
      const pluginIds = [...new Set([...prepared.pluginIds, ...runtimePluginIds])].toSorted();
      if (pluginIds.length > prepared.pluginIds.size) {
        acquiredGeneration = await prepareWorkerGeneration(value, prepared, pluginIds);
        catalogGeneration = acquiredGeneration.pluginGeneration;
        pluginGenerationScope.pluginRegistry = catalogGeneration.pluginRegistry;
      }
    }
    const staticOwner = acquiredGeneration ?? prepared;
    await beginDiscovery();
    const staticProviderIds = new Set([
      ...staticOwner.staticProviderIds,
      ...exactAgentFacts.providerIds,
    ]);
    // Static preparation grows only with requested provider scope. Registry replacement
    // clears its result so retired provider handles cannot survive in the next generation.
    if (
      !catalogGeneration.preparedStaticProviderCatalog ||
      staticProviderIds.size > staticOwner.staticProviderIds.size
    ) {
      staticOwner.pluginGeneration = Object.freeze({
        ...catalogGeneration,
        preparedStaticProviderCatalog: await withPluginRuntimeGenerationScope(
          pluginGenerationScope,
          () =>
            prepareImplicitProviderStaticCatalog({
              config: value.input.config,
              env: value.input.env,
              workspaceDir: value.input.workspaceDir,
              pluginMetadataSnapshot,
              providerDiscoveryProviderIds: [...staticProviderIds],
            }),
        ),
      });
      staticOwner.staticProviderIds = staticProviderIds;
    }
    catalogGeneration = staticOwner.pluginGeneration;
    const {
      value: source,
      providerExpiries,
      providerModels,
    } = await captureProviderCatalogExpiries(
      () =>
        prepareAgentCatalogSource(exactAgentFacts, catalogGeneration, "live", false, {
          authStore,
          providerDiscoveryProviderIds: request.providerIds,
          providerDiscoveryTimeoutMs: PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
        }),
      { refresh: request.refresh },
    );
    const facts = await prepareFullCatalogFacts(
      exactAgentFacts,
      catalogGeneration,
      "live",
      source,
      {
        includeNative: false,
        providerIds: request.providerIds,
      },
    );
    // Full discovery can publish routes absent from startup config. Pair those exact rows with
    // provider-owned synthetic auth before the catalog and auth modes cross the worker boundary.
    const catalogCredentials = {
      ...resolveSyntheticCredentials(
        [...facts.modelCatalog.entries, ...facts.modelCatalog.routeVariants]
          .map((entry) => entry.provider)
          .filter(
            (provider) =>
              !request.providerIds || request.providerIds.includes(normalizeProviderId(provider)),
          )
          .filter((provider) => !startupProviderIds.has(normalizeProviderId(provider))),
      ),
      ...credentials,
    };
    const runtimeModels = new Map<string, Model[]>();
    const { catalogModels } = facts;
    const hookRows = withPluginRuntimeGenerationScope(pluginGenerationScope, () => {
      const normalizeProvider = createPreparedModelCatalogProviderNormalizer(
        pluginMetadataSnapshot,
        value.input.config,
        value.input.env,
      );
      const keyOf = createModelCatalogIdentityKeyResolver();
      const accepted = new Set(
        [...providerModels].flatMap(([provider, ids]) =>
          [...ids].map((id) => keyOf({ provider: normalizeProvider(provider), id })),
        ),
      );
      const rows = new Map<string, Set<string>>();
      // Registry rows carry accepted route/config overlays; augmentation happens later.
      for (const model of catalogModels) {
        const provider = normalizeProvider(model.provider);
        const key = keyOf({ provider, id: model.id });
        if (!accepted.has(key)) {
          continue;
        }
        const keys = rows.get(provider) ?? new Set<string>();
        keys.add(modelCatalogRouteVariantKey(modelCatalogRowToEntry(model), key));
        rows.set(provider, keys);
      }
      return rows;
    });
    for (const model of catalogModels) {
      const provider = normalizeProviderId(model.provider);
      const models = runtimeModels.get(provider) ?? [];
      models.push(model);
      runtimeModels.set(provider, models);
    }
    for (const outcome of facts.modelCatalog.providerOutcomes ?? []) {
      const provider = normalizeProviderId(outcome.provider);
      if (!runtimeModels.has(provider)) {
        runtimeModels.set(provider, []);
      }
    }
    const authLabelProviders = [
      ...exactAgentFacts.providerIds,
      ...Object.keys(catalogCredentials),
      ...Object.keys(value.input.config.models?.providers ?? {}),
      ...facts.modelCatalog.entries.map((entry) => entry.provider),
      ...facts.modelCatalog.routeVariants.map((entry) => entry.provider),
      ...(facts.modelCatalog.staticEntries ?? []).map((entry) => entry.provider),
      ...Object.values(authStore.profiles).map((profile) => profile.provider),
    ];
    const result: PreparedModelWorkerOutcome = {
      status: "ok",
      kind: "catalog",
      generationFingerprint,
      snapshot: facts.modelCatalog,
      runtimeModels,
      providerExpiries,
      hookRows,
      configuredRuntimeModels: facts.configuredRuntimeModels,
      credentials: catalogCredentials,
      providerAuthLabels:
        authLabelProviders.length === 0
          ? new Map()
          : withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
              prepareModelCatalogAuthLabels({
                config: value.input.config,
                agentDir: value.input.agentDir,
                authStorePath: resolveAuthStorePathForDisplay(value.input.agentDir),
                workspaceDir: value.input.workspaceDir,
                env: value.input.env,
                store: authStore,
                providers: authLabelProviders,
              }),
            ),
      authStore,
      authModes: resolveUsableAgentCredentialModes(catalogCredentials),
    };
    work.beginClose();
    await work.runWhenIdle(() => undefined);
    if (acquiredGeneration) {
      const successor = getPluginRegistryInspectionResources(
        acquiredGeneration.pluginGeneration.pluginRegistry,
      );
      if (!successor) {
        throw new Error("Catalog scope growth has no inspection resource owner");
      }
      successor.adoptRetainedRegistrations(prepared.pluginGeneration.pluginRegistry);
      const releasePrevious = prepared.release;
      Object.assign(prepared, acquiredGeneration);
      acquiredGeneration = undefined;
      await releasePrevious();
    }
    return result;
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      // A catalog deadline can finish observing OAuth before its credential write settles.
      // Join that admitted work before releasing its plugin generation and source context.
      work.beginClose();
      await work.runWhenIdle(() => undefined);
      await acquiredGeneration?.release();
    } finally {
      // Registry retirement is admitted cleanup in this request; close only after it settles.
      await work.drain();
      if (directoryOwner && registeredDirectoryOwner) {
        unregisterResolvedAgentDir(directoryOwner);
      }
    }
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isWorkerRequest(value: unknown): value is PreparedModelWorkerRequest {
  return (
    isRecord(value) &&
    Array.isArray(value.syntheticAuth) &&
    isRecord(value.clawInstallSchemaVersions) &&
    typeof value.clawInstallSchemaVersions.path === "string" &&
    isRecord(value.clawInstallSchemaVersions.snapshot) &&
    (value.codexClientVersion === undefined || typeof value.codexClientVersion === "string") &&
    ((value.kind === "catalog" &&
      (value.refresh === undefined || typeof value.refresh === "boolean") &&
      (value.providerIds === undefined || isStringArray(value.providerIds))) ||
      (value.kind === "auth-refresh" &&
        isStringArray(value.providerIds) &&
        (value.profileIds === undefined || isStringArray(value.profileIds))))
  );
}

if (parentPort) {
  const data = workerData as PreparedModelCatalogWorkerData;
  // Evicting another workspace recaptures native ESM graphs that Node cannot unload.
  // Keep each workspace's current context within this inventory-owned worker lifetime.
  const contexts = new Map<
    string | undefined,
    { fingerprint: string; prepared: WorkerGeneration }
  >();
  serveWorkerTasks(async (input, channel) => {
    // SAFETY: The typed catalog host is the sole producer of this private task envelope.
    const { value, request } = input as PreparedModelCatalogWorkerTask;
    if (!isRecord(value) || !isWorkerRequest(request)) {
      throw new Error("invalid prepared model catalog worker request");
    }
    let reportAfter = 0;
    let reportedPlugin: string | undefined;
    const reportProgress = (notification: unknown) => {
      // SAFETY: The native-reference owner publishes this internal diagnostic payload.
      const progress = notification as NativeReferenceProgress;
      const now = performance.now();
      if (now >= reportAfter || progress.pluginId !== reportedPlugin) {
        reportAfter = now + 1_000;
        reportedPlugin = progress.pluginId;
        channel?.notify(progress);
      }
    };
    nativeReferenceProgress.subscribe(reportProgress);
    const stopProgress = () => nativeReferenceProgress.unsubscribe(reportProgress);
    return withRemoteModelCatalogSnapshot(freezeJsonSnapshot(value.remoteCatalog), () =>
      withPluginSourceCaptureDirectory(
        data.sourceCaptureDirectory,
        async () => {
          const { result: outcome, receipts: authCredentials } =
            await captureAuthProfileCredentialCommits(async () => {
              const workspaceDir =
                value.pluginMetadataSnapshot.workspaceDir ?? value.input.workspaceDir;
              let previous = contexts.get(workspaceDir);
              const fingerprint = fingerprintPreparedModelCatalogPluginContext(value);
              let attempted: WorkerGeneration | undefined;
              let replacing = false;
              try {
                const work = new AsyncWorkScope();
                const result = await withWorkerAuthProfileWrites(value.input.env, work, () =>
                  withClawInstallSchemaVersionFacts(request.clawInstallSchemaVersions, () =>
                    // Never select a Codex binary here; report the parent's decision.
                    withHandedOffCodexClientVersion(request.codexClientVersion, () =>
                      work.run(() =>
                        runCatalogRequest(
                          value,
                          request,
                          work,
                          async () => {
                            if (previous?.fingerprint === fingerprint) {
                              return previous.prepared;
                            }
                            replacing = true;
                            return (attempted = await prepareWorkerGeneration(value));
                          },
                          async () => {
                            // Admission can outlast a refresh on slow filesystems; only completed
                            // generation preparation starts the provider-discovery deadline.
                            stopProgress();
                            const response = await channel?.request(null);
                            response?.consumed();
                            if (response && response.input !== true) {
                              throw new Error(
                                "prepared model catalog request retired before discovery",
                              );
                            }
                          },
                        ),
                      ),
                    ),
                  ),
                );
                if (attempted && result.status === "ok") {
                  contexts.set(workspaceDir, { fingerprint, prepared: attempted });
                  attempted = undefined;
                  replacing = false;
                  // Acquire the replacement before releasing shared source registrations.
                  await previous?.prepared.release();
                  // Registry custody can retain this request's async context until retirement.
                  // Drop the settled predecessor instead of retaining its callbacks through that scope.
                  previous = undefined;
                }
                return result;
              } finally {
                try {
                  if (replacing) {
                    // Registration can replace module-level API handles before a refresh fails.
                    // Re-register the requested config next time instead of reusing that context.
                    contexts.delete(workspaceDir);
                    await previous?.prepared.release();
                  }
                } finally {
                  await attempted?.release();
                }
              }
            });
          return { ...outcome, authCredentials };
        },
        data.sourceCaptureManagedRoot,
      ),
    ).finally(stopProgress);
  });
}
