import { tryResolveConfiguredAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import { validateConfiguredBindings } from "../channels/plugins/configured-binding-registry.js";
import { isGoalWaitEnabled } from "../config/sessions/goal-wait-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { installationRoot } from "../infra/update-immutable-install.js";
import {
  collectConfiguredMemoryEmbeddingStartupProviderOwners,
  collectRegisteredEmbeddingProviderIds,
  collectUnregisteredConfiguredMemoryEmbeddingProviders,
  listAmbientOnlyConfiguredChannelIds,
} from "../plugins/channel-plugin-ids.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { getRegisteredEmbeddingProvider } from "../plugins/embedding-providers.js";
import { extractPluginInstallRecordsFromInstalledPluginIndex } from "../plugins/installed-plugin-index-install-records.js";
import { pluginIndexWriteLeaseOptions } from "../plugins/plugin-lifecycle-lease-identity.js";
import { loadPluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import {
  completePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import { resolveProviderPolicySurfaceForOwner } from "../plugins/provider-public-artifacts.js";
import {
  markPluginRegistryActive,
  withPluginRegistryPreparationScope,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry, PluginRegistryParams } from "../plugins/registry-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { disposePluginRegistryInstances, getActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  getPluginRuntimeLoadContext,
  setPluginRuntimeLoadContext,
} from "../plugins/runtime/load-context.js";
import { resolveGatewayStartupPluginActivationConfig } from "./plugin-activation-runtime-config.js";
import { listGatewayMethods } from "./server-methods-list.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";

type GatewayPluginBootstrapLog = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
  debug: (message: string) => void;
};

/** Best-effort repair runs under the Gateway's existing post-ready maintenance lifetime. */
export async function runGatewayPostReadyStartupMaintenance(params: {
  getConfig: () => OpenClawConfig;
  getPluginRegistry: () => PluginRegistry;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "registrySource">;
  databases: readonly import("./server-startup-session-migration.js").PreparedStartupSessionDatabase[];
  signal: AbortSignal;
  log: Pick<GatewayPluginBootstrapLog, "info" | "warn">;
  startupTrace?: GatewayStartupTrace;
}): Promise<void> {
  const tasks = [
    [
      "plugin-registry",
      async () => {
        if (params.pluginMetadataSnapshot?.registrySource !== "derived") {
          return;
        }
        const [{ withPluginLifecycleLeaseAsync }, { refreshPluginRegistryAfterConfigMutation }] =
          await Promise.all([
            import("../plugins/plugin-lifecycle-lease.js"),
            import("../plugins/registry-refresh.js"),
          ]);
        await withPluginLifecycleLeaseAsync(
          {
            signal: params.signal,
            assertCurrent: () => params.signal.throwIfAborted(),
            processBound: true,
            ...pluginIndexWriteLeaseOptions,
          },
          (lease) =>
            refreshPluginRegistryAfterConfigMutation({
              reason: "source-changed",
              lease,
              invalidateRuntimeCache: false,
              logger: params.log,
            }),
        );
      },
    ],
    [
      "channels",
      async () => {
        const { runChannelPluginStartupMaintenance } =
          await import("../channels/plugins/lifecycle-startup.js");
        params.signal.throwIfAborted();
        await withPluginRuntimeRegistryScope(params.getPluginRegistry(), () =>
          runChannelPluginStartupMaintenance({
            cfg: params.getConfig(),
            env: process.env,
            log: params.log,
          }),
        );
      },
    ],
    [
      "sessions",
      async () => {
        const { runGatewaySessionStartupMaintenance } =
          await import("./server-startup-session-migration.js");
        params.signal.throwIfAborted();
        // The admitted stores are also the set the off -> on switch repair may
        // touch later; record them even while the feature is off so enabling it
        // mid-process needs no restart. Recording a path list is inert work: no
        // timer, no scan and no wake happens while the switch is off.
        const { registerGoalWaitAdmittedStores } =
          await import("../auto-reply/reply/goal-wait-startup.js");
        registerGoalWaitAdmittedStores(
          params.databases.map(({ database }) => ({
            storePath: database.path,
            agentId: database.agentId,
          })),
        );
        await runGatewaySessionStartupMaintenance({
          ...params,
          goalWait: { enabled: isGoalWaitEnabled(params.getConfig()) },
        });
      },
    ],
    [
      // An earlier updater can leave this installation's pnpm launcher pointing at its
      // removed stage while the Gateway runs the new version; heal it without a command.
      "cli-launcher",
      async () => {
        const [{ repairPublishedPnpmLaunchers }, { repairLegacyGitReleaseLauncher }] =
          await Promise.all([
            import("../infra/update-launcher-repair.js"),
            import("../update/repair-launcher.js"),
          ]);
        const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
        params.signal.throwIfAborted();
        if (!root) {
          return;
        }
        const legacyLauncher = await repairLegacyGitReleaseLauncher({ root });
        if (legacyLauncher) {
          params.log.info(
            `Repaired the legacy release launcher ${legacyLauncher}: status checks no longer count as Gateway starts.`,
          );
        }
        const { repaired, failed } = await repairPublishedPnpmLaunchers({ root });
        for (const repair of repaired) {
          params.log.info(
            `Repaired the openclaw launcher ${repair.file}: it still pointed at the removed update stage ${repair.stage}.`,
          );
        }
        for (const { file, error } of failed) {
          params.log.warn(
            `The openclaw launcher ${file} still points at a removed update stage and could not be repaired: ${formatErrorMessageWithCode(error)}. Recreate it with pnpm add -g --allow-build=openclaw openclaw@<installed-version>.`,
          );
        }
      },
    ],
    [
      "pairing",
      async () => {
        const { listLegacyPairingStoreFiles } = await import("../infra/pairing-files.js");
        params.signal.throwIfAborted();
        const files = await listLegacyPairingStoreFiles();
        if (files.length > 0) {
          params.log.warn(
            `Legacy pairing stores require repair: ${files.join(", ")}. Stop the Gateway and run openclaw doctor --fix.`,
          );
        }
      },
    ],
  ] as const;
  await Promise.all(
    tasks.map(async ([name, run]) => {
      try {
        params.signal.throwIfAborted();
        await measureStartup(params.startupTrace, `startup.maintenance.${name}`, run);
      } catch (error) {
        if (!params.signal.aborted) {
          params.log.warn(
            `Gateway post-ready ${name} maintenance failed: ${formatErrorMessageWithCode(error)}`,
          );
        }
      }
    }),
  );
}

/** Builds plugin startup state and gateway method lists before the server binds. */
export async function prepareGatewayPluginBootstrap(params: {
  cfgAtStart: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  workerProviderIds?: readonly string[];
  minimalTestGateway: boolean;
  log: GatewayPluginBootstrapLog;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
}) {
  const activationSourceConfig = params.activationSourceConfig ?? params.cfgAtStart;

  // Activation uses the pre-runtime source so auto-enable policy cannot be skewed by
  // defaults injected while loading runtime config; runtime-only plugin config still merges in.
  const gatewayPluginConfig = params.minimalTestGateway
    ? params.cfgAtStart
    : resolveGatewayStartupPluginActivationConfig({
        runtimeConfig: params.cfgAtStart,
        activationSourceConfig,
        env: process.env,
        ...(params.pluginMetadataSnapshot?.manifestRegistry
          ? { manifestRegistry: params.pluginMetadataSnapshot.manifestRegistry }
          : {}),
        discovery: params.pluginMetadataSnapshot?.discovery,
        ambientEnvTriggers: params.ambientEnvTriggers,
      });
  const pluginsGloballyDisabled = gatewayPluginConfig.plugins?.enabled === false;
  const pluginWorkspaceDir = tryResolveConfiguredAgentWorkspaceDir(gatewayPluginConfig);
  const defaultWorkspaceDir = pluginWorkspaceDir ?? resolveDefaultAgentWorkspaceDir();
  const pluginLookUpTable =
    params.minimalTestGateway || pluginsGloballyDisabled
      ? undefined
      : loadPluginLookUpTable({
          config: gatewayPluginConfig,
          workspaceDir: pluginWorkspaceDir,
          env: process.env,
          activationSourceConfig,
          metadataSnapshot: params.pluginMetadataSnapshot,
          workerProviderIds: params.workerProviderIds ?? [],
          ambientEnvTriggers: params.ambientEnvTriggers,
        });
  // Startup logging and lifecycle publication consume the process-stable metadata snapshot.
  // Minimal gateways skip runtime lookup-table construction, not metadata ownership.
  const pluginManifestRecords =
    pluginLookUpTable?.manifestRegistry.plugins ??
    params.pluginMetadataSnapshot?.manifestRegistry.plugins ??
    [];
  const startupPluginIds = [...(pluginLookUpTable?.startup.pluginIds ?? [])];
  const ambientAutostartSuppressedChannelIds =
    params.ambientEnvTriggers === "suppress"
      ? new Set(
          listAmbientOnlyConfiguredChannelIds({
            config: params.cfgAtStart,
            activationSourceConfig,
            env: process.env,
            includePersistedAuthState: false,
            manifestRecords: pluginManifestRecords,
          }),
        )
      : new Set<string>();

  const installRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  // Advertisement uses only packaging markers and layout shape, never adoption records.
  let externallyManaged = Boolean(await readInstallOwner(installRoot));
  if (!externallyManaged && installRoot) {
    try {
      externallyManaged = Boolean(await installationRoot(installRoot));
    } catch (error) {
      params.log.warn(
        `Gateway update ownership inspection failed: ${formatErrorMessageWithCode(error)}`,
      );
    }
  }
  const baseMethods = listGatewayMethods().filter(
    (method) => method !== "update.run" || !externallyManaged,
  );
  // Core requests need a live local registry without displacing another Gateway's plugins.
  const emptyPluginRegistry = createEmptyPluginRegistry();
  markPluginRegistryActive(emptyPluginRegistry);
  const pluginRegistry =
    params.minimalTestGateway && !pluginsGloballyDisabled
      ? (getActivePluginRegistry() ?? emptyPluginRegistry)
      : emptyPluginRegistry;
  const metadataSnapshot =
    getGatewayPluginMetadataSnapshot() ??
    completePluginMetadataSnapshot({
      snapshot: pluginLookUpTable ?? params.pluginMetadataSnapshot,
      config: activationSourceConfig,
      env: process.env,
      workspaceDir: defaultWorkspaceDir,
    });
  // Requests can reach this registry before runtime attachment (or without it).
  // Carry the complete boot generation so cold capabilities never rediscover source plugins.
  setPluginRuntimeLoadContext(pluginRegistry, {
    rawConfig: params.cfgAtStart,
    config: gatewayPluginConfig,
    activationSourceConfig,
    autoEnabledReasons: {},
    workspaceDir: pluginWorkspaceDir,
    env: process.env,
    logger: params.log,
    metadataSnapshot,
    manifestRegistry: metadataSnapshot?.manifestRegistry,
    installRecords: metadataSnapshot
      ? extractPluginInstallRecordsFromInstalledPluginIndex(metadataSnapshot.index)
      : undefined,
    preferBuiltPluginArtifacts: true,
  });

  return {
    gatewayPluginConfigAtStart: gatewayPluginConfig,
    defaultWorkspaceDir,
    pluginWorkspaceDir,
    startupPluginIds,
    pluginManifestRecords,
    pluginMetadataSnapshot: metadataSnapshot,
    pluginLookUpTable,
    baseMethods,
    pluginRegistry,
    baseGatewayMethods: baseMethods,
    ambientAutostartSuppressedChannelIds,
  };
}

/**
 * Warn when `memory.search.provider` selects a memory embedding provider
 * that no loaded plugin registered. Without the owning plugin, `active-memory`
 * cannot embed and silently falls back to keyword/FTS-only recall.
 */
export function warnUnregisteredConfiguredMemoryEmbeddingProviders(params: {
  config: OpenClawConfig;
  pluginRegistry: Partial<Pick<PluginRegistry, "embeddingProviders">>;
  log: Pick<GatewayPluginBootstrapLog, "warn">;
}): void {
  const unregistered = collectUnregisteredConfiguredMemoryEmbeddingProviders({
    config: params.config,
    registeredProviderIds: collectRegisteredEmbeddingProviderIds(params.pluginRegistry),
  });
  for (const provider of unregistered) {
    const path = `memory.search.${provider.source}`;
    params.log.warn(
      `${path}="${provider.configuredId}" is configured, but no loaded plugin registered a memory embedding provider that can serve "${provider.configuredId}". Semantic memory recall will fall back to keyword/FTS-only search. Check that the plugin that provides "${provider.configuredId}" is installed and enabled.`,
    );
  }
}

async function warnConfiguredMemoryEmbeddingProviderSetup(params: {
  config: OpenClawConfig;
  pluginRegistry: PluginRegistry;
  pluginLookUpTable?: ReturnType<typeof loadPluginLookUpTable>;
  log: Pick<GatewayPluginBootstrapLog, "warn">;
}): Promise<void> {
  const manifestRegistry = getPluginRuntimeLoadContext(params.pluginRegistry)?.manifestRegistry ??
    params.pluginLookUpTable?.manifestRegistry ?? { plugins: [] };
  await Promise.all(
    collectConfiguredMemoryEmbeddingStartupProviderOwners(params.config).flatMap((provider) => {
      const registered = [...provider.ownerIds]
        .map((ownerId) => getRegisteredEmbeddingProvider(ownerId))
        .find((entry) => entry !== undefined);
      const owner = manifestRegistry.plugins.find(
        (plugin) => plugin.id === registered?.ownerPluginId,
      );
      if (provider.agentIds.size === 0 || !owner) {
        return [];
      }
      let policy: ReturnType<typeof resolveProviderPolicySurfaceForOwner>;
      try {
        policy = resolveProviderPolicySurfaceForOwner(owner);
      } catch (error) {
        params.log.warn(
          `Memory embedding provider "${provider.configuredId}" setup could not be checked (${String(error)}). Run "openclaw doctor" to retry.`,
        );
        return [];
      }
      const inspectSetup = policy?.inspectEmbeddingProviderSetup;
      if (!inspectSetup) {
        return [];
      }
      return [...provider.agentIds].map(async (agentId) => {
        try {
          const setup = await inspectSetup({
            config: params.config,
            env: process.env,
            agentId,
            provider: provider.configuredId,
          });
          if (setup) {
            params.log.warn(
              `Agent "${agentId}": semantic memory recall is degraded (${provider.source}="${provider.configuredId}"). ${setup.reason}${setup.fixHint ? ` ${setup.fixHint}` : ""}`,
            );
          }
        } catch (error) {
          params.log.warn(
            `Agent "${agentId}": memory embedding setup could not be checked (${String(error)}). Run "openclaw doctor" to retry.`,
          );
        }
      });
    }),
  );
}

/** Loads startup plugin runtimes after the gateway listener binds. */
export async function loadGatewayStartupPluginRuntime(params: {
  cfg: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir?: string;
  log: GatewayPluginBootstrapLog;
  baseMethods: string[];
  coreGatewayMethodNames?: readonly string[];
  hostServices?: PluginRegistryParams["hostServices"];
  startupPluginIds: string[];
  pluginLookUpTable?: ReturnType<typeof loadPluginLookUpTable>;
  startupTrace?: Pick<GatewayStartupTrace, "detail">;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
  resolveGatewayContext?: GatewayContextResolver;
  signal?: AbortSignal;
}) {
  const { confirmPluginStateMigrationReadiness } =
    await import("../plugins/plugin-state-migration-readiness.js");
  try {
    await confirmPluginStateMigrationReadiness({
      config: params.activationSourceConfig ?? params.cfg,
      env: process.env,
      signal: params.signal ?? new AbortController().signal,
      warn: (message) => params.log.warn(message),
    });
  } catch (error) {
    params.log.warn(`Plugin data/settings readiness could not be confirmed: ${String(error)}`);
  }
  // Keep server-plugin-bootstrap behind one lazy boundary; startup config tests can exercise
  // planning without importing plugin package runtimes.
  const beforeBootstrapImport = performance.now();
  const { prepareGatewayPluginLoad } = await import("./server-plugin-bootstrap.js");
  params.startupTrace?.detail("plugins.gateway-bootstrap-import", [
    ["durationMs", performance.now() - beforeBootstrapImport],
  ]);
  const loaded = await prepareGatewayPluginLoad({
    loadIntent: "startup",
    cfg: params.cfg,
    activationSourceConfig: params.activationSourceConfig,
    workspaceDir: params.workspaceDir,
    log: params.log,
    coreGatewayMethodNames: params.coreGatewayMethodNames ?? params.baseMethods,
    baseMethods: params.baseMethods,
    ...(params.hostServices !== undefined && {
      hostServices: params.hostServices,
    }),
    pluginIds: params.startupPluginIds,
    pluginLookUpTable: params.pluginLookUpTable,
    channelPluginLoadIntent: "full",
    startupTrace: params.startupTrace,
    ambientEnvTriggers: params.ambientEnvTriggers,
    ...(params.resolveGatewayContext
      ? { resolveGatewayContext: params.resolveGatewayContext }
      : {}),
  });
  try {
    withPluginRegistryPreparationScope(loaded.pluginRegistry, () =>
      withPluginRuntimeRegistryScope(loaded.pluginRegistry, () =>
        validateConfiguredBindings(loaded.resolvedConfig),
      ),
    );
    warnUnregisteredConfiguredMemoryEmbeddingProviders({
      config: loaded.resolvedConfig,
      pluginRegistry: loaded.pluginRegistry,
      log: params.log,
    });
    // Setup diagnostics may be asynchronous; a stalled provider must not hold startup.
    void withPluginRuntimeRegistryScope(loaded.pluginRegistry, () =>
      warnConfiguredMemoryEmbeddingProviderSetup({
        config: loaded.resolvedConfig,
        pluginRegistry: loaded.pluginRegistry,
        pluginLookUpTable: params.pluginLookUpTable,
        log: params.log,
      }),
    ).catch((error: unknown) => {
      params.log.warn(`Memory embedding setup checks failed: ${String(error)}`);
    });
    return loaded;
  } catch (error) {
    loaded.retireGatewayRuntimeBindings();
    await disposePluginRegistryInstances(loaded.pluginRegistry).catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], "Startup plugin candidate cleanup failed", {
        cause: error,
      });
    });
    throw error;
  }
}
