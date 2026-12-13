/** Worker-thread entrypoint for complete model-catalog discovery. */
import fs from "node:fs/promises";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copyConfigResolutionFacts,
  restoreConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { installDirectoryWatchPort } from "../infra/directory-watch-host.js";
import { closeDefaultRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { serveWorkerTasks } from "../infra/worker-task-server.js";
import type { Model } from "../llm/types.js";
import { withRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import {
  decodeRemoteModelCatalogWorkerBytes,
  readRemoteModelCatalogStartupPublication,
} from "../model-catalog/remote-startup-snapshot.js";
import { restorePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  nativeReferenceProgress,
  type NativeReferenceProgress,
} from "../plugins/plugin-native-reference.js";
import { withPluginSourceCaptureDirectory } from "../plugins/plugin-package-metadata-capture.js";
import { planRuntimePluginDiscovery } from "../plugins/provider-discovery.js";
import { resolveLoadedProviderRuntimePlugin } from "../plugins/provider-hook-runtime.js";
import { getLiveCatalogRetainedData } from "../plugins/provider-live-catalog-cache.js";
import {
  captureProfileDefaultBindings,
  restoreProfileDefaultBindings,
} from "../plugins/provider-manifest-defaults.js";
import type { ProfileDefaultSource } from "../plugins/provider-manifest-defaults.types.js";
import { restorePreparedSyntheticAuthFacts } from "../plugins/provider-synthetic-auth.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import {
  listManifestSyntheticAuthProviderRefs,
  resolveRuntimeSyntheticAuthProviderRefs,
} from "../plugins/synthetic-auth.runtime.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { captureAuthProfileCredentialCommits } from "../state/user-model-account-authority.js";
import { withTemplateInstallSchemaVersionFacts } from "../templates/provenance-runtime-read.js";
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
import { mergeRuntimeExternalProfileReferences } from "./auth-profiles/runtime-external-profile-references.js";
import { withWorkerAuthProfileWrites } from "./auth-profiles/runtime-scope.js";
import { replaceRuntimeAuthProfileStoreSnapshotsAsync } from "./auth-profiles/runtime-snapshots.js";
import { loadAuthProfileStoreForCatalogAsync } from "./auth-profiles/store-runtime.js";
import { preserveResolvedSecretBackedCredentials } from "./auth-profiles/store.js";
import { prepareModelCatalogAuthLabels } from "./model-catalog-auth-labels.js";
import { parseModelCatalogJson } from "./model-catalog-json.js";
import { PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import { listCatalogOAuthRuntimeOwners } from "./models-config.providers.catalog-context.js";
import { resolveImplicitProviderDiscoveryScope } from "./models-config.providers.discovery-scope.js";
import { prepareImplicitProviderStaticCatalog } from "./models-config.providers.implicit.js";
import { createProviderAuthResolver } from "./models-config.providers.secrets.js";
import { listCatalogAugmentPluginIds } from "./prepared-model-catalog-augment-owners.js";
import { measurePreparedCatalogRetainedData } from "./prepared-model-catalog-retained-data.js";
import type { PreparedModelCatalogWorkerData } from "./prepared-model-catalog-worker.pool.js";
import type {
  PreparedModelCatalogWorkerInput,
  PreparedModelCatalogWorkerTask,
  PreparedModelWorkerOutcome,
  PreparedModelWorkerRequest,
} from "./prepared-model-catalog-worker.types.js";
import {
  ownPreparedPluginGeneration,
  retainPreparedPluginRegistry,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import { scopeSyntheticAuthProviderRefs } from "./prepared-model-runtime.synthetic-auth.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";

type WorkerGeneration = {
  config: Readonly<{
    runtime: PreparedModelCatalogWorkerInput["input"]["config"];
    source: PreparedModelCatalogWorkerInput["sourceConfigForSecrets"];
  }>;
  pluginGeneration: Omit<
    PreparedModelRuntimePluginGeneration,
    "inlineProviderModels" | "configuredCatalogEntries"
  > & { pluginRegistry: PluginRegistry };
  profileDefaultSources: readonly ProfileDefaultSource[];
  pluginIds: ReadonlySet<string>;
  plannedPluginIds: ReadonlySet<string>;
  staticProviderIds: ReadonlySet<string>;
  release: () => void | Promise<void>;
};

function restoreWorkerConfig(
  value: PreparedModelCatalogWorkerInput,
  config: WorkerGeneration["config"],
) {
  // Restore the captured pair before discovery, including known-empty facts and shared identity.
  // Without loader facts, decoded literal strings can be reparsed as references.
  restoreConfigResolutionFacts(value.input.config, value.configResolutionFacts);
  if (value.sourceConfigResolutionFacts === value.configResolutionFacts) {
    copyConfigResolutionFacts(value.input.config, value.sourceConfigForSecrets);
  } else {
    restoreConfigResolutionFacts(value.sourceConfigForSecrets, value.sourceConfigResolutionFacts);
  }
  // Alternating workspaces must republish the pair already owned by their registrations.
  setRuntimeConfigSnapshot(config.runtime, config.source);
  return getRuntimeConfigSnapshot()!;
}

async function prepareWorkerGeneration(
  value: PreparedModelCatalogWorkerInput,
  config: WorkerGeneration["config"],
  previous?: WorkerGeneration,
  pluginIds?: readonly string[],
): Promise<WorkerGeneration> {
  // Rediscovery under agent workspaces or runtime activation overlays loses the owner's
  // metadata generation. Its source/built artifact selection must survive reconstruction too.
  const profileDefaultSources =
    previous?.profileDefaultSources ??
    Object.freeze((value.profileDefaultSources ?? []).map((source) => Object.freeze(source)));
  if (!previous) {
    restoreProfileDefaultBindings(
      profileDefaultSources,
      value.metadataProfileDefaultBindings ?? [],
    );
  }
  const metadata =
    previous?.pluginGeneration.pluginMetadataSnapshot ??
    restorePluginMetadataSnapshot(value.pluginMetadataSnapshot);
  // The parent owns native harness observations; this worker owns provider catalog hooks.
  // An empty eligible set stays empty instead of reopening unscoped plugin discovery.
  const basePluginIds =
    pluginIds ??
    (previous && [...previous.pluginIds]) ??
    listCatalogAugmentPluginIds({
      metadata,
      config: config.runtime,
      env: value.input.env,
      providerIds: value.providerIds,
    }).withInput;
  await using resources = new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry);
  // A remote refresh changes derived catalogs, not the registered module's state.
  // Retain the same registry before retiring the predecessor's catalog generation.
  const pluginRegistry =
    previous && !pluginIds
      ? previous.pluginGeneration.pluginRegistry
      : await resources.load(
          {
            ...value.input,
            config: config.runtime,
            metadataSnapshot: metadata,
            preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
            basePluginIds,
            reusableRegistry: previous?.pluginGeneration.pluginRegistry,
            purpose: "model-catalog",
          },
          () => {},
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
    config,
    pluginGeneration,
    profileDefaultSources,
    pluginIds: new Set([...basePluginIds, ...pluginRegistry.plugins.map((plugin) => plugin.id)]),
    // Scope growth preserves admission facts. A remote catalog replacement must
    // replan, because refreshed manifest rows can change which owners need runtime.
    plannedPluginIds: previous && pluginIds ? previous.plannedPluginIds : new Set(),
    staticProviderIds: previous?.staticProviderIds ?? new Set(),
    release: ownPreparedPluginGeneration(pluginGeneration).retain(),
  };
}

async function runCatalogRequest(
  value: PreparedModelCatalogWorkerInput,
  generationConfig: WorkerGeneration["config"],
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
    const publishedConfig = restoreWorkerConfig(value, generationConfig);
    // Publication can deduplicate equal configs. Bind its actual identity and the
    // request identity to the same closed facts after the preceding task has drained.
    restorePreparedSyntheticAuthFacts(
      request.syntheticAuth,
      [...new Set([value.input.config, generationConfig.runtime, publishedConfig])].flatMap(
        (config) => [
          { config, env: value.input.env, workspaceDir: value.input.workspaceDir },
          { config, workspaceDir: value.input.workspaceDir },
        ],
      ),
    );
    prepared = await prepareGeneration();
    // Configured rows are cloned anew even when this worker retains its metadata generation.
    restoreProfileDefaultBindings(
      prepared.profileDefaultSources,
      value.configuredProfileDefaultBindings ?? [],
    );
    // The loader owns scoped registration facts. Request config and auth inputs
    // travel explicitly below; attaching them must not rerun broad auto-enable.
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
    const { agentDir, inheritedAuthDir, config, env } = value.input;
    const authRefreshProfileIds = request.kind === "auth-refresh" ? request.profileIds : undefined;
    const authRefreshProviderIds = request.providerIds ?? listExternalCliSyncProviderIds();
    const { store, displayPath } = await loadAuthProfileStoreForCatalogAsync(agentDir, {
      allowKeychainPrompt: false,
      ...(inheritedAuthDir ? { inheritedAuthDir } : {}),
    });
    const durable = preserveResolvedSecretBackedCredentials({
      next: store,
      existing: value.authStore,
    });
    const persistedProfileIds = new Set(value.authStore.runtimePersistedProfileIds ?? []);
    const externalProfileIds = new Set(value.authStore.runtimeExternalProfileIds ?? []);
    for (const [profileId, credential] of Object.entries(value.authStore.profiles)) {
      if (
        !persistedProfileIds.has(profileId) &&
        !externalProfileIds.has(profileId) &&
        durable.profiles[profileId] === undefined
      ) {
        durable.profiles[profileId] = credential;
      }
    }
    const refreshedStore = mergeRuntimeExternalProfileReferences({
      next: durable,
      existing: value.authStore,
    });
    const authStore = withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
      overlayExternalAuthProfiles(refreshedStore, {
        config,
        env,
        ...(authRefreshProviderIds ? { externalCliProviderIds: authRefreshProviderIds } : {}),
        ...(authRefreshProfileIds ? { externalCliProfileIds: authRefreshProfileIds } : {}),
      }),
    );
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
        authStore,
        credentials,
        authModes: resolveUsableAgentCredentialModes(credentials),
      };
    }
    const { prepareAgentCatalogSource } =
      await import("./prepared-model-runtime.scoped-catalog.js");
    const { collectPreparedModelRuntimeProviderIds } =
      await import("./prepared-model-runtime.configured.js");
    const { prepareFullCatalogFacts } = await import("./prepared-model-runtime.full-catalog.js");
    const { AuthStorage } = await import("./sessions/auth-storage.core.js");
    const { collectConfiguredAuthAliasCredentialProviderIds } =
      await import("./provider-auth-aliases.js");
    const { pluginMetadataSnapshot } = prepared.pluginGeneration;
    const startupProviderIds = new Set(value.providerIds.map(normalizeProviderId));
    const credentialIds =
      request.providerIds || config.models?.mode === "replace"
        ? Object.keys(credentials)
        : (() => {
            // Single source of truth for "holds a usable discovery credential":
            // the worker's existing direct credential selector.
            const directCredentialProviderIds = collectPreparedModelRuntimeProviderIds(
              config,
              credentials,
              true,
              [],
            );
            return [
              ...directCredentialProviderIds,
              // A configured companion provider can authenticate through another
              // provider's credential; unscoped cold discovery must still reach it.
              ...collectConfiguredAuthAliasCredentialProviderIds({
                config,
                directCredentialProviderIds,
                lookup: {
                  config,
                  env,
                  metadataSnapshot: pluginMetadataSnapshot,
                  ...(value.input.workspaceDir ? { workspaceDir: value.input.workspaceDir } : {}),
                },
              }),
            ];
          })();
    const discoveryIds = [...value.providerIds, ...credentialIds, ...(request.providerIds ?? [])];
    const selectedIds = new Set(request.providerIds ?? discoveryIds);
    const exactAgentFacts = {
      ...value.catalogFacts,
      input: value.input,
      env: value.input.env,
      templateAuthStorage: AuthStorage.inMemory(credentials),
      credentials,
      providerIds: [...selectedIds].toSorted((left, right) => left.localeCompare(right)),
    };
    const discoveryScope = resolveImplicitProviderDiscoveryScope({
      config: value.input.config,
      env: value.input.env,
      workspaceDir: value.input.workspaceDir,
      pluginMetadataSnapshot,
      providerDiscoveryProviderIds: discoveryIds,
    });
    // Unknown credential providers are not plugin owners. Keep planning coverage bounded
    // by this metadata generation, independently of which owners require runtime loading.
    const discoveryPluginIds = [...(discoveryScope?.keys() ?? [])].filter((id) =>
      pluginMetadataSnapshot.byPluginId.has(id),
    );
    // A lightweight catalog entry covers listing, not renewal of its selected account.
    // Expiry can change between requests on a worker whose catalog plan is already warm.
    const mayNeedOAuthOwner =
      value.sourceConfigForSecrets.models?.mode !== "replace" &&
      Object.values(authStore.profiles).some(
        (profile) =>
          profile.type === "oauth" && !profile.oauthRef && !hasUsableOAuthCredential(profile),
      );
    const ownedProviderIds = new Set(
      discoveryPluginIds.flatMap((id) => discoveryScope?.get(id) ?? []),
    );
    const { plannedPluginIds, pluginIds: registeredPluginIds } = prepared;
    const retainedProviders = prepared.pluginGeneration.preparedStaticProviderCatalog?.providers;
    const coveredRefs = prepared.staticProviderIds;
    const uncoveredOAuthScope =
      mayNeedOAuthOwner &&
      exactAgentFacts.providerIds
        .map(normalizeProviderId)
        .some((ref) => ownedProviderIds.has(ref) && !coveredRefs.has(ref));
    const needsPlan =
      uncoveredOAuthScope || discoveryPluginIds.some((id) => !plannedPluginIds.has(id));
    const discoveryPlan = !needsPlan
      ? undefined
      : await withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
          planRuntimePluginDiscovery({
            config: value.input.config,
            env: value.input.env,
            workspaceDir: value.input.workspaceDir,
            pluginMetadataSnapshot,
            onlyPluginIds: discoveryPluginIds,
          }),
        );
    const runtimePluginIds =
      discoveryPlan?.kind === "runtime" ? [...(discoveryPlan.pluginIds ?? discoveryPluginIds)] : [];
    if (mayNeedOAuthOwner && discoveryScope) {
      const oauthOwners = await withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
        listCatalogOAuthRuntimeOwners({
          providers: discoveryPlan?.providers ?? retainedProviders ?? [],
          providerIds: exactAgentFacts.providerIds,
          discoveryScope,
          registered: registeredPluginIds,
          config: value.sourceConfigForSecrets,
          manifests: pluginMetadataSnapshot.byPluginId,
          authStore,
          resolveProviderAuth: createProviderAuthResolver(
            env,
            authStore,
            config,
            value.sourceConfigForSecrets,
            value.input.workspaceDir,
          ),
        }),
      );
      runtimePluginIds.push(...oauthOwners);
    }
    const listAugmenters = (providerIds: readonly string[]) =>
      listCatalogAugmentPluginIds({ metadata: pluginMetadataSnapshot, config, env, providerIds });
    let augmenters = listAugmenters(discoveryIds);
    if (
      config.models?.mode !== "replace" &&
      augmenters.withoutInput.some((id) => !registeredPluginIds.has(id))
    ) {
      const rootProviders = safeParseJsonRecord(
        await fs.readFile(path.join(agentDir, "models.json"), "utf8").catch(() => ""),
      )?.providers;
      if (isRecord(rootProviders)) {
        augmenters = listAugmenters([...discoveryIds, ...Object.keys(rootProviders)]);
      }
    }
    runtimePluginIds.push(...augmenters.withInput);
    const idleAugmentPluginIds = augmenters.withoutInput.filter(
      (id) => !registeredPluginIds.has(id),
    );
    if (idleAugmentPluginIds.length > 0) {
      const { loadPersistedPluginModelCatalogs } =
        await import("./plugin-model-catalog-execution.js");
      for (const { pluginId } of await loadPersistedPluginModelCatalogs(
        agentDir,
        idleAugmentPluginIds,
        env,
      )) {
        runtimePluginIds.push(pluginId);
      }
    }
    let catalogGeneration = prepared.pluginGeneration;
    // Grow only for newly required owners; retain registrations and recorded load failures.
    if (runtimePluginIds.some((id) => !registeredPluginIds.has(id))) {
      acquiredGeneration = await prepareWorkerGeneration(
        value,
        prepared.config,
        prepared,
        [...new Set([...registeredPluginIds, ...runtimePluginIds])].toSorted(),
      );
      catalogGeneration = acquiredGeneration.pluginGeneration;
      pluginGenerationScope.pluginRegistry = catalogGeneration.pluginRegistry;
    }
    const staticOwner = acquiredGeneration ?? prepared;
    await beginDiscovery();
    const staticProviderIds = new Set([
      ...staticOwner.staticProviderIds,
      ...exactAgentFacts.providerIds
        .map(normalizeProviderId)
        .filter((id) => ownedProviderIds.has(id)),
    ]);
    // Unknown credential identities cannot add static hooks. Retain only requested refs
    // with a plugin owner, including aliases and sibling providers of the same owner.
    // Registry replacement clears the result so retired handles cannot survive.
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
    const source = await prepareAgentCatalogSource(
      exactAgentFacts,
      catalogGeneration,
      "live",
      false,
      {
        authStore,
        refresh: request.refresh,
        providerDiscoveryProviderIds: request.providerIds,
        providerDiscoveryTimeoutMs: PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
      },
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
    for (const model of catalogModels) {
      const provider = normalizeProviderId(model.provider);
      const models = runtimeModels.get(provider) ?? [];
      models.push(model);
      runtimeModels.set(provider, models);
    }
    // Saved catalogs seed the template registry. Every provider this plan saves publishes its
    // live rows, so an accepted empty listing withdraws the saved ones.
    const plannedProviders = source.pluginCatalogs.flatMap(({ contents }) => {
      // A merge with no discoveries reuses the stored catalog, including accepted JSONC.
      // SAFETY: provider keys are read from the same catalog input as the model registry.
      const catalog = parseModelCatalogJson(contents, true) as { providers?: object };
      return Object.keys(catalog.providers ?? {});
    });
    for (const provider of [
      ...(facts.modelCatalog.providerOutcomes ?? []).map((outcome) => outcome.provider),
      ...plannedProviders,
    ].map(normalizeProviderId)) {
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
      snapshot: facts.modelCatalog,
      profileDefaultBindings: captureProfileDefaultBindings(
        [
          ...facts.modelCatalog.entries,
          ...facts.modelCatalog.routeVariants,
          ...(facts.modelCatalog.staticEntries ?? []),
          ...Object.values(facts.modelCatalog.nativeHostRows ?? {}).flat(),
          ...[...runtimeModels.values()].flat(),
          ...facts.configuredRuntimeModels.map(({ model }) => model),
        ].map((model) => model.compat),
        prepared.profileDefaultSources,
      ),
      runtimeModels,
      providerExpiries: source.providerExpiries ?? new Map(),
      refreshedResponseKeys: source.refreshedResponseKeys,
      pluginCatalogs: source.pluginCatalogs,
      configuredRuntimeModels: facts.configuredRuntimeModels,
      credentials: catalogCredentials,
      oauthRefreshProviders: withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
        [
          ...new Set(
            pluginGenerationScope.pluginRegistry.providers.flatMap(({ provider }) =>
              provider.refreshOAuth ? [normalizeProviderId(provider.id)] : [],
            ),
          ),
        ]
          .toSorted()
          .filter((provider) => {
            try {
              const owner = resolveLoadedProviderRuntimePlugin({
                provider,
                config: value.input.config,
                workspaceDir: value.input.workspaceDir,
              });
              return typeof owner?.refreshOAuth === "function" && !owner.isOAuthRefreshConfigured;
            } catch {
              return false;
            }
          }),
      ),
      providerAuthLabels:
        authLabelProviders.length === 0
          ? new Map()
          : withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
              prepareModelCatalogAuthLabels({
                config: value.input.config,
                agentDir: value.input.agentDir,
                authStorePath: displayPath,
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
    if (discoveryPlan) {
      // Publish only after successful discovery/adoption; failed expansion must not
      // make the predecessor skip admission on the next request.
      prepared.plannedPluginIds = new Set([...prepared.plannedPluginIds, ...discoveryPluginIds]);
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

if (parentPort) {
  const data = workerData as PreparedModelCatalogWorkerData;
  if (data.directoryWatchPort) {
    installDirectoryWatchPort(data.directoryWatchPort);
  }
  if (data.databaseEngineSelection) {
    installDatabaseEngineSelection(data.databaseEngineSelection);
  }
  // Evicting another workspace recaptures native ESM graphs that Node cannot unload.
  // Keep each workspace's current context within this inventory-owned worker lifetime.
  const contexts = new Map<
    string | undefined,
    { fingerprint: string; registrationFingerprint: string; prepared: WorkerGeneration }
  >();
  let activeRequest: PreparedModelCatalogWorkerInput | undefined;
  serveWorkerTasks(
    async (input, channel) => {
      if (input === "retire") {
        // Child exit callbacks must run in this isolate before its host terminates it.
        await closeDefaultRetainedNativeWorkerSource();
        return "retired";
      }
      // SAFETY: The typed catalog host is the sole producer of this private task envelope.
      const { request, context, value: requestValue } = input as PreparedModelCatalogWorkerTask;
      let value: PreparedModelCatalogWorkerInput;
      if ("pluginMetadataSnapshot" in requestValue) {
        const captured = requestValue.remoteCatalog;
        // Reuse only the captured source and content revision, including after the parent rotates.
        const remoteCatalog =
          captured &&
          (readRemoteModelCatalogStartupPublication(captured) ??
            Array.from(
              contexts.values(),
              ({ prepared }) => prepared.pluginGeneration.remoteCatalog,
            ).find(
              (catalog) =>
                catalog?.sourceUrl === captured.sourceUrl && catalog.revision === captured.revision,
            ) ??
            ("sharedBytes" in captured
              ? decodeRemoteModelCatalogWorkerBytes(captured.sharedBytes)
              : captured));
        value = { ...requestValue, remoteCatalog };
      } else {
        const retained = contexts.get(context.workspaceDir);
        if (retained?.fingerprint !== context.fingerprint) {
          throw new Error("Prepared model catalog worker context is unavailable");
        }
        const { remoteCatalog, pluginMetadataSnapshot } = retained.prepared.pluginGeneration;
        value = {
          ...requestValue,
          remoteCatalog,
          pluginMetadataSnapshot,
          profileDefaultSources: retained.prepared.profileDefaultSources,
        };
      }
      activeRequest = value;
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
      // The publisher validates this JSON; the private transport only clones its data.
      return withRemoteModelCatalogSnapshot(freezeTrustedJsonSnapshot(value.remoteCatalog), () =>
        withPluginSourceCaptureDirectory(
          data.sourceCaptureDirectory,
          async () => {
            const { result: outcome, receipts: authCredentials } =
              await captureAuthProfileCredentialCommits(async () => {
                const { workspaceDir, fingerprint, registrationFingerprint } = context;
                let previous = contexts.get(workspaceDir);
                const config =
                  previous?.registrationFingerprint === registrationFingerprint
                    ? previous.prepared.config
                    : freezeTrustedJsonSnapshot({
                        // Freeze decoded inputs at admission; a fingerprint cannot protect mutable roots.
                        runtime: value.input.config,
                        source: value.sourceConfigForSecrets,
                      });
                let attempted: WorkerGeneration | undefined;
                let replacing = false;
                try {
                  const work = new AsyncWorkScope();
                  const result = await withWorkerAuthProfileWrites(value.input.env, work, () =>
                    withTemplateInstallSchemaVersionFacts(
                      request.templateInstallSchemaVersions,
                      () =>
                        work.run(() =>
                          runCatalogRequest(
                            value,
                            config,
                            request,
                            work,
                            async () => {
                              if (previous?.fingerprint === fingerprint) {
                                return previous.prepared;
                              }
                              replacing =
                                previous?.registrationFingerprint !== registrationFingerprint;
                              return (attempted = await prepareWorkerGeneration(
                                value,
                                config,
                                replacing ? undefined : previous?.prepared,
                              ));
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
                  );
                  if (attempted && result.status === "ok") {
                    contexts.set(workspaceDir, {
                      fingerprint,
                      registrationFingerprint,
                      prepared: attempted,
                    });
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
      ).finally(() => {
        activeRequest = undefined;
        stopProgress();
      });
    },
    {
      retainedData: () => [
        ...measurePreparedCatalogRetainedData(
          Array.from(contexts.values(), ({ prepared }) => prepared.pluginGeneration),
          activeRequest,
          Array.from(contexts.values()).flatMap(({ prepared }) => [
            prepared.config.runtime,
            prepared.config.source,
          ]),
        ),
        ...getLiveCatalogRetainedData(),
      ],
    },
  );
}
