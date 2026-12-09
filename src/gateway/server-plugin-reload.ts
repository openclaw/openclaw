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
import {
  createPluginRuntimeApplication,
  getPluginRuntimeGeneration,
  PluginRuntimeApplicationError,
} from "../plugins/lifecycle.js";
import { PluginLoadFailureError } from "../plugins/loader-shared.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import type { prepareMemoryRuntimeReload } from "../plugins/memory-runtime.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { runAfterPluginLifecycleCommit } from "../plugins/plugin-lifecycle-lease.js";
import { loadPluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { withPluginRegistryPreparationScope } from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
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

/**
 * The metadata-only preflight retained every live record (the loader's input signatures match)
 * and the caller asked for the reload without naming a plugin, so nothing can have changed.
 */
function isUnchangedPluginGeneration(
  previousRegistry: PluginRegistry,
  candidateRegistry: PluginRegistry,
  previousMetadata: PluginMetadataSnapshot | undefined,
  nextMetadata: PluginMetadataSnapshot,
): boolean {
  return (
    previousMetadata !== undefined &&
    previousRegistry.plugins.every((record) => record.status !== "error") &&
    candidateRegistry.plugins.length === previousRegistry.plugins.length &&
    candidateRegistry.plugins.every(
      (record, index) => record === previousRegistry.plugins[index],
    ) &&
    previousMetadata.policyHash === nextMetadata.policyHash &&
    resolveInstalledManifestRegistryIndexFingerprint(previousMetadata.index) ===
      resolveInstalledManifestRegistryIndexFingerprint(nextMetadata.index) &&
    isDeepStrictEqual(previousMetadata.manifestRegistry, nextMetadata.manifestRegistry)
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
  const lifecycle = createPluginReloadLifecycle(params.pluginLifecycle?.operationId);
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
    // Reconcile this operation's file watcher echoes before checking source ownership.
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
        // Match startup's workspace inventory so a narrower scan cannot replace or drop other owners.
        const nextMetadata = await withPluginCache(cache, () =>
          resolveConfigWidePluginMetadataSnapshotAsync({
            config: params.sourceConfig,
            env: params.env,
            allowCurrent: false,
          }),
        );
        await checkpoint();
        if (params.pluginLifecycle?.reason === "reload") {
          await reverifyReloadedPluginPayloads(requestedIds, nextMetadata, params.env);
        }
        const activationConfig = resolveGatewayStartupPluginActivationConfig({
          runtimeConfig: params.nextConfig,
          activationSourceConfig: params.sourceConfig,
          env: params.env,
          manifestRegistry: nextMetadata.manifestRegistry,
          discovery: nextMetadata.discovery,
          ambientEnvTriggers,
        });
        const lookup = withPluginCache(cache, () =>
          loadPluginLookUpTable({
            config: activationConfig,
            workspaceDir: pluginWorkspaceDir,
            env: params.env,
            activationSourceConfig: params.sourceConfig,
            metadataSnapshot: nextMetadata,
            workerProviderIds: workerEnvironmentStartup?.listDurableProviderIds() ?? [],
            ambientEnvTriggers,
          }),
        );
        const loadParams = {
          ...sharedLoadParams,
          cfg: params.nextConfig,
          activationSourceConfig: params.sourceConfig,
          pluginLookUpTable: lookup,
          pluginMetadataSnapshot: nextMetadata,
          replacePluginIds,
          pluginLifecycle: params.pluginLifecycle,
          prepareRegistrationFailureCleanup: prepareRegistrationFailureCleanup(params.nextConfig),
          env: params.env,
        };
        const preflight = await withPluginCache(cache, () =>
          preparePlugins({ ...loadParams, loadModules: false }),
        );
        preflight.retireGatewayRuntimeBindings();
        let nextRegistry = preflight.pluginRegistry;
        resourceHandoffIds = selectResourceHandoff(nextRegistry, requestedIds);
        channels.collectTargets(nextRegistry, changedPluginIds);
        overlap =
          canOverlap(nextRegistry, channelTargets.size > 0, params.restartServiceIds) &&
          !params.changedPaths.some(
            (key) => key === "transcripts" || key.startsWith("transcripts."),
          );
        for (const warning of await recovery.capture(changedPluginIds)) {
          log.warn(warning);
          recordWarning(warning);
        }
        await checkpoint();
        if (
          changedPluginIds.size === 0 &&
          (params.changedPaths?.length ?? 0) === 0 &&
          kernel.pluginRuntimeGeneration.getReloadStatus()?.phase !== "failed" &&
          isUnchangedPluginGeneration(
            previousRegistry,
            nextRegistry,
            previousMetadata,
            nextMetadata,
          )
        ) {
          // An id-less request over identical config (plugins.refresh) whose fresh metadata and
          // loader retention both match the live generation has nothing to drain, load, or publish.
          recordCleanup(await retirePluginCache(cache));
          log.info("plugin metadata unchanged; kept the current plugin generation");
          return {
            activeChannels: new Set(previousRegistry.channels.map((entry) => entry.plugin.id)),
            runtime: createPluginRuntimeApplication({
              operationId: lifecycle.operationId,
              generation: getPluginRuntimeGeneration(),
              registry: previousRegistry,
              pluginIds: changedPluginIds,
              warnings: [...warnings],
            }),
          };
        }
        // Refuse self-reload before stopping the plugin whose callback must finish this request.
        if (!overlap) {
          facts.releaseResourceHandoff = assertResourceHandoff(
            resourceHandoffIds,
            !params.pluginLifecycle,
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
            resourceHandoffIds,
            drainSignal,
            pluginRuntimeGeneration.setReloadStatus,
          );
          await checkpoint();
          decisionReplacement = prepareDecisionProviderReload(previousRegistry, changedPluginIds);
          channels.pause();
          quiesceInstances();
          await drainRetainedWork(
            resourceHandoffIds,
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
            // Retain each admission fence before another preparation can fail.
            if (prepared) {
              sidecarReplacements.push(prepared);
            }
          }
          memoryReplacement = services.prepareMemory(previousRegistry, nextRegistry);
          // Retained consumers and cleanup calls remain usable after ordinary admission closes.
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
            resourceHandoffIds,
            drainSignal,
            pluginRuntimeGeneration.setReloadStatus,
          );
          await checkpoint();
          pluginRuntimeGeneration.setReloadStatus({
            phase: "reloading",
            pluginIds: [...changedPluginIds],
          });
          // Channel monitors and services hold long-lived consumers until stop cancels
          // their loops. Ask those owners to stop before joining the remaining work.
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
          // Finish admitted work before legacy stop hooks can close shared connections.
          // Removal has no replacement to protect and keeps its bounded, deferred cleanup.
          previousCleanupFailed = stopErrors.some(isBlockingStopError);
          await drainInstances(previousRegistry, resourceHandoffIds);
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
        loaded = await withPluginCache(cache, () => preparePlugins(loadParams));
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
        // Publication owns every independent activation tail, even when an earlier one fails.
        const activationErrors: unknown[] = [];
        try {
          await params.commitRuntime({
            publish: () => {
              assertCurrent();
              // Capture current connections without an await before selection. Credential
              // preparation may reject; after activation only prepared state is published.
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
              log.info(`Plugin replacement applied: ${[...changedPluginIds].join(", ")}`);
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
        // Committed runtime owners, including long-lived channel monitors, read the published generation.
        await runAfterPluginLifecycleCommit(async () => {
          if (facts.committed) {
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
        throwCollectedErrors(activationErrors, activationErrors.map(formatErrorMessage).join("; "));
        facts.phase = "dispose";
        recordCleanup(
          await waitForPluginRegistryRetirement(previousRegistry, { deferConsumers: true }),
        );
        recordCleanup(await kernel.pluginMetadata.waitForRetirement());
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
          // A pending signal blocks recovery work until delivery settles; suspension
          // must let this admitted reload finish. Only one-way drain owns teardown.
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
                // Stop is not reversible for all plugins (for example, aborted controllers).
                // Re-register captured old code instead of reopening a stopped registration.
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
                // Restored preparation must be able to retain the still-callable instances.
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
              // Early drain failures restore pauses without restarting hooks that never stopped.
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
