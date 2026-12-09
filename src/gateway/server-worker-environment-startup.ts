import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { getRuntimeConfig } from "../config/config.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import { getPairedDevice } from "../infra/device-pairing.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { WorkerExecutionMode, WorkerProfile } from "../plugins/types.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import {
  getActiveSecretsRuntimeConfigSnapshot,
  getActiveSecretsRuntimeEnvState,
} from "../secrets/runtime-state.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { resolveRuntimeServiceBuildId } from "../version.js";
import { configuredDefaultRepository } from "./configured-default-repository.js";
import type { NodeDesktopStreamBroker } from "./desktop/node-stream-broker.js";
import type { DesktopSessionRegistry } from "./desktop/session-registry.js";
import {
  waitForNodeWorkerSupervisor,
  type NodeWorkerSupervisorTransport,
} from "./node-registry-private.js";
import { scheduleGatewayIdleTask, type GatewayIdleTaskHandle } from "./server-idle-task.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./server-methods/types.js";
import { createWorkerRuntimeInstallProgressPublisher } from "./server-worker-runtime-install-progress.js";
import { retryGatewayWorkerStartupRecovery } from "./server-worker-startup-recovery.js";
import type { ArtifactTransferHttpCallback } from "./worker-environments/artifact-transfer-http.js";
import type { WorkerBundleProducer, WorkerNpmArtifact } from "./worker-environments/bundle.js";
import {
  bindDeviceWorkerAvailability,
  bindDeviceWorkerReconciliation,
  createDeviceWorkerRuntime,
  DEVICE_WORKER_PROVIDER_ID,
} from "./worker-environments/device-provider.js";
import type { WorkerLiveEventReceiver } from "./worker-environments/live-events.js";
import type { NodeBootstrapTarget } from "./worker-environments/node-bootstrap-artifact-contract.js";
import type { createNodeBootstrapArtifactProvider } from "./worker-environments/node-bootstrap-artifact.js";
import { createWorkerNodeEnrollmentManager } from "./worker-environments/node-enrollment.js";
import { nodeWorkerGatewayNamespace as resolveNodeWorkerGatewayNamespace } from "./worker-environments/node-worker-gateway-namespace.js";
import type { NodeWorkerWorkspaceBindingResolver } from "./worker-environments/node-worker-tunnel.js";
import type { NodeWorkerBundleRetention } from "./worker-environments/node-workspace-retain-coordinator.js";
import type { NodeWorkspaceTransferHttpCallback } from "./worker-environments/node-workspace-transfer-http-contract.js";
import type { coordinateWorkerPlacementDispatch } from "./worker-environments/placement-dispatch-coordinator.js";
import {
  createWorkerPlacementRuntimeInstallReader,
  type WorkerPlacementRuntimeInstallReader,
} from "./worker-environments/placement-projector.js";
import { resolveDefaultWorkerPlacementExecutionMode } from "./worker-environments/placement-session-runtime.js";
import {
  readPreparedPoolPresenceDemand,
  writePreparedPoolPresenceDemand,
} from "./worker-environments/prepared-pool-presence-worker.js";
import type { WorkerPlacementDispatchContract } from "./worker-environments/service-contract.js";
import {
  readWorkerProfileSelection,
  requireInstall,
  requireWorkerProfile,
} from "./worker-environments/service-validation.js";
import type { WorkerEnvironmentService } from "./worker-environments/service.js";
import type { WorkerEnvironmentServiceOptions } from "./worker-environments/service.types.js";
import { listRetainedWorkerBundleHashes } from "./worker-environments/worker-bundle-retention.js";

type WorkerEnvironmentLogger = {
  child: (name: string) => { info: (message: string) => void; warn: (message: string) => void };
};

export type GatewayWorkerEnvironmentStartupState = Awaited<
  ReturnType<typeof loadGatewayWorkerEnvironmentStartupState>
>;

