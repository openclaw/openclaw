import { isDeepStrictEqual } from "node:util";
import { isCoreCanvasHostEnabled } from "../canvas/config.js";
import { withCoreCanvasNodeCapability } from "../canvas/constants.js";
import { validateConfiguredBindings } from "../channels/plugins/configured-binding-registry.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import { prepareDecisionProviderReload } from "../decisions/provider-reload.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { prepareGatewayPluginMetadataSnapshotPublication } from "../plugins/current-plugin-metadata-snapshot.js";
import type { PluginHookGatewayCronService } from "../plugins/hook-gateway.types.js";
import { withPluginHostCleanupTimeout } from "../plugins/host-hook-cleanup-timeout.js";
import { createInstalledPluginOwnershipResolver } from "../plugins/installed-plugin-package-ownership.js";
import { artifactKey } from "../plugins/installs.js";
import {
  createPluginRuntimeApplication,
  getPluginRuntimeGeneration,
  PluginRuntimeApplicationError,
} from "../plugins/lifecycle.js";
import { PluginLoadFailureError } from "../plugins/loader-shared.js";
import type { PluginLoadOptions } from "../plugins/loader-types.js";
import { resolvePluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.types.js";
import type { prepareMemoryRuntimeReload } from "../plugins/memory-runtime.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { runAfterPluginLifecycleCommit } from "../plugins/plugin-lifecycle-lease.js";
import { loadPluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import {
  buildPluginMetadataSnapshot,
  restorePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import { withPluginRegistryPreparationScope } from "../plugins/registry-lifecycle.js";
import { getPluginRegistryVersion } from "../plugins/runtime-state.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import {
  getGatewayRestartDrainSignal,
  waitForGatewayRestartFenceSettlement,
} from "../process/gateway-work-admission.js";
import { broadcastPluginRegistryChanged } from "./events.js";
import { resolveGatewayStartupPluginActivationConfig } from "./plugin-activation-runtime-config.js";
import { preparePluginNodeCapabilityPublication } from "./plugin-node-capability.js";
import type * as PluginBootstrap from "./server-plugin-bootstrap.js";
import { createPluginReloadChannels } from "./server-plugin-reload-channels.js";
import {
  createPluginReloadCleanup,
  createPluginReloadDiagnostics,
  PluginAdmittedWorkTimeoutError,
} from "./server-plugin-reload-cleanup.js";
import { createPluginReloadLifecycle } from "./server-plugin-reload-lifecycle.js";
import { reverifyReloadedPluginPayloads } from "./server-plugin-reload-quarantine.js";
import {
  createPluginReloadRecovery,
  resolvePluginReloadReplacementIds,
} from "./server-plugin-reload-recovery.js";
import { createPluginReloadServices } from "./server-plugin-reload-services.js";
import {
  GatewayConfigReloadSupersededError,
  type GatewayReloadHandlerParams,
} from "./server-reload-contracts.js";
import { isChannelStartupSuppressedByEnvironment } from "./server-sidecar-startup-mode.js";
import type { GatewayPostReadySidecarHandle } from "./server-startup-sidecar-scheduler.js";
import { listPluginNodeCapabilities } from "./server/plugins-http/route-capability.js";

function localPluginPolicy({
  version: _version,
  packageVersion: _packageVersion,
  schemaCacheKey: _schemaCacheKey,
  configSchema: _configSchema,
  ...policy
}: PluginManifestRecord) {
  return policy;
}

function independentPathEdits(
  previous: PluginMetadataSnapshot,
  next: PluginMetadataSnapshot,
  busy: readonly string[],
) {
  const discovery = next.discovery;
  if (!busy.length || !discovery) {
    return [];
  }
  const ownership = createInstalledPluginOwnershipResolver(next.index);
  return busy.filter((id) => {
    const current = previous.byPluginId.get(id);
    const candidate = next.byPluginId.get(id);
    if (
      !current ||
      !candidate ||
      current.origin !== "config" ||
      (current.version === candidate.version &&
        current.packageVersion === candidate.packageVersion) ||
      !isDeepStrictEqual(localPluginPolicy(current), localPluginPolicy(candidate))
    ) {
      return false;
    }
    const group = ownership.resolveReload(id);
    return (
      group.ok &&
      group.value.pluginIds.length === 1 &&
      !discovery.candidates.some((entry) =>
        entry.requiredPluginIds?.some(
          (required) =>
            entry.rootDir === current.rootDir || next.normalizePluginId(required) === id,
        ),
      )
    );
  });
}

function retainSkippedMetadata(
  previous: PluginMetadataSnapshot,
  next: PluginMetadataSnapshot,
  ids: ReadonlySet<string>,
  params: Pick<Parameters<GatewayReloadHandlerParams["reloadPlugins"]>[0], "sourceConfig" | "env">,
) {
  const paths = new Set<string>();
  for (const id of ids) {
    const current = previous.byPluginId.get(id);
    const candidate = next.byPluginId.get(id);
    const owner = current && resolvePluginManifestInstallOwner(current);
    if (
      !current ||
      !candidate ||
      current.manifestPath !== candidate.manifestPath ||
      current.origin !== candidate.origin ||
      current.rootDir !== candidate.rootDir ||
      current.source !== candidate.source ||
      owner !== resolvePluginManifestInstallOwner(candidate) ||
      (owner &&
        artifactKey(previous.index.installRecords[owner]) !==
          artifactKey(next.index.installRecords[owner]))
    ) {
      return undefined;
    }
    paths.add(current.manifestPath);
  }
  const retainIndex = (
    before: PluginMetadataSnapshot["index"],
    after: PluginMetadataSnapshot["index"],
  ) => ({
    ...after,
    plugins: after.plugins.map((record) =>
      paths.has(record.manifestPath)
        ? (before.plugins.find(
            (old) => old.manifestPath === record.manifestPath && old.pluginId === record.pluginId,
          ) ?? record)
        : record,
    ),
  });
  const index = retainIndex(previous.index, next.index);
  return restorePluginMetadataSnapshot(
    buildPluginMetadataSnapshot(
      {
        ...next,
        index,
        registryIndex:
          next.registryIndex === next.index
            ? index
            : retainIndex(previous.registryIndex, next.registryIndex),
        manifestRegistry: {
          ...next.manifestRegistry,
          plugins: next.plugins.map((record) =>
            paths.has(record.manifestPath)
              ? (previous.byPluginId.get(record.id) ?? record)
              : record,
          ),
        },
      },
      { config: params.sourceConfig, env: params.env },
    ),
  );
}

export async function reloadGatewayPlugins(
  context: PluginBootstrap.GatewayPluginReloadRuntime,
  params: Parameters<GatewayReloadHandlerParams["reloadPlugins"]>[0],
): ReturnType<GatewayReloadHandlerParams["reloadPlugins"]> {
  const { runtime, port, log, loadGatewayPluginBootstrapModule, prepareAttachedPluginRuntime } =
    context;
  const restartDrainSignal = getGatewayRestartDrainSignal();
  const drainSignal =
    params.pluginLifecycle?.waitForDrain && params.pluginLifecycle.drainSignal
      ? AbortSignal.any([restartDrainSignal, params.pluginLifecycle.drainSignal])
      : restartDrainSignal;
  const { prepareGatewayPluginLoad: preparePlugins } = await loadGatewayPluginBootstrapModule();
  const {
    pluginRuntime,
    kernel,
    pluginWorkspaceDir,
    runtimeState,
    ambientEnvTriggers,
    workerEnvironmentStartup,
    coreGatewayMethodNames,
    pluginHostServices,
    baseMethods,
    resolvePluginGatewayContext,
    channelManager,
    clients,
    broadcast,
  } = runtime;
  const previousRegistry = pluginRuntime.registry;
  const previousConfig = getRuntimeConfig();
  const { pluginRuntimeGeneration } = kernel;
  const previousMetadata = runtime.pluginMetadataSnapshot;
  const previousLoadContext = getPluginRuntimeLoadContext(previousRegistry);
  const recovery = createPluginReloadRecovery(previousRegistry, preparePlugins);
  const sharedLoadParams = {
    workspaceDir: pluginWorkspaceDir,
    log,
    coreGatewayMethodNames,
    hostServices: pluginHostServices,
    baseMethods,
    ambientEnvTriggers,
    resolveGatewayContext: resolvePluginGatewayContext,
    loadIntent: "replacement" as const,
    previousRegistry,
  };

  const cache = createPluginCache();
  const stagedArtifacts: NonNullable<PluginLoadOptions["stagedArtifacts"]> = {
    capturing: true,
    entries: new Map(),
    sources: new Map(),
  };
  const disposeStagedArtifacts = () =>
    Promise.all(
      [...stagedArtifacts.entries.values()].map((entry) => entry.artifact.disposeAsync()),
    );
  const lifecycle = createPluginReloadLifecycle(
    params.pluginLifecycle?.operationId,
    params.pluginLifecycle?.reason,
  );
  const requestedIds = new Set(params.pluginLifecycle?.pluginIds ?? []);
  const { warnings, recordWarning, recordCleanup, cleanup } = createPluginReloadDiagnostics(log);
  const replacePluginIds = resolvePluginReloadReplacementIds(
    previousRegistry,
    [...requestedIds, ...(params.reloadPluginIds ?? [])],
    params.changedPaths,
  );
  let previousStopStarted = false;
  let previousHooksStopped = false;
  let previousCleanupFailed = false;
  let runtimeRestorationFailed = false;
  let overlap = false;
  let candidateServices: PluginServicesHandle | undefined;
  let loaded: Awaited<ReturnType<typeof PluginBootstrap.prepareGatewayPluginLoad>> | undefined;
  let decisionReplacement: ReturnType<typeof prepareDecisionProviderReload> | undefined;
  let memoryReplacement: ReturnType<typeof prepareMemoryRuntimeReload> | undefined;
  const changedPluginIds = new Set(replacePluginIds);
  let resourceHandoffIds = new Set<string>();
  const sidecarReplacements: ReturnType<
    NonNullable<GatewayPostReadySidecarHandle["preparePluginReload"]>
  >[] = [];
  let rollbackConfigEffects: (() => Promise<void>) | undefined;
  const channels = createPluginReloadChannels({
    channelManager,
    previousRegistry,
    skipChannels: isChannelStartupSuppressedByEnvironment(params.env ?? {}),
    previousStopStarted: () => previousStopStarted,
    reloadParams: params,
    ambientEnvTriggers,
  });
  const { channelTargets, startReplacedChannels, releaseChannelHandoffs } = channels;
  const {
    attempt,
    canOverlap,
    stopPreviousServices,
    isBlockingStopError,
    rethrowServiceStopTimeout,
    includeServiceStopFailure,
    assertResourceHandoff,
    selectResourceHandoff,
    busyReloadGroups,
    drainInstances,
    drainMemory,
    drainRetainedWork,
    drainBeforeReplacement,
    quiesceInstances,
    resumeInstances,
    drainForRecovery,
    disposeInstances,
    runLifecycleHooks,
    prepareRegistrationFailureCleanup,
    retireUnpublished,
  } = createPluginReloadCleanup({
    replacementOperation: lifecycle.replacementOperation,
    previousRegistry,
    changedPluginIds,
    waitForDrain: params.pluginLifecycle?.waitForDrain,
    port,
    pluginWorkspaceDir,
    abortSignal: AbortSignal.any([runtime.requestEntryLifetime.signal, restartDrainSignal]),
    log,
    // SAFETY: Gateway cron implements the SDK hook surface, which erases core-only job fields.
    getCron: kernel.getCronService as () => PluginHookGatewayCronService,
    recordCleanup,
    recordWarning,
    retainRetirement: (retire) => kernel.pluginMetadata.retire(cache, retire),
  });
  const previousReloadStatus = pluginRuntimeGeneration.getReloadStatus();
  const assertCurrent = () => {
    drainSignal.throwIfAborted();
    params.assertInvokerOwned?.();
    if (params.isAborted?.()) {
      throw new GatewayConfigReloadSupersededError();
    }
  };
  const services = createPluginReloadServices(runtime, stopPreviousServices, previousConfig);
  const retirePrevious = services.prepareRetirement(changedPluginIds, () =>
    runLifecycleHooks(previousRegistry, false, previousConfig, recovery.previousHookIds),
  );
  const checkpoint = async () => {
    await params.checkpoint?.();
    assertCurrent();
  };
  return lifecycle.run(
    {
      previousReloadStatus,
      channels,
      recovery,
      finishReloadInputs: { changedPluginIds, runtime, restartDrainSignal, log },
    },
    async (facts) => {
      try {
        await checkpoint();
        recordCleanup(
          await withPluginHostCleanupTimeout("pending plugin retirement", () =>
            kernel.pluginMetadata.waitForRetirement(),
          ),
        );
        await checkpoint();
        let nextMetadata = await withPluginCache(cache, () =>
          resolveConfigWidePluginMetadataSnapshotAsync({
            config: params.sourceConfig,
            env: params.env,
            allowCurrent: false,
            resolved: params.pluginLifecycle?.metadata,
          }),
        );
        await checkpoint();
        if (params.pluginLifecycle?.reason === "reload") {
          await reverifyReloadedPluginPayloads(requestedIds, nextMetadata, params.env);
        }
        const planMetadata = (
          metadata: PluginMetadataSnapshot,
          pluginLifecycle: typeof params.pluginLifecycle,
        ) =>
          withPluginCache(cache, () => {
            const activationConfig = resolveGatewayStartupPluginActivationConfig({
              runtimeConfig: params.nextConfig,
              activationSourceConfig: params.sourceConfig,
              env: params.env,
              manifestRegistry: metadata.manifestRegistry,
              discovery: metadata.discovery,
              ambientEnvTriggers,
            });
            const lookup = loadPluginLookUpTable({
              config: activationConfig,
              workspaceDir: pluginWorkspaceDir,
              env: params.env,
              activationSourceConfig: params.sourceConfig,
              metadataSnapshot: metadata,
              workerProviderIds: workerEnvironmentStartup?.listDurableProviderIds() ?? [],
              ambientEnvTriggers,
            });
            return {
              activationConfig,
              loadParams: {
                ...sharedLoadParams,
                cfg: params.nextConfig,
                activationSourceConfig: params.sourceConfig,
                pluginLookUpTable: lookup,
                pluginMetadataSnapshot: metadata,
                replacePluginIds,
                pluginLifecycle,
                prepareRegistrationFailureCleanup: prepareRegistrationFailureCleanup(
                  params.nextConfig,
                ),
                env: params.env,
              },
            };
          });
        let { activationConfig, loadParams } = planMetadata(nextMetadata, params.pluginLifecycle);
        const planReplacement = async () => {
          const preflight = await withPluginCache(cache, () =>
            preparePlugins({ ...loadParams, loadModules: false }),
          );
          preflight.retireGatewayRuntimeBindings();
          const registry = preflight.pluginRegistry;
          resourceHandoffIds = selectResourceHandoff(registry, requestedIds);
          channelTargets.clear();
          channels.collectTargets(registry, changedPluginIds);
          overlap =
            canOverlap(registry, channelTargets.size > 0, params.restartServiceIds) &&
            !params.changedPaths.some(
              (key) => key === "transcripts" || key.startsWith("transcripts."),
            );
          return registry;
        };
        let nextRegistry = await planReplacement();
        const request = params.pluginLifecycle;
        if (
          !overlap &&
          previousMetadata &&
          (!request || request.reason === "reload") &&
          !request?.waitForDrain &&
          !request?.expectedSourceDigests &&
          !params.reloadPluginIds?.size
        ) {
          const groups = request?.reloadGroups;
          const ids = new Set<string>();
          if (groups && !params.changedPaths.length) {
            const skipped = busyReloadGroups(groups);
            if (skipped.length < groups.length) {
              for (const id of skipped.flat()) {
                ids.add(id);
              }
            }
          } else if (!groups && requestedIds.size <= 1) {
            const before = previousConfig.plugins?.load?.paths ?? [];
            const after = params.nextConfig.plugins?.load?.paths ?? [];
            const addingPath =
              params.changedPaths.length === 1 &&
              params.changedPaths[0] === "plugins.load.paths" &&
              after.length > before.length &&
              before.every((path, i) => after[i] === path) &&
              [...changedPluginIds].some((id) => !previousMetadata.byPluginId.has(id));
            if (addingPath || (!params.changedPaths.length && requestedIds.size === 1)) {
              const incidental = [...changedPluginIds].filter(
                (id) =>
                  !replacePluginIds.has(id) &&
                  isDeepStrictEqual(
                    previousConfig.plugins?.entries?.[id],
                    params.nextConfig.plugins?.entries?.[id],
                  ),
              );
              const busy = busyReloadGroups(incidental.map((id) => [id])).flat();
              for (const id of independentPathEdits(previousMetadata, nextMetadata, busy)) {
                ids.add(id);
              }
            }
          }
          if (ids.size) {
            const retained = withPluginCache(cache, () =>
              retainSkippedMetadata(previousMetadata, nextMetadata, ids, params),
            );
            if (retained) {
              for (const id of ids) {
                requestedIds.delete(id);
                replacePluginIds.delete(id);
              }
              ({ activationConfig, loadParams } = planMetadata(
                retained,
                request && groups ? { ...request, pluginIds: [...requestedIds] } : request,
              ));
              nextRegistry = await planReplacement();
              if (!groups && [...ids].some((id) => changedPluginIds.has(id))) {
                ({ activationConfig, loadParams } = planMetadata(nextMetadata, request));
                nextRegistry = await planReplacement();
              } else {
                nextMetadata = retained;
              }
              if (!groups && nextMetadata === retained) {
                const warning = `Kept busy plugins on their running versions: ${[...ids].join(", ")}. Reload them separately to apply local edits.`;
                log.warn(warning);
                recordWarning(warning);
              }
            }
          }
        }
        pluginRuntimeGeneration.assertBuildsRetired(changedPluginIds);
        const drainPluginIds = new Set(resourceHandoffIds);
        for (const entry of previousRegistry.runtimeLifecycles) {
          if (changedPluginIds.has(entry.pluginId) && entry.lifecycle.retireBuild) {
            drainPluginIds.add(entry.pluginId);
          }
        }
        for (const warning of await recovery.capture(changedPluginIds)) {
          log.warn(warning);
          recordWarning(warning);
        }
        await checkpoint();
        if (!overlap) {
          const capture = await withPluginCache(cache, () =>
            preparePlugins({ ...loadParams, stagedArtifacts }),
          );
          capture.retireGatewayRuntimeBindings();
          await checkpoint();
          facts.releaseResourceHandoff = assertResourceHandoff(
            drainPluginIds,
            !params.pluginLifecycle,
            params.drainedPluginInstances,
          );
        }
        const configEffects = params.prepareConfigEffects({
          pluginIds: changedPluginIds,
          channels: channelTargets,
        });
        rollbackConfigEffects = configEffects.rollback;
        facts.phase = overlap ? "activate" : "drain";
        pluginRuntimeGeneration.setReloadStatus({
          phase: "reloading",
          pluginIds: [...changedPluginIds],
        });
        if (!overlap) {
          await drainRetainedWork(
            drainPluginIds,
            drainSignal,
            pluginRuntimeGeneration.setReloadStatus,
          );
          await checkpoint();
          decisionReplacement = prepareDecisionProviderReload(previousRegistry, changedPluginIds);
          channels.pause();
          quiesceInstances();
          await drainRetainedWork(
            drainPluginIds,
            drainSignal,
            pluginRuntimeGeneration.setReloadStatus,
            {
              includeCalls: true,
            },
          );
          await checkpoint();
          configEffects.retire();
          for (const sidecar of runtimeState.gatewayLifetimeSidecars.snapshot()) {
            const prepared = sidecar.preparePluginReload?.({
              previousRegistry,
              nextRegistry,
              changedPluginIds,
              nextConfig: params.nextConfig,
            });
            if (prepared) {
              sidecarReplacements.push(prepared);
            }
          }
          memoryReplacement = services.prepareMemory(previousRegistry, nextRegistry);
          for (const sidecar of sidecarReplacements) {
            await sidecar.drain();
          }
          await drainMemory(memoryReplacement.drain);
          await runtimeState.discovery?.update({
            gatewayDiscoveryServices: previousRegistry.gatewayDiscoveryServices.filter(
              (entry) => !changedPluginIds.has(entry.pluginId),
            ),
          });
          await drainBeforeReplacement(
            drainPluginIds,
            drainSignal,
            pluginRuntimeGeneration.setReloadStatus,
          );
          await checkpoint();
          pluginRuntimeGeneration.setReloadStatus({
            phase: "reloading",
            pluginIds: [...changedPluginIds],
          });
          previousStopStarted = true;
          const stopErrors: unknown[] = [];
          const stopOwner = (strict: boolean, label: string, run: () => Promise<void>) =>
            strict ? attempt(stopErrors, run) : cleanup(label, run);
          await channels.stopPrevious(resourceHandoffIds, stopErrors, cleanup);
          await services.stopForReplacement(
            changedPluginIds,
            memoryReplacement.restartPluginIds,
            resourceHandoffIds.size > 0,
            stopOwner,
          );
          previousCleanupFailed = stopErrors.some(isBlockingStopError);
          await drainInstances(previousRegistry, drainPluginIds);
          rethrowServiceStopTimeout();
          previousHooksStopped = true;
          await stopOwner(resourceHandoffIds.size > 0, "Plugin stop hook failed", () =>
            runLifecycleHooks(previousRegistry, false, previousConfig, recovery.previousHookIds),
          );
          await attempt(stopErrors, () => disposeInstances(previousRegistry, resourceHandoffIds));
          if (stopErrors.length) {
            previousCleanupFailed = true;
            throw new AggregateError(
              stopErrors,
              `Previous plugin cleanup failed; automatic recovery could not safely start: ${stopErrors.map(formatErrorMessage).join("; ")}`,
            );
          }
        }
        await checkpoint();
        facts.phase = "activate";
        stagedArtifacts.capturing = false;
        loaded = await withPluginCache(cache, () =>
          preparePlugins({ ...loadParams, stagedArtifacts }),
        );
        await disposeStagedArtifacts();
        nextRegistry = loaded.pluginRegistry;
        const { resolvedConfig } = loaded;
        if (overlap) {
          channels.collectTargets(nextRegistry, changedPluginIds);
          if (!canOverlap(nextRegistry, channelTargets.size > 0, params.restartServiceIds)) {
            throw new Error(
              "Plugin generation overlap registered an exclusive host resource; remove generationOverlap from its manifest and reload serially.",
            );
          }
        }
        const activationCleanup: Promise<void>[] = [];
        const attached = await prepareAttachedPluginRuntime(loaded, (completion) =>
          activationCleanup.push(completion),
        );
        const publishMetadata = prepareGatewayPluginMetadataSnapshotPublication(nextMetadata, {
          config: params.nextConfig,
          compatibleConfigs: [params.sourceConfig, activationConfig],
          env: params.env,
          workspaceDir: pluginWorkspaceDir,
        });
        const surfaces = withCoreCanvasNodeCapability(
          listPluginNodeCapabilities(nextRegistry),
          isCoreCanvasHostEnabled(params.nextConfig),
        );
        withPluginRegistryPreparationScope(nextRegistry, () =>
          withPluginRuntimeRegistryScope(nextRegistry, () =>
            validateConfiguredBindings(resolvedConfig),
          ),
        );
        await channels.stopAdditional(nextRegistry, changedPluginIds);
        await checkpoint();
        const startedServices = await services.start(
          nextRegistry,
          params.nextConfig,
          (handle) => {
            candidateServices = handle;
          },
          memoryReplacement?.restartPluginIds,
        );
        await checkpoint();
        const activationErrors: unknown[] = [];
        const retirementErrors: unknown[] = [];
        try {
          await params.commitRuntime({
            publish: () => {
              assertCurrent();
              const publishCapabilities = preparePluginNodeCapabilityPublication(
                clients,
                surfaces,
                changedPluginIds,
              );
              if (overlap) {
                configEffects.retire();
              }
              attached.publish(overlap ? retirePrevious : undefined);
              kernel.pluginMetadata.publish(nextMetadata, changedPluginIds, (options) =>
                waitForPluginRegistryRetirement(previousRegistry, options),
              );
              publishMetadata();
              runtime.pluginMetadataSnapshot = nextMetadata;
              pluginRuntimeGeneration.setServices(startedServices);
              publishCapabilities();
              facts.committed = true;
              channels.publish();
            },
            afterCommit: () => {
              try {
                broadcastPluginRegistryChanged(broadcast, getPluginRegistryVersion(nextRegistry));
              } catch (error) {
                activationErrors.push(error);
              }
              attached.afterCommit();
            },
          });
        } catch (error) {
          if (!facts.committed) {
            throw error;
          }
          activationErrors.push(error);
        } finally {
          await Promise.allSettled(activationCleanup);
        }
        await runAfterPluginLifecycleCommit(async () => {
          if (facts.committed) {
            if (
              nextRegistry.runtimeLifecycles.some(
                (entry) => changedPluginIds.has(entry.pluginId) && entry.lifecycle.retireBuild,
              )
            ) {
              const { retirePluginBuilds } = await import("../plugins/host-hook-cleanup.js");
              const retired = await retirePluginBuilds({
                previous: previousRegistry,
                next: nextRegistry,
                pluginIds: changedPluginIds,
              });
              retirementErrors.push(
                ...pluginRuntimeGeneration.recordBuildFailures(retired.failures),
              );
            }
            await attempt(activationErrors, () =>
              services.resumeMemory(memoryReplacement, params.nextConfig),
            );
            for (const sidecar of sidecarReplacements) {
              await attempt(activationErrors, () => sidecar.resume(params.nextConfig));
            }
            await attempt(activationErrors, () =>
              runtimeState.discovery?.update({
                gatewayDiscoveryServices: nextRegistry.gatewayDiscoveryServices,
              }),
            );
          }
          await attempt(activationErrors, () =>
            runLifecycleHooks(nextRegistry, true, params.nextConfig),
          );
          await attempt(activationErrors, () =>
            channels.startPublishedChannels(
              nextRegistry,
              activationErrors,
              nextMetadata.manifestRegistry.plugins,
            ),
          );
        });
        const installedPluginIds = new Set(
          nextMetadata.manifestRegistry.plugins
            .map((plugin) => plugin.id)
            .filter((id) => previousMetadata && !previousMetadata.byPluginId.has(id)),
        );
        if (installedPluginIds.size > 0) {
          await cleanup("Could not check newly installed channel plugins", async () => {
            const { collectBlockedChannelWarnings } = await import("./server-startup-log.js");
            const blocked = await collectBlockedChannelWarnings(
              {
                cfg: activationConfig,
                activationSourceConfig: params.sourceConfig,
                env: params.env,
                manifestRecords: nextMetadata.manifestRegistry.plugins,
                ambientEnvTriggers,
              },
              installedPluginIds,
            );
            for (const warning of blocked) {
              log.warn(warning);
            }
          });
        }
        if (!activationErrors.length) {
          facts.phase = "dispose";
        }
        const retired = await waitForPluginRegistryRetirement(previousRegistry, {
          deferConsumers: true,
        });
        recordCleanup(retired);
        activationErrors.push(
          ...retirementErrors,
          ...pluginRuntimeGeneration.recordBuildFailures(retired.failures),
        );
        throwCollectedErrors(activationErrors, activationErrors.map(formatErrorMessage).join("; "));
        recordCleanup(await kernel.pluginMetadata.waitForRetirement());
        log.info(`Plugin replacement applied: ${[...changedPluginIds].join(", ")}`);
        return {
          activeChannels: new Set(nextRegistry.channels.map((entry) => entry.plugin.id)),
          runtime: createPluginRuntimeApplication({
            operationId: lifecycle.operationId,
            generation: getPluginRuntimeGeneration(),
            registry: nextRegistry,
            pluginIds: changedPluginIds,
            reloadPluginIds: params.pluginLifecycle?.reason === "reload" ? requestedIds : undefined,
            warnings: [...warnings],
          }),
        };
      } catch (error) {
        let failure = includeServiceStopFailure(error);
        const onCleanupFailure = (message: string) => (cleanupError: unknown) => {
          failure = new AggregateError([failure, cleanupError], message);
        };
        await disposeStagedArtifacts().catch(
          onCleanupFailure("Copied plugin files could not be removed"),
        );
        if (!facts.committed) {
          const candidateRegistry =
            loaded?.pluginRegistry ??
            (error instanceof PluginLoadFailureError ? error.registry : undefined);
          let candidateCleanupFailed = false;
          if (candidateServices) {
            try {
              await services.retainFailedCandidate(candidateServices, overlap);
            } catch (restoreError) {
              candidateCleanupFailed = true;
              onCleanupFailure("Previous plugin service ownership could not be restored")(
                restoreError,
              );
            }
          }
          if (candidateRegistry) {
            try {
              await retireUnpublished(candidateRegistry, params.nextConfig, candidateServices);
            } catch (cleanupError) {
              candidateCleanupFailed = true;
              onCleanupFailure(
                "Plugin candidate cleanup failed; automatic recovery could not safely start",
              )(cleanupError);
            }
          }
          loaded?.retireGatewayRuntimeBindings();
          if (candidateRegistry) {
            await withPluginHostCleanupTimeout("plugin candidate retirement", () =>
              kernel.pluginMetadata.waitForRetirement(),
            )
              .then(recordCleanup)
              .catch(onCleanupFailure("Plugin candidate cleanup failed"));
          } else {
            await retirePluginCache(cache).catch(
              onCleanupFailure("Plugin candidate cache cleanup failed"),
            );
          }
          if (facts.phase !== "prepare") {
            await waitForGatewayRestartFenceSettlement();
          }
          if (
            facts.phase !== "prepare" &&
            !restartDrainSignal.aborted &&
            !candidateCleanupFailed &&
            !previousCleanupFailed
          ) {
            const recoveryErrors: unknown[] = [];
            let recovered:
              | Awaited<ReturnType<typeof PluginBootstrap.prepareGatewayPluginLoad>>
              | undefined;
            let recoveredServices: PluginServicesHandle | undefined;
            let recoveryPublished = false;
            try {
              let restoredRegistry = previousRegistry;
              if (previousStopStarted) {
                await drainForRecovery(restartDrainSignal, pluginRuntimeGeneration.setReloadStatus);
                if (!previousHooksStopped) {
                  previousHooksStopped = true;
                  await runLifecycleHooks(
                    previousRegistry,
                    false,
                    previousConfig,
                    recovery.previousHookIds,
                  );
                }
                await disposeInstances(previousRegistry, changedPluginIds);
                recovered = await recovery.prepare(
                  {
                    ...sharedLoadParams,
                    cfg: previousConfig,
                    activationSourceConfig:
                      previousLoadContext?.activationSourceConfig ?? previousConfig,
                    pluginMetadataSnapshot: previousMetadata,
                    replacePluginIds: changedPluginIds,
                    prepareRegistrationFailureCleanup:
                      prepareRegistrationFailureCleanup(previousConfig),
                    env: previousLoadContext?.env ?? params.env,
                  },
                  error,
                );
                restoredRegistry = recovered.pluginRegistry;
                const recoveryActivationCleanup: Promise<void>[] = [];
                const attached = await prepareAttachedPluginRuntime(recovered, (completion) =>
                  recoveryActivationCleanup.push(completion),
                );
                await withPluginRegistryPreparationScope(restoredRegistry, async () => {
                  await attempt(recoveryErrors, async () => {
                    await services.start(
                      restoredRegistry,
                      previousConfig,
                      (handle) => {
                        recoveredServices = handle;
                        pluginRuntimeGeneration.setServices(handle);
                      },
                      memoryReplacement?.restartPluginIds,
                    );
                  });
                  try {
                    attached.publish();
                    recoveryPublished = true;
                    attached.afterCommit();
                  } finally {
                    await Promise.allSettled(recoveryActivationCleanup);
                  }
                });
                await attempt(recoveryErrors, () =>
                  services.resumeMemory(memoryReplacement, previousConfig),
                );
                broadcastPluginRegistryChanged(
                  broadcast,
                  getPluginRegistryVersion(restoredRegistry),
                );
              } else {
                facts.releaseResourceHandoff?.();
                resumeInstances();
                await attempt(recoveryErrors, () =>
                  services.resumeMemory(memoryReplacement, previousConfig, true),
                );
              }
              for (const sidecar of sidecarReplacements) {
                await attempt(recoveryErrors, () => sidecar.resume(previousConfig));
              }
              await attempt(recoveryErrors, () =>
                runtimeState.discovery?.update({
                  gatewayDiscoveryServices: restoredRegistry.gatewayDiscoveryServices,
                }),
              );
              if (previousStopStarted) {
                await attempt(recoveryErrors, () =>
                  runLifecycleHooks(restoredRegistry, true, previousConfig),
                );
              }
              if (recoveryErrors.length === 0) {
                if (!previousStopStarted) {
                  await decisionReplacement?.rollback(restartDrainSignal);
                }
                channels.release("rollback");
                await startReplacedChannels(restoredRegistry, recoveryErrors);
              }
            } catch (recoveryError) {
              recoveryErrors.push(recoveryError);
              const failedRecoveryRegistry =
                recovered?.pluginRegistry ??
                (recoveryError instanceof PluginLoadFailureError
                  ? recoveryError.registry
                  : undefined);
              if (!recoveryPublished && failedRecoveryRegistry) {
                await attempt(recoveryErrors, () =>
                  retireUnpublished(failedRecoveryRegistry, previousConfig, recoveredServices),
                );
                recovered?.retireGatewayRuntimeBindings();
                await attempt(recoveryErrors, async () => {
                  recordCleanup(
                    await withPluginHostCleanupTimeout("plugin recovery retirement", () =>
                      kernel.pluginMetadata.waitForRetirement(),
                    ),
                  );
                });
              }
            } finally {
              await releaseChannelHandoffs(recoveryErrors);
            }
            facts.restored = recoveryErrors.length === 0;
            if (recoveryErrors.length > 0) {
              const recoveryError =
                recoveryErrors.length === 1
                  ? recoveryErrors[0]
                  : new AggregateError(
                      recoveryErrors,
                      recoveryErrors.map(formatErrorMessage).join("; "),
                    );
              failure = new AggregateError(
                [failure, recoveryError],
                "Plugin replacement failed and its previous instance could not be restored.",
              );
            }
          }
          if (facts.phase !== "prepare" && !restartDrainSignal.aborted) {
            const retainedChannelErrors = facts.channelRecoveryErrors;
            await channels.restoreUnchanged(changedPluginIds, retainedChannelErrors);
            if (retainedChannelErrors.length) {
              failure = new AggregateError(
                [failure, ...retainedChannelErrors],
                "Plugin replacement failed and an unchanged channel could not resume.",
              );
            }
            try {
              await rollbackConfigEffects?.();
            } catch (rollbackError) {
              runtimeRestorationFailed = true;
              facts.restored = false;
              onCleanupFailure("Plugin runtime rollback could not republish the model runtime")(
                rollbackError,
              );
            }
          }
        } else {
          await kernel.pluginMetadata
            .waitForRetirement()
            .catch(onCleanupFailure("Previous plugin cache cleanup failed"));
        }
        throw new PluginRuntimeApplicationError(
          `Plugin operation failed during ${facts.phase}: ${formatErrorMessage(failure)}`,
          {
            operationId: lifecycle.operationId,
            generation: getPluginRuntimeGeneration(),
            pluginIds: [...changedPluginIds].toSorted(),
            phase: facts.phase,
            committed: facts.committed,
            ...(runtimeRestorationFailed ? { runtimeRestorationFailed: true } : {}),
          },
          { cause: failure, retryAfterDrain: failure instanceof PluginAdmittedWorkTimeoutError },
        );
      }
    },
  );
}