export type GatewayWorkerEnvironmentRuntime = {
  workerEnvironmentService?: WorkerEnvironmentService;
  workerLiveEvents?: WorkerLiveEventReceiver;
  nodeWorkerGatewayNamespace?: string;
  nodeWorkerBundleRetention?: NodeWorkerBundleRetention;
  runtimeInstall?: WorkerPlacementRuntimeInstallReader;
  bindWorkerSessionDispatch?: (
    dispatch: WorkerPlacementDispatchContract["dispatch"],
    waitForInitialPlacement: ReturnType<
      typeof coordinateWorkerPlacementDispatch
    >["waitForInitialPlacement"],
  ) => void;
  bindDeviceNodeControl?: (transport: NodeWorkerSupervisorTransport) => void;
  bindWorkerNodeDesktopControl?: (transport: NodeWorkerSupervisorTransport) => void;
  bindNodeWorkspaceBindingResolver?: (resolver: NodeWorkerWorkspaceBindingResolver) => void;
  handleNodeWorkerBundleTransferRequest?: ArtifactTransferHttpCallback;
  handleWorkerBootstrapArtifactTransferRequest?: ArtifactTransferHttpCallback;
  handleNodeWorkspaceTransferRequest?: NodeWorkspaceTransferHttpCallback;
};

const loadWorkerEnvironmentRuntimeModule = createLazyRuntimeModule(
  () => import("./worker-environments/runtime.js"),
);
const loadWorkerSessionToolExecutorModule = createLazyRuntimeModule(
  () => import("./worker-environments/worker-session-tool-executor.js"),
);

export async function loadGatewayWorkerEnvironmentStartupState() {
  const [{ createWorkerEnvironmentStore }, { createWorkerSessionPlacementStore }] =
    await Promise.all([
      import("./worker-environments/store.js"),
      import("./worker-environments/placement-store.js"),
    ]);
  const store = await createWorkerEnvironmentStore();
  const placementStore = createWorkerSessionPlacementStore();
  const records = store.listForDisplay().environments;
  const durableProviderIds = uniqueStrings(
    records.flatMap((record) =>
      record.state === "destroyed" || record.state === "failed" || record.state === "orphaned"
        ? []
        : record.providerId === DEVICE_WORKER_PROVIDER_ID
          ? []
          : [record.providerId],
    ),
  );
  const listDurableProviderIds = () =>
    uniqueStrings(
      store
        .listForReconcile()
        .filter((record) => record.providerId !== DEVICE_WORKER_PROVIDER_ID)
        .map((record) => record.providerId),
    );
  return {
    durableProviderIds,
    listDurableProviderIds,
    store,
    placementStore,
  };
}

export async function createGatewayWorkerEnvironmentRuntime(params: {
  scheduler: GatewayScheduler;
  getPluginRegistry: () => PluginRegistry;
  getPortalRuntime: () => Pick<GatewayRequestContext, "portalService" | "broadcast"> | undefined;
  resolveGatewayContext: GatewayContextResolver;
  desktopSessionRegistry: DesktopSessionRegistry;
  nodeDesktopStreamBroker?: NodeDesktopStreamBroker;
  startup: GatewayWorkerEnvironmentStartupState;
  log: WorkerEnvironmentLogger;
}): Promise<GatewayWorkerEnvironmentRuntime> {
  const deviceRuntime = createDeviceWorkerRuntime({ getPairedDevice });
  const [
    { createWorkerEnvironmentService },
    { createWorkerLiveEventReceiver },
    { createWorkerSessionPlacementGate },
    { createWorkerTranscriptCommitter },
    { createWorkerTunnelManager },
    { createNodeWorkerTunnelManager },
    { createNodeWorkerPreparedWorkspaceTransport },
    { createGatewayNodeWorkerBundleInstaller },
    { createNodeWorkerBundleTransferService },
    { createArtifactTransferHttpCallback },
    { createNodeWorkspaceTransferService },
    { createNodeWorkspaceTransferHttpCallback },
    { createWorkerNodeDesktopCarrier },
    { createWorkerNodePortalCarrier },
    { createWorkerComputerService },
    { resolveWorkerProvider },
    { maintainConfiguredWorkerProviders },
    { createWorkerBootstrapArtifactTransferService },
  ] = await Promise.all([
    import("./worker-environments/service.js"),
    import("./worker-environments/live-events.js"),
    import("./worker-environments/placement-worker-gate.js"),
    import("./worker-environments/transcript-commit.js"),
    import("./worker-environments/tunnel.js"),
    import("./worker-environments/node-worker-tunnel.js"),
    import("./worker-environments/node-worker-prepared-workspace-transport.js"),
    import("./worker-environments/node-worker-bundle-installer.js"),
    import("./worker-environments/node-worker-bundle-transfer-service.js"),
    import("./worker-environments/artifact-transfer-http.js"),
    import("./worker-environments/node-workspace-transfer-service.js"),
    import("./worker-environments/node-workspace-transfer-http.js"),
    import("./worker-environments/node-desktop-carrier.js"),
    import("./worker-environments/portal-node-carrier.js"),
    import("./worker-environments/computer-service.js"),
    import("../plugins/worker-provider-registry.js"),
    import("../plugins/worker-provider-maintenance.js"),
    import("./worker-environments/worker-bootstrap-artifact-transfer-service.js"),
  ]);
  // The Gateway state-directory lock proves that executors from the previous
  // process are gone. Resolve their ambiguous effects before placement
  // reconciliation attempts to release the owning worker claims.
  const workerEnvironmentLog = params.log.child("worker-environments");
  await retryGatewayWorkerStartupRecovery({
    operation: "placementTools.recover",
    run: () => params.startup.placementStore.recoverWorkerSessionToolOperationsAfterRestart(),
    warn: (message) => workerEnvironmentLog.warn(message),
  });
  // A crashed gateway can leak local turn claims; drop them before workers re-admit turns.
  await retryGatewayWorkerStartupRecovery({
    operation: "workerPlacements.clearLocalTurnClaims",
    run: () => params.startup.placementStore.clearLocalTurnClaimsAfterRestartAsync(),
    warn: (message) => workerEnvironmentLog.warn(message),
  });
  const placementGate = createWorkerSessionPlacementGate(params.startup.placementStore, {
    // Claims loaded before this Gateway acquired the state lock remain usable only by
    // workspace recovery. Worker authority is minted from claims created in this lifecycle.
    recoveryPlacements: await params.startup.placementStore.listAsync(),
  });
  const listRetainedBundleHashes = async () =>
    listRetainedWorkerBundleHashes({
      environments: params.startup.store.list(),
      placements: await params.startup.placementStore.listAsync(),
    });
  let workerBundleProducer: WorkerBundleProducer | undefined;
  let workerNpmArtifact: Promise<WorkerNpmArtifact> | undefined;
  const prepareInstallation = async (install: "bundle" | "npm", signal?: AbortSignal) => {
    const [workerRuntime, { WORKER_PROTOCOL_FEATURES }] = await Promise.all([
      loadWorkerEnvironmentRuntimeModule(),
      import("../../packages/gateway-protocol/src/schema/worker-admission.js"),
    ]);
    signal?.throwIfAborted();
    const producer = (workerBundleProducer ??= workerRuntime.createWorkerBundleProducer({
      protocolFeatures: WORKER_PROTOCOL_FEATURES,
      onCacheCleanupError: (error) => {
        workerEnvironmentLog.warn(`Worker bundle cache cleanup failed: ${String(error)}`);
      },
    }));
    const bundle = await producer.prepare();
    await producer.prune(listRetainedBundleHashes);
    signal?.throwIfAborted();
    if (install === "bundle") {
      return bundle;
    }
    workerNpmArtifact ??= workerRuntime
      .resolveWorkerNpmInstallationArtifact({ bundle })
      .catch((error: unknown) => {
        workerNpmArtifact = undefined;
        throw error;
      });
    return await workerNpmArtifact;
  };
  const workerLiveEvents = createWorkerLiveEventReceiver();
  const workerTunnelManager = createWorkerTunnelManager({
    desktopSessionRegistry: params.desktopSessionRegistry,
  });
  const notifyPortalChange = () => {
    const runtime = params.getPortalRuntime();
    const service = runtime?.portalService;
    if (!service) {
      return;
    }
    runtime.broadcast(
      "portal.changed",
      {
        portals: service.list().map(({ tokenQuery: _tokenQuery, url: _url, ...portal }) => portal),
      },
      { dropIfSlow: true },
    );
  };
  const workerNodeDesktopStreamBroker = params.nodeDesktopStreamBroker;
  const workerNodePortalCarrier = createWorkerNodePortalCarrier({ store: params.startup.store });
  const workerNodeDesktopCarrier = workerNodeDesktopStreamBroker
    ? createWorkerNodeDesktopCarrier({
        store: params.startup.store,
        desktopRegistry: params.desktopSessionRegistry,
      })
    : undefined;
  const nodeWorkerBundleTransfer = createNodeWorkerBundleTransferService();
  const nodeBootstrapTransfer = createWorkerBootstrapArtifactTransferService();
  const bootstrapProducers = new Map<
    `${WorkerExecutionMode}:${"bundle" | "npm"}`,
    {
      registry?: ReturnType<typeof params.getPluginRegistry>;
      metadata?: ReturnType<typeof getGatewayPluginMetadataSnapshot>;
      producer: ReturnType<typeof createNodeBootstrapArtifactProvider>;
    }
  >();
  let artifactWarmup: GatewayIdleTaskHandle | undefined;
  const retiringBootstrapProducers = new Set<Promise<void>>();
  const retireBootstrapProducer = (
    producer: ReturnType<typeof createNodeBootstrapArtifactProvider>,
  ) => {
    const retirement = producer
      .close()
      .catch((error: unknown) => {
        workerEnvironmentLog.warn(`Cloud node artifact cleanup failed: ${String(error)}`);
      })
      .finally(() => retiringBootstrapProducers.delete(retirement));
    retiringBootstrapProducers.add(retirement);
  };
  const nodeWorkspaceTransfer = createNodeWorkspaceTransferService({
    getOwner: (environmentId) => params.startup.store.getTransferOwner(environmentId),
  });
  await nodeWorkspaceTransfer.initialize();
  // Permanent credential revocation fences every in-flight workspace transfer for the
  // owner immediately. Rotation-style revocations (device reconcile re-mints) do not
  // notify, so routine reconcile never tears down healthy transfer contexts.
  params.startup.store.onCredentialRevoked((environmentId) => {
    nodeWorkspaceTransfer.fenceEnvironment(environmentId);
  });
  const gatewayDeviceId = (await loadOrCreateProcessDeviceIdentityAsync()).deviceId;
  const nodeWorkerGatewayNamespace = resolveNodeWorkerGatewayNamespace(gatewayDeviceId);
  const nodeWorkerTunnelManager = createNodeWorkerTunnelManager({
    gatewayDeviceId,
    getEnvironment: (environmentId) => params.startup.store.get(environmentId),
    listEnvironments: () => params.startup.store.list(),
    getTransport: () => deviceRuntime.getNodeTransport(),
    launchNodeWorker: async (request) => await deviceRuntime.launchNodeWorker(request),
    validateWorkerTurn: (binding) => placementGate.validateWorkerTurn(binding),
    workspaceTransfer: nodeWorkspaceTransfer,
  });
  const isEnvironmentOwnedNode = (nodeId: string) =>
    params.startup.store.hasNodeEnrollmentOwner(nodeId);
  const installProgress = createWorkerRuntimeInstallProgressPublisher({
    environments: params.startup.store,
    placements: params.startup.placementStore,
    readInstall: (nodeId) => nodeWorkerBundleInstaller.readInstall(nodeId),
    warn: (message) => workerEnvironmentLog.warn(message),
  });
  const nodeWorkerBundleInstaller = createGatewayNodeWorkerBundleInstaller({
    gatewayNamespace: nodeWorkerGatewayNamespace,
    getTransport: () => deviceRuntime.getNodeTransport(),
    transfer: nodeWorkerBundleTransfer,
    log: workerEnvironmentLog,
    onObservationChange: installProgress.changed,
  });
  const currentWorkerBundleArtifact = async () => {
    const artifact = await prepareInstallation("bundle");
    if (artifact.install !== "bundle") {
      throw new Error("Node worker retention requires a bundle artifact");
    }
    return artifact;
  };
  const checkNodeArtifactTarget = async (
    profileSnapshot: WorkerProfile,
    signal?: AbortSignal,
    target?: NodeBootstrapTarget,
  ) => {
    if (requireInstall({ profileSnapshot }) !== "bundle" || !target) {
      return;
    }
    signal?.throwIfAborted();
    const packageRoot = resolveOpenClawPackageRootSync({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: process.cwd(),
    });
    if (!packageRoot) {
      throw new Error(
        "Cloud node bootstrap requires the running build and plugin inventory; build OpenClaw and restart the Gateway",
      );
    }
    const [{ collectNodeBootstrapDependencyTargets }, { readPackageManifest }] = await Promise.all([
      import("./worker-environments/node-bootstrap-dependencies.js"),
      import("./worker-environments/node-bootstrap-package.js"),
    ]);
    const platforms = await collectNodeBootstrapDependencyTargets(
      packageRoot,
      await readPackageManifest(packageRoot),
    );
    signal?.throwIfAborted();
    if (
      !platforms.some(
        ({ platform, arch }) =>
          platform === target.platform && (target.arch === undefined || arch === target.arch),
      )
    ) {
      const label = target.arch ? `${target.platform}/${target.arch}` : target.platform;
      throw new Error(
        `Cloud worker runtime has no prepared dependencies for ${label}; prepare the matching runtime on the Gateway before provisioning`,
      );
    }
  };
  const prepareNodeArtifact = async (profileSnapshot: WorkerProfile, signal?: AbortSignal) => {
    const mode = profileSnapshot.executionMode === "remote-exec" ? "remote-exec" : "worker-turn";
    const install = requireInstall({ profileSnapshot });
    const artifactKey = `${mode}:${install}` as const;
    let registry = params.getPluginRegistry();
    let metadata = getGatewayPluginMetadataSnapshot();
    let generation = bootstrapProducers.get(artifactKey);
    // Only remote-exec node runtimes contain plugins. Core worker-turn bytes
    // belong to this running build, independent of plugin registry refreshes.
    if (
      !generation ||
      (mode === "remote-exec" &&
        (generation.registry !== registry || generation.metadata !== metadata))
    ) {
      const [{ createNodeBootstrapArtifactProvider }, { resolveNodeBootstrapPlugins }] =
        await Promise.all([
          import("./worker-environments/node-bootstrap-artifact.js"),
          import("./worker-environments/node-bootstrap-plugins.js"),
        ]);
      signal?.throwIfAborted();
      registry = params.getPluginRegistry();
      metadata = getGatewayPluginMetadataSnapshot();
      generation = bootstrapProducers.get(artifactKey);
      if (
        !generation ||
        (mode === "remote-exec" &&
          (generation.registry !== registry || generation.metadata !== metadata))
      ) {
        const packageRoot = resolveOpenClawPackageRootSync({
          moduleUrl: import.meta.url,
          argv1: process.argv[1],
          cwd: process.cwd(),
        });
        const runningBuildId = resolveRuntimeServiceBuildId();
        if (!metadata || !packageRoot || !runningBuildId) {
          throw new Error(
            "Cloud node bootstrap requires the running build and plugin inventory; build OpenClaw and restart the Gateway",
          );
        }
        const producer = createNodeBootstrapArtifactProvider({
          packageRoot,
          runningBuildId,
          install,
          plugins: resolveNodeBootstrapPlugins({
            registry,
            metadata,
            executionMode: mode,
          }),
        });
        // Plugin-bearing runtimes refresh on reload; overlapping enrollment may retry after retirement.
        if (generation) {
          retireBootstrapProducer(generation.producer);
        }
        generation = {
          ...(mode === "remote-exec" ? { registry, metadata } : {}),
          producer,
        };
        bootstrapProducers.set(artifactKey, generation);
      }
    }
    return generation.producer.prepare(signal);
  };
  const nodeWorkerBundleRetention: NodeWorkerBundleRetention = {
    isEnvironmentOwnedNode,
    currentBuild: currentWorkerBundleArtifact,
    prefetch: async (node, signal, assertCurrent) => {
      const artifact = await currentWorkerBundleArtifact();
      assertCurrent();
      await nodeWorkerBundleInstaller({
        deviceId: node.nodeId,
        artifact,
        reason: "prefetch",
        signal,
        assertCurrent,
      });
    },
  };
  const nodeEnrollment = createWorkerNodeEnrollmentManager({
    store: params.startup.store,
    getConfig: getRuntimeConfig,
    getLocalTlsFingerprint: () => params.resolveGatewayContext()?.gatewayTlsFingerprint,
    resolveAvailability: deviceRuntime.resolveAvailability,
    transfer: nodeBootstrapTransfer,
    prepareArtifact: async (record, signal) => prepareNodeArtifact(record.profileSnapshot, signal),
  });
  let createGatewayTools: NonNullable<
    WorkerEnvironmentServiceOptions["createGatewayTools"]
  > = async () => {
    throw new Error("Worker session tools are unavailable");
  };
  let dispatchChild: WorkerPlacementDispatchContract["dispatch"] = async () => {
    throw new Error("Worker session dispatch is unavailable");
  };
  let waitForInitialPlacement: ReturnType<
    typeof coordinateWorkerPlacementDispatch
  >["waitForInitialPlacement"] = async () => {
    throw new Error("Worker session dispatch is unavailable");
  };
  const computers = createWorkerComputerService({
    store: params.startup.store,
    placements: params.startup.placementStore,
    resolveGatewayContext: params.resolveGatewayContext,
    getNodeTransport: () => deviceRuntime.getNodeTransport(),
    cleanupSignal: nodeWorkerTunnelManager.cleanupSignal,
    desktopRegistry: params.desktopSessionRegistry,
    warn: (message) => workerEnvironmentLog.warn(message),
  });
  const preparedWorkspaces = createNodeWorkerPreparedWorkspaceTransport({
    store: params.startup.store,
    placementStore: params.startup.placementStore,
    getNodeTransport: () => deviceRuntime.getNodeTransport(),
    gatewayNamespace: nodeWorkerGatewayNamespace,
    workspaceTransfer: nodeWorkspaceTransfer,
  });
  const workerEnvironmentService = createWorkerEnvironmentService({
    resolveGatewayContext: params.resolveGatewayContext,
    waitForRetainedNode: async (nodeId, options) => {
      const context = params.resolveGatewayContext();
      if (!context) {
        throw new Error("Worker node registry is unavailable");
      }
      await waitForNodeWorkerSupervisor(context.nodeRegistry, nodeId, options);
    },
    scheduler: params.scheduler,
    projectNamespace: nodeWorkerGatewayNamespace,
    prepareComputer: computers.prepare,
    prepareAttachedComputer: computers.prepareAttached,
    executeComputer: computers.execute,
    closeComputers: computers.close,
    closeEnvironmentComputers: computers.closeEnvironment,
    hasAttachedEnvironmentActivity: (environmentId, ownerEpoch) =>
      params.desktopSessionRegistry.hasActivity(environmentId, ownerEpoch),
    store: params.startup.store,
    getConfig: getRuntimeConfig,
    resolveHumanPresenceDemand: () => {
      const config = getRuntimeConfig();
      const repository = configuredDefaultRepository(config);
      if (!repository?.profileId) {
        return undefined;
      }
      const agentId = resolveDefaultAgentId(config);
      const executionMode = resolveDefaultWorkerPlacementExecutionMode({ cfg: config, agentId });
      if (!executionMode) {
        return undefined;
      }
      return {
        profileId: repository.profileId,
        executionMode,
        repository: {
          agentId,
          url: repository.url,
          ...(repository.ref ? { ref: repository.ref } : {}),
        },
      };
    },
    presenceDemandStore: {
      read: readPreparedPoolPresenceDemand,
      write: writePreparedPoolPresenceDemand,
    },
    maintainProviders: (signal) =>
      maintainConfiguredWorkerProviders({
        getRegistry: params.getPluginRegistry,
        getConfig: getRuntimeConfig,
        signal,
        collectPreparedRepositorySnapshots: async (...args) => {
          const { collectPreparedRepositorySnapshots } =
            await import("./worker-environments/prepared-repository-checkpoint.js");
          await collectPreparedRepositorySnapshots(...args);
        },
        warn: (message) => workerEnvironmentLog.warn(message),
      }),
    // Plugin reload replaces the registry object; resolve against the live binding.
    resolveProvider: (providerId) =>
      providerId === DEVICE_WORKER_PROVIDER_ID
        ? deviceRuntime.provider
        : resolveWorkerProvider(params.getPluginRegistry(), providerId),
    prepareInstallation,
    ensureNodeWorkerBundle: nodeWorkerBundleInstaller,
    checkNodeRuntimeTarget: async (record, signal) => {
      const provider = resolveWorkerProvider(params.getPluginRegistry(), record.providerId);
      const { machineClass, os } = readWorkerProfileSelection(record.profileSnapshot);
      const target = provider?.resolveNodeRuntimeTarget?.(
        requireWorkerProfile(record.profileSnapshot.settings),
        machineClass,
        os,
      );
      return checkNodeArtifactTarget(record.profileSnapshot, signal, target);
    },
    prepareNodeBootstrap: nodeEnrollment.prepare,
    prepareNodeArtifacts: async (profileSnapshot, signal, target) => {
      await checkNodeArtifactTarget(profileSnapshot, signal, target);
      // Cancellation releases the caller; the producers retain their shared work.
      const [bootstrapResult, bundleResult] = await racePromiseWithAbortSignal(
        Promise.allSettled([
          prepareNodeArtifact(profileSnapshot, signal),
          prepareInstallation("bundle", signal),
        ]),
        signal,
      );
      signal?.throwIfAborted();
      if (bootstrapResult.status === "rejected") {
        throw bootstrapResult.reason;
      }
      if (bundleResult.status === "rejected") {
        throw bundleResult.reason;
      }
      const bootstrap = bootstrapResult.value;
      const bundle = bundleResult.value;
      if (bundle.install !== "bundle") {
        throw new Error("Worker preparation requires a bundle artifact");
      }
      return {
        artifacts: {
          nodeBootstrapSha256: bootstrap.tarballSha256,
          enabledPluginIds: [...bootstrap.enabledPluginIds],
          workerBundleHash: bundle.bundleHash,
          workerArchiveSha256: bundle.tarballSha256,
          openclawVersion: bundle.openclawVersion,
          protocolFeatures: [...bundle.protocolFeatures],
        },
      };
    },
    ...preparedWorkspaces,
    prepareNodeEnrollment: nodeEnrollment.begin,
    admitsNodeSetupCompletion: nodeEnrollment.admitsNodeSetupCompletion,
    prepareNodeRuntime: nodeEnrollment.prepareRuntime,
    closeNodeRuntime: nodeEnrollment.closeRuntime,
    closeNodeEnrollment: nodeEnrollment.close,
    retireNodeEnrollment: nodeEnrollment.retire,
    stopNodeEnrollmentWaits: () => {
      void artifactWarmup?.stop();
      nodeEnrollment.stop();
    },
    closeNodeBootstrapArtifacts: async () => {
      await artifactWarmup?.stop();
      await Promise.all([
        ...[...bootstrapProducers.values()].map(({ producer }) => producer.close()),
        ...retiringBootstrapProducers,
      ]);
      bootstrapProducers.clear();
    },
    tunnelManager: workerTunnelManager,
    nodeTunnelManager: nodeWorkerTunnelManager,
    runSessionEnvironmentCommand: (binding, command) =>
      nodeWorkerTunnelManager.runSessionCommand(binding, command),
    nodeDesktopCarrier: workerNodeDesktopCarrier,
    nodePortalCarrier: workerNodePortalCarrier,
    closeWorkerPortals: async (environmentId, ownerEpoch) => {
      const service = params.getPortalRuntime()?.portalService;
      if (!service) {
        return;
      }
      await service.closeWorkerPortals(environmentId, ownerEpoch);
      notifyPortalChange();
    },
    stopNodeWorkerBundleTransfers: async () => {
      await installProgress.stop();
      nodeWorkerBundleTransfer.closeAll();
    },
    applyTranscriptCommit: createWorkerTranscriptCommitter().commit,
    placementStore: placementGate,
    createGatewayTools: (request) => createGatewayTools(request),
    liveEvents: workerLiveEvents,
    resolveSshIdentity: async ({ provider, leaseId, profile, keyRef, assertAuthorized }) => {
      assertAuthorized();
      const workerRuntime = await loadWorkerEnvironmentRuntimeModule();
      assertAuthorized();
      return await workerRuntime.resolveWorkerSshIdentity({
        provider,
        leaseId,
        profile,
        keyRef,
        assertAuthorized,
        resolveGeneric: async (genericKeyRef, assertCurrent) => {
          assertCurrent();
          const contents = await workerRuntime.resolveSecretRefString(genericKeyRef, {
            config: getActiveSecretsRuntimeConfigSnapshot()?.sourceConfig ?? getRuntimeConfig(),
            env: getActiveSecretsRuntimeEnvState(),
          });
          assertCurrent();
          return { kind: "material", contents };
        },
      });
    },
    bootstrapWorker: async ({
      operationId,
      sshEndpoint,
      installation,
      resolveIdentity,
      signal,
      assertCurrent,
    }) => {
      const workerRuntime = await loadWorkerEnvironmentRuntimeModule();
      return await workerRuntime.bootstrapWorker(
        {
          operationId,
          ssh: sshEndpoint,
          artifact: installation,
          pinnedHostKey: sshEndpoint.hostKey,
        },
        { signal, resolveIdentity, assertCurrent },
      );
    },
    logger: workerEnvironmentLog,
  });
  try {
    await workerEnvironmentService.ready();
  } catch (error) {
    try {
      await workerEnvironmentService.stop();
    } catch (cleanupError) {
      if (cleanupError !== error) {
        if (cleanupError instanceof AggregateError && cleanupError.errors.includes(error)) {
          throw cleanupError;
        }
        throw new AggregateError(
          [error, cleanupError],
          "Worker environment startup and cleanup failed",
          { cause: cleanupError },
        );
      }
    }
    throw error;
  }
  const nodeInstalls = new Set(
    Object.values(getRuntimeConfig().cloudWorkers?.profiles ?? {}).flatMap((profile) => {
      const provider = resolveWorkerProvider(params.getPluginRegistry(), profile.provider);
      return provider?.requiresNodeEnrollment &&
        provider.supportedExecutionModes?.includes("worker-turn")
        ? [profile.install ?? "bundle"]
        : [];
    }),
  );
  if (nodeInstalls.size > 0) {
    artifactWarmup = scheduleGatewayIdleTask({
      id: "workers:runtime-artifacts",
      scheduler: params.scheduler,
      delayMs: 0,
      retryDelayMs: 250,
      isClosing: () => false,
      isBusy: () =>
        isMemoryPressureHigh() || getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0,
      run: async (signal) => {
        // Reuse the dispatch producers and their mode/install keys; never allocate a machine.
        const results = await Promise.allSettled([
          prepareInstallation("bundle", signal),
          ...[...nodeInstalls].map((install) =>
            prepareNodeArtifact({ executionMode: "worker-turn", install }, signal),
          ),
        ]);
        for (const result of results) {
          if (result.status === "rejected") {
            throw result.reason;
          }
        }
      },
      log: workerEnvironmentLog,
      errorMessage: "Cloud runtime prewarm failed. Start a session to retry preparation",
    });
  }
  bindDeviceWorkerAvailability(workerEnvironmentService, deviceRuntime.resolveAvailability);
  bindDeviceWorkerReconciliation(workerEnvironmentService, async (deviceId) => {
    const environmentIds = params.startup.store
      .listForReconcile()
      .filter((record) => {
        const settings = record.profileSnapshot.settings;
        const profileDeviceId = isRecord(settings) ? settings.device : undefined;
        return (
          record.providerId === DEVICE_WORKER_PROVIDER_ID &&
          typeof profileDeviceId === "string" &&
          profileDeviceId.trim() === deviceId
        );
      })
      .map((record) => record.environmentId);
    for (const environmentId of environmentIds) {
      await params.startup.store.revokeEnvironmentCredential(environmentId);
    }
    await Promise.all(
      environmentIds.map((environmentId) =>
        workerEnvironmentService.reconcileEnvironment(environmentId).catch(() => {
          workerEnvironmentLog.warn(
            `Device worker reconcile failed (${deviceId}, ${environmentId}); periodic cleanup will retry`,
          );
        }),
      ),
    );
    return environmentIds;
  });
  createGatewayTools = async (request) => {
    const { createWorkerGatewayTools } = await loadWorkerSessionToolExecutorModule();
    return createWorkerGatewayTools({
      ...request,
      resolveGatewayContext: params.resolveGatewayContext,
      placements: params.startup.placementStore,
      environments: workerEnvironmentService,
      dispatchChild: (...args) => dispatchChild(...args),
      waitForInitialPlacement: (...args) => waitForInitialPlacement(...args),
      portals: {
        getService: () => params.getPortalRuntime()?.portalService,
        carrier: workerNodePortalCarrier,
        onChanged: notifyPortalChange,
      },
    });
  };
  const bindWorkerNodeDesktopControl =
    workerNodeDesktopCarrier && workerNodeDesktopStreamBroker
      ? (transport: NodeWorkerSupervisorTransport) =>
          workerNodeDesktopCarrier.bindRuntime({
            transport,
            streamBroker: workerNodeDesktopStreamBroker,
          })
      : undefined;
  return {
    workerEnvironmentService,
    workerLiveEvents,
    nodeWorkerGatewayNamespace,
    nodeWorkerBundleRetention,
    runtimeInstall: createWorkerPlacementRuntimeInstallReader({
      environments: workerEnvironmentService,
      installer: nodeWorkerBundleInstaller,
    }),
    bindWorkerSessionDispatch: (dispatch, wait) => {
      dispatchChild = dispatch;
      waitForInitialPlacement = wait;
    },
    bindDeviceNodeControl: (transport) => {
      deviceRuntime.bindNodeTransport(transport);
      if (workerNodeDesktopStreamBroker) {
        workerNodePortalCarrier.bindRuntime({
          transport,
          streamBroker: workerNodeDesktopStreamBroker,
        });
      }
    },
    ...(bindWorkerNodeDesktopControl ? { bindWorkerNodeDesktopControl } : {}),
    bindNodeWorkspaceBindingResolver: (resolver) =>
      nodeWorkerTunnelManager.bindWorkspaceBindingResolver(resolver),
    handleNodeWorkerBundleTransferRequest:
      createArtifactTransferHttpCallback(nodeWorkerBundleTransfer),
    handleWorkerBootstrapArtifactTransferRequest:
      createArtifactTransferHttpCallback(nodeBootstrapTransfer),
    handleNodeWorkspaceTransferRequest:
      createNodeWorkspaceTransferHttpCallback(nodeWorkspaceTransfer),
  };
}
