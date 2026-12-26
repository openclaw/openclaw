import { reloadSessionMcpRuntimes } from "../agents/agent-bundle-mcp-tools.js";
import { listAgentIds } from "../agents/agent-roster.js";
import { tryResolveConfiguredAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { refreshContextWindowCache } from "../agents/context.js";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import {
  advancePreparedModelRuntimeConfig,
  beginPreparedModelRuntimePluginDrain,
  markPreparedModelRuntimeSnapshotsStale,
  rejectPendingPreparedModelRuntimeReplacement,
  type PreparedModelRuntimeReplacementGateId,
} from "../agents/prepared-model-runtime.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import { isRestartEnabled } from "../config/commands.flags.js";
import { getRuntimeConfig, getRuntimeConfigSourceSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../cron/store/paths.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resetDirectoryCache } from "../infra/outbound/target-resolver.js";
import { setGatewayRestartPolicy } from "../infra/restart.js";
import { PluginRuntimeApplicationError, getPluginRuntimeGeneration } from "../plugins/lifecycle.js";
import { runAfterPluginLifecycleCommit } from "../plugins/plugin-lifecycle-lease.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import type { ChannelKind, GatewayReloadPlan } from "./config-reload-plan.js";
import { reloadPlanNeedsRecovery, resolveRuntimeReloadPaths } from "./config-reload-recovery.js";
import type { GatewayHotReloadApplication } from "./config-reload-status.types.js";
import { commitHookTransformMappingReload } from "./hooks-mapping.js";
import { resolveHooksConfig } from "./hooks.js";
import type { GatewayCronExitWatcherHandoff } from "./server-cron-contract.js";
import { applyGatewayLaneConcurrency, resolveGatewayLaneConcurrency } from "./server-lanes.js";
import { createGatewayActiveWorkTracker } from "./server-reload-active-work.js";
import { reviveAgentDatabasesAfterConfigCommit } from "./server-reload-agent-databases.js";
import * as channelReload from "./server-reload-channel-restart.js";
import {
  assertReloadPublicationCurrent,
  createReloadCancellationError,
  GatewayHotReloadRecoveryError,
  type GatewayHotReloadPublication,
  type GatewayPluginReloadResult,
  type GatewayReloadHandlerParams,
  type GatewayRestartTransactionResult,
  type GatewayRuntimePublication,
} from "./server-reload-contracts.js";
import { beginGatewayReloadLifecycle } from "./server-reload-generation.js";
import * as mrReload from "./server-reload-model-runtime-scope.js";
import { createGatewayRestartCoordinator } from "./server-reload-restart.js";
import {
  assertIrreversibleReloadPlanHasRecoveryOwner,
  disposeMcpRuntimesWithTimeout,
} from "./server-reload-utils.js";
import { startGatewayCronWithLogging } from "./server-runtime-services.js";
import { isChannelStartupSuppressedByEnvironment } from "./server-sidecar-startup-mode.js";
import { resolveHookClientIpConfig } from "./server/hook-client-ip-config.js";
import { reconcileTailscaleSandboxRoute } from "./tailscale-published-origin.js";

const MCP_RUNTIME_RELOAD_DISPOSE_TIMEOUT_MS = 5_000;

export function createGatewayReloadHandlers(
  params: GatewayReloadHandlerParams & {
    hasAcceptedRestart?: () => boolean;
    onRecoveryRestartRequired?: (plan: GatewayReloadPlan, sourceConfig: OpenClawConfig) => void;
  },
) {
  const reloadSignal = beginGatewayReloadLifecycle();
  const modelRuntimeReload = mrReload.createGatewayModelRuntimeReload();
  const restartRecoveryAvailable =
    params.restartRecoveryAvailable !== false && params.requestRecoveryRestart !== undefined;

  const {
    formatActiveDetails,
    formatDeferredWorkStatus,
    getActiveCounts,
    getDeferredChannelReloads,
    waitForActiveWorkBeforeChannelReload,
  } = createGatewayActiveWorkTracker({ params, reloadSignal });

  const { isRestartRetryStopped, ...restartCoordinator } = createGatewayRestartCoordinator({
    params,
    reloadSignal,
    restartRecoveryAvailable,
    hasAcceptedRestart: params.hasAcceptedRestart,
    getActiveCounts,
    formatActiveDetails,
    formatDeferredWorkStatus,
  });

  const applyHotReload = async (
    plan: GatewayReloadPlan,
    preparedConfig: OpenClawConfig,
    publication?: GatewayHotReloadPublication,
  ): Promise<GatewayHotReloadApplication> => {
    let nextConfig = preparedConfig;
    publication?.assertInvokerOwned?.();
    assertIrreversibleReloadPlanHasRecoveryOwner(plan, restartRecoveryAvailable);
    const isCurrent = () => !isRestartRetryStopped() && (publication?.isCurrent?.() ?? true);
    const state = params.getState();
    const nextState = { ...state };
    const candidateEnv = publication?.runtimeEnv ?? process.env;
    const previousChannelConfig = getRuntimeConfig();
    const previousChannelSource = plan.restartChannelAccounts?.size
      ? (getRuntimeConfigSourceSnapshot() ?? undefined)
      : undefined;
    const modelRuntime = modelRuntimeReload.prepare(plan, previousChannelConfig, nextConfig);
    const refreshModelRuntimeSnapshots = (
      config: OpenClawConfig,
      isPublicationCurrent?: () => boolean,
    ) =>
      withPluginRuntimeRegistryScope(params.getPluginRegistry(), () =>
        mrReload.refreshModelRuntimeAfterHotReload({
          config,
          ...modelRuntime.scope,
          pluginMetadataSnapshot: params.getPluginMetadataSnapshot?.(),
          ...(isPublicationCurrent ? { isPublicationCurrent } : {}),
        }),
      );

    if (plan.reloadHooks || plan.refreshHooksPolicy) {
      nextState.hooksConfig = resolveHooksConfig(nextConfig);
    }
    nextState.hookClientIpConfig = resolveHookClientIpConfig(nextConfig);
    const internalHooks =
      plan.reloadInternalHooks || plan.reloadPlugins
        ? await (
            await import("../hooks/loader.js")
          ).prepareInternalHooks(
            nextConfig,
            tryResolveConfiguredAgentWorkspaceDir(nextConfig, candidateEnv) ??
              resolveDefaultAgentWorkspaceDir(candidateEnv),
          )
        : undefined;
    await publication?.checkpoint?.();
    assertReloadPublicationCurrent(publication?.isCurrent() ?? true, isRestartRetryStopped());

    const assertCronReloadCurrent = () =>
      assertReloadPublicationCurrent(
        publication?.isCurrent() ?? true,
        isRestartRetryStopped() || reloadSignal.aborted,
      );
    let cronExitWatcherHandoff:
      | { previous: GatewayCronExitWatcherHandoff; next: GatewayCronExitWatcherHandoff }
      | undefined;
    if (plan.restartCron) {
      const [{ buildGatewayCronService }, storePath] = await Promise.all([
        import("./server-cron.js"),
        resolveCronJobsStorePathFromConfigAsync(nextConfig, candidateEnv),
      ]);
      assertCronReloadCurrent();
      nextState.cronState = buildGatewayCronService({
        storePath,
        scheduler: params.scheduler,
        cfg: nextConfig,
        deps: params.deps,
        broadcast: params.broadcast,
        env: candidateEnv,
        resolveGatewayContext: params.resolveGatewayContext,
        resolvePluginRegistry: params.getPluginRegistry,
      });
      if (
        state.cronState.cronEnabled &&
        nextState.cronState.cronEnabled &&
        state.cronState.storePath === nextState.cronState.storePath
      ) {
        const [previous, next] = await Promise.all([
          state.cronState.prepareExitWatcherHandoff?.(),
          nextState.cronState.prepareExitWatcherHandoff?.(),
        ]);
        assertCronReloadCurrent();
        if (previous && next) {
          cronExitWatcherHandoff = { previous, next };
        }
      }
    }

    resetDirectoryCache();

    const channelsToRestart = new Set(plan.restartChannels);
    const restartChannelAccounts = new Map<ChannelKind, Set<string>>(
      [...(plan.restartChannelAccounts ?? [])].map(([channel, accountIds]) => [
        channel,
        new Set(accountIds),
      ]),
    );
    let remainingPlan = { ...plan, reloadPlugins: false };
    let transcriptReadersBefore: string | undefined;
    const prepareConfigEffects: Parameters<
      GatewayReloadHandlerParams["reloadPlugins"]
    >[0]["prepareConfigEffects"] = ({ pluginIds, channels }) => {
      transcriptReadersBefore = describeMemoryTranscriptReaders(params.getPluginRegistry());
      for (const channel of channels) {
        channelsToRestart.delete(channel);
        restartChannelAccounts.delete(channel);
      }
      remainingPlan = {
        ...plan,
        reloadPlugins: false,
        restartChannels: channelsToRestart,
        restartChannelAccounts,
        restartServices: new Set(
          params
            .getPluginRegistry()
            .services.filter(
              (entry) => plan.restartServices?.has(entry.id) && !pluginIds.has(entry.pluginId),
            )
            .map((entry) => entry.id),
        ),
      };
      assertIrreversibleReloadPlanHasRecoveryOwner(remainingPlan, restartRecoveryAvailable);
      const previousConfig = getRuntimeConfig();
      const drain = beginPreparedModelRuntimePluginDrain();
      releasePreparedModelRuntimeDrain = drain.release;
      const retire = () => {
        if (preparedModelRuntimeReplacementGateId) {
          return;
        }
        preparedModelRuntimeReplacementGateId = markPreparedModelRuntimeSnapshotsStale(
          "prepared model runtime owner is stale before plugin replacement",
          { waitForReplacement: true, ...modelRuntime.scope },
        );
        drain.release();
      };
      if (drain.pendingPublication) {
        retire();
      }
      return {
        retire,
        rollback: async () => {
          if (!preparedModelRuntimeReplacementGateId) {
            return;
          }
          await refreshModelRuntimeSnapshots(
            previousConfig,
            () => !reloadSignal.aborted && !isRestartRetryStopped(),
          );
        },
      };
    };
    let runtimeCommitted = false;
    let configCommitFailure: { error: unknown } | undefined;
    const failConfigCommit = (error: unknown): never => {
      configCommitFailure = { error };
      throw error;
    };
    const isLifecycleReloadAborted = () => reloadSignal.aborted;
    const ownsCron = () =>
      !isLifecycleReloadAborted() &&
      !isRestartRetryStopped() &&
      params.getState().cronState === nextState.cronState;
    const isPluginReloadAborted = () =>
      (!runtimeCommitted && !isCurrent()) || isRestartRetryStopped() || isLifecycleReloadAborted();
    let preparedModelRuntimeReplacementGateId: PreparedModelRuntimeReplacementGateId | undefined;
    let releasePreparedModelRuntimeDrain: (() => void) | undefined;
    let recoveryRestartScheduled = false;
    const laneConcurrency = resolveGatewayLaneConcurrency(nextConfig);
    const shouldSkipChannelRestart = isChannelStartupSuppressedByEnvironment(candidateEnv);
    const getChannelAutostartSuppression = () => params.getChannelAutostartSuppression?.() ?? null;
    const commitRuntime = async (runtime?: GatewayRuntimePublication) => {
      if (runtimeCommitted) {
        return;
      }
      let pluginNotificationFailure: { error: unknown } | undefined;
      const commit = async () => {
        if (plan.restartCron) {
          assertCronReloadCurrent();
        }
        publication?.assertInvokerOwned?.();
        if (runtime) {
          runtime.publish();
          params.setState(nextState);
          runtimeCommitted = true;
        }
        nextConfig = publication ? getRuntimeConfig() : nextConfig;
        if (modelRuntime.required) {
          preparedModelRuntimeReplacementGateId = markPreparedModelRuntimeSnapshotsStale(
            "prepared model runtime owner is stale before config publication",
            { waitForReplacement: true, ...modelRuntime.scope },
          );
        } else {
          advancePreparedModelRuntimeConfig(nextConfig);
        }
        if (!runtime) {
          params.setState(nextState);
          runtimeCommitted = true;
        }
        if (plan.reloadHooks) {
          commitHookTransformMappingReload();
        }
        internalHooks?.commit();
        applyGatewayLaneConcurrency(laneConcurrency);
        try {
          runtime?.afterCommit?.();
        } catch (error) {
          pluginNotificationFailure = { error };
          throw error;
        }
        setGatewayRestartPolicy({ allowExternal: isRestartEnabled(nextConfig) });
      };
      try {
        await (publication ? publication.publish(commit, () => runtimeCommitted) : commit());
      } catch (error) {
        if (
          runtimeCommitted &&
          (!pluginNotificationFailure || pluginNotificationFailure.error !== error)
        ) {
          failConfigCommit(error);
        }
        throw error;
      } finally {
        await runAfterPluginLifecycleCommit(async () => {
          try {
            if (runtimeCommitted && plan.restartCron) {
              if (ownsCron()) {
                params.cronReconciliation.invalidate();
                params.onCronRestart?.();
              }
              if (cronExitWatcherHandoff && ownsCron()) {
                await cronExitWatcherHandoff.next.adopt(cronExitWatcherHandoff.previous.current());
                await cronExitWatcherHandoff.previous.stopOwner();
              } else if (state.cronState.cron.stopAndDrain) {
                await state.cronState.cron.stopAndDrain();
              } else {
                state.cronState.cron.stop();
                await state.cronState.stopStreamWatchers();
              }
            }
          } catch (error) {
            failConfigCommit(error);
          }
        });
      }
      await runAfterPluginLifecycleCommit(async () => {
        await reviveAgentDatabasesAfterConfigCommit(listAgentIds(nextConfig), (message) =>
          params.logReload.warn(message),
        );
        if (!ownsCron()) {
          return;
        }
        if (plan.restartCron && ownsCron()) {
          startGatewayCronWithLogging({
            cronState: nextState.cronState,
            cronReconciliation: params.cronReconciliation,
            reason: "reload",
            config: nextConfig,
            logCron: params.logCron,
            onStartError: (err) => {
              if (!ownsCron()) {
                return;
              }
              try {
                scheduleRecoveryRestart("cron reload", err);
              } catch (recoveryError) {
                params.logCron.error(formatErrorMessage(recoveryError));
              }
            },
          });
        }
      });
    };
    const settleRecoveryRestart = (
      restartTransaction: GatewayRestartTransactionResult,
      surface: string,
    ) => {
      if (restartTransaction.status === "recovery-pending" && !restartRecoveryAvailable) {
        restartTransaction.settle("rejected");
        throw new GatewayHotReloadRecoveryError(surface);
      }
      restartTransaction.settle("committed");
      recoveryRestartScheduled = true;
    };
    const rejectGate = (error: unknown) => {
      if (preparedModelRuntimeReplacementGateId) {
        rejectPendingPreparedModelRuntimeReplacement(preparedModelRuntimeReplacementGateId, error);
      }
    };
    const scheduleRecoveryRestart = (surface: string, err?: unknown) => {
      rejectGate(err ?? new Error(`prepared model runtime replacement stopped during ${surface}`));
      if (
        plan.pluginLifecycle &&
        !reloadPlanNeedsRecovery(remainingPlan) &&
        !(err instanceof PluginRuntimeApplicationError && err.details.runtimeRestorationFailed)
      ) {
        const { metadata: _metadata, ...pluginLifecycle } = plan.pluginLifecycle;
        throw new PluginRuntimeApplicationError(
          `Plugin runtime application failed during ${surface}: ${formatErrorMessage(err)}`,
          {
            ...pluginLifecycle,
            pluginIds: [...pluginLifecycle.pluginIds],
            generation: getPluginRuntimeGeneration(),
            phase: runtimeCommitted ? "activate" : "prepare",
            committed: runtimeCommitted,
          },
          { cause: err },
        );
      }
      const detail = err === undefined ? "" : `: ${formatErrorMessage(err)}`;
      if (isRestartRetryStopped()) {
        params.logReload.warn(`${surface} failed during gateway shutdown${detail}`);
        return;
      }
      if (!restartRecoveryAvailable || !params.requestRecoveryRestart) {
        const message = runtimeCommitted
          ? `config hot reload committed with unrecovered ${surface} failure${detail}; gateway restart recovery is unavailable; runtime may be inconsistent`
          : `config hot reload failed before commit during ${surface}${detail}; gateway restart recovery is unavailable`;
        const logFailure = params.logReload.error ?? params.logReload.warn;
        logFailure(message);
        if (runtimeCommitted) {
          throw new GatewayHotReloadRecoveryError(surface);
        }
        if (err instanceof Error) {
          throw err;
        }
        throw new Error(`config hot reload failed before commit during ${surface}${detail}`);
      }
      const recoveryPlan = {
        ...plan,
        restartGateway: true,
        restartReasons: [`hot reload recovery: ${surface}`],
      };
      if (!isCurrent()) {
        params.logReload.warn(
          `${surface} failed after config supersession${detail}; reapply the config or restart the Gateway if the newer reload does not recover it`,
        );
        return;
      }
      const commitState = runtimeCommitted ? "after config commit" : "before config commit";
      params.logReload.warn(`${surface} failed ${commitState}${detail}; restarting gateway`);
      if (recoveryRestartScheduled) {
        return;
      }
      try {
        const restartTransaction = restartCoordinator.requestGatewayRestart(
          recoveryPlan,
          nextConfig,
          {
            prepareRuntimeConfig: publication?.prepareRestartRuntimeConfig,
          },
        );
        settleRecoveryRestart(restartTransaction, surface);
        params.onRecoveryRestartRequired?.(recoveryPlan, publication?.sourceConfig ?? nextConfig);
      } catch (restartError) {
        params.logReload.warn(
          `failed to schedule post-commit gateway restart: ${formatErrorMessage(restartError)}`,
        );
        if (restartError instanceof GatewayHotReloadRecoveryError) {
          throw restartError;
        }
        throw new GatewayHotReloadRecoveryError(surface);
      }
    };
    const cancellationError = () =>
      createReloadCancellationError(!runtimeCommitted && publication?.isCurrent() === false);
    const isReloadOwnerActive = () => !isPluginReloadAborted();
    const reloadRetainedPluginServices = async () => {
      const restartServices = new Set(remainingPlan.restartServices);
      const registry =
        transcriptReadersBefore === undefined ? undefined : params.getPluginRegistry();
      if (registry && describeMemoryTranscriptReaders(registry) !== transcriptReadersBefore) {
        for (const entry of registry.services) {
          if (entry.service.reload?.memoryTranscriptReaders) {
            restartServices.add(entry.id);
          }
        }
      }
      if (!restartServices.size || !isReloadOwnerActive()) {
        return;
      }
      try {
        if (!params.reloadPluginServices) {
          throw new Error("Plugin service reload owner is unavailable");
        }
        await params.reloadPluginServices(nextConfig, restartServices);
      } catch (err) {
        params.logReload.warn(`plugin services reload failed: ${formatErrorMessage(err)}`);
      }
    };
    let pluginReload: GatewayPluginReloadResult | undefined;
    try {
      if (plan.reloadPlugins) {
        pluginReload = await params.reloadPlugins({
          nextConfig,
          sourceConfig: publication ? publication.sourceConfig : nextConfig,
          changedPaths: resolveRuntimeReloadPaths(plan),
          reloadPluginIds: plan.reloadPluginIds,
          restartServiceIds: plan.restartServices,
          pluginLifecycle: plan.pluginLifecycle,
          prepareConfigEffects,
          commitRuntime,
          env: candidateEnv,
          isAborted: isPluginReloadAborted,
          checkpoint: publication?.checkpoint,
          assertInvokerOwned: publication?.assertInvokerOwned,
        });
        if (isPluginReloadAborted()) {
          throw cancellationError();
        }
        params.pruneInactiveChannelAccountState(pluginReload.activeChannels);
      }
    } catch (error) {
      if (
        runtimeCommitted &&
        (configCommitFailure ||
          (error instanceof PluginRuntimeApplicationError &&
            reloadPlanNeedsRecovery(remainingPlan)))
      ) {
        scheduleRecoveryRestart("runtime commit", configCommitFailure?.error ?? error);
        return "applied-restart-required";
      }
      try {
        if (
          !runtimeCommitted &&
          error instanceof PluginRuntimeApplicationError &&
          error.details.runtimeRestorationFailed &&
          isReloadOwnerActive()
        ) {
          scheduleRecoveryRestart("model/reply runtime restoration", error);
        }
        if (
          runtimeCommitted &&
          error instanceof PluginRuntimeApplicationError &&
          error.details.committed &&
          isReloadOwnerActive()
        ) {
          try {
            await refreshModelRuntimeSnapshots(nextConfig, isReloadOwnerActive);
          } catch (refreshError) {
            rejectGate(refreshError);
            throw new PluginRuntimeApplicationError(
              `Plugin model/reply recovery failed: ${formatErrorMessage(refreshError)}. Retry the plugin reload or restart the Gateway. Original failure: ${formatErrorMessage(error)}`,
              error.details,
              {
                cause: new AggregateError(
                  [error, refreshError],
                  "Plugin model/reply recovery failed",
                ),
              },
            );
          }
        }
      } finally {
        rejectGate(error);
        releasePreparedModelRuntimeDrain?.();
        if (runtimeCommitted && error instanceof PluginRuntimeApplicationError) {
          await reloadRetainedPluginServices();
        }
      }
      throw error;
    } finally {
      releasePreparedModelRuntimeDrain?.();
    }
    const waitBeforeCommit = !runtimeCommitted && !preparedModelRuntimeReplacementGateId;
    const channelInput = {
      previousConfig: previousChannelConfig,
      previousSource: previousChannelSource,
      nextSource: publication?.sourceConfig,
      channelsToRestart,
      restartChannelAccounts,
      activePluginChannelsAfterReload: pluginReload?.activeChannels ?? null,
      shouldSkipChannelRestart,
    };
    let preparedChannels: ReturnType<typeof channelReload.prepareGatewayChannelReload> | undefined;
    const drained = new Set<ChannelKind>();
    const waitForChannels = async () => {
      const registry =
        restartChannelAccounts.size && !shouldSkipChannelRestart
          ? params.getPluginRegistry()
          : undefined;
      if (
        preparedChannels &&
        preparedChannels.config === nextConfig &&
        preparedChannels.registry === registry
      ) {
        return preparedChannels;
      }
      preparedChannels = channelReload.prepareGatewayChannelReload(
        { ...channelInput, nextConfig },
        registry,
      );
      const pending = [...preparedChannels.drain].filter((channel) => !drained.has(channel));
      if (pending.length) {
        const waitCancelled = await waitForActiveWorkBeforeChannelReload(
          pending,
          isCurrent,
          !runtimeCommitted,
        );
        if (waitCancelled && isPluginReloadAborted()) {
          const error = cancellationError();
          rejectGate(error);
          throw error;
        }
        for (const channel of pending) {
          drained.add(channel);
        }
      }
      return preparedChannels;
    };
    if (waitBeforeCommit) {
      await waitForChannels();
    }
    try {
      await commitRuntime();
    } catch (err) {
      if (!runtimeCommitted) {
        rejectGate(err);
        throw err;
      }
      scheduleRecoveryRestart("runtime commit", err);
      return "applied-restart-required";
    }

    return await runAfterPluginLifecycleCommit(async () => {
      try {
        if (modelRuntime.required) {
          await mrReload.pruneRemovedProviderModelCatalogs(
            modelRuntime.sourceConfig,
            publication?.sourceConfig ?? nextConfig,
          );
          await refreshModelRuntimeSnapshots(nextConfig);
          modelRuntime.complete();
        }
      } catch (err) {
        if (
          err instanceof PreparedModelRuntimePublicationSupersededError &&
          (publication?.isCurrent() === false || publication?.hasNewerSourceObservation?.())
        ) {
          modelRuntime.defer();
          params.logReload.warn(
            `prepared model runtime reload superseded: ${formatErrorMessage(err)}; rebuilding with the newer config`,
          );
          throw createReloadCancellationError(true);
        }
        scheduleRecoveryRestart("prepared model runtime reload", err);
        return "applied-restart-required";
      } finally {
        await reloadRetainedPluginServices();
      }

      if (!waitBeforeCommit) {
        await waitForChannels();
      }

      if (plan.disposeMcpRuntimes) {
        await disposeMcpRuntimesWithTimeout({
          dispose: () =>
            reloadSessionMcpRuntimes({
              cfg: nextConfig,
              manifestRegistry: params.getPluginMetadataSnapshot?.()?.manifestRegistry,
              reloadPlugins: plan.reloadPlugins,
            }),
          timeoutMs: MCP_RUNTIME_RELOAD_DISPOSE_TIMEOUT_MS,
          onWarn: params.logReload.warn,
        });
      }

      if (plan.reconcileTailscaleSandbox) {
        reconcileTailscaleSandboxRoute(nextConfig.mcp?.apps?.sandboxOrigin);
      }

      if (plan.restartGmailWatcher) {
        const restartAbortController =
          params.createGmailRestartAbortController?.() ?? new AbortController();
        try {
          await params.stopPostReadySidecars?.();
          if (!restartAbortController.signal.aborted) {
            const [{ stopGmailWatcher }, { startGmailWatcherWithLogs }] = await Promise.all([
              import("../hooks/gmail-watcher.js"),
              import("../hooks/gmail-watcher-lifecycle.js"),
            ]);
            if (!restartAbortController.signal.aborted) {
              await stopGmailWatcher().catch((err: unknown) => {
                params.logHooks.warn(`gmail watcher stop failed during reload: ${String(err)}`);
              });
            }
            if (!restartAbortController.signal.aborted) {
              await startGmailWatcherWithLogs({
                cfg: nextConfig,
                log: params.logHooks,
                signal: restartAbortController.signal,
                scheduler: params.scheduler,
                onSkipped: () =>
                  params.logHooks.info(
                    "skipping gmail watcher restart (OPENCLAW_SKIP_GMAIL_WATCHER=1)",
                  ),
              });
            }
          }
        } catch (err) {
          scheduleRecoveryRestart("gmail watcher reload", err);
        } finally {
          params.clearGmailRestartAbortController?.(restartAbortController);
        }
      }

      await channelReload.restartGatewayChannels({
        params,
        prepared: await waitForChannels(),
        isLifecycleReloadAborted,
        getChannelAutostartSuppression,
        scheduleRecoveryRestart,
      });

      if (modelRuntime.refreshContextWindows) {
        try {
          await refreshContextWindowCache(nextConfig);
        } catch (err) {
          scheduleRecoveryRestart("context window cache reload", err);
        }
      }
      if (plan.hotReasons.length > 0) {
        params.logReload.info(`config hot reload applied (${plan.hotReasons.join(", ")})`);
      } else if (plan.noopPaths.length > 0) {
        params.logReload.info(
          `config change applied (dynamic reads: ${plan.noopPaths.join(", ")})`,
        );
      }
      const status = recoveryRestartScheduled ? "applied-restart-required" : "applied";
      return pluginReload?.runtime ? { status, runtime: pluginReload.runtime } : status;
    });
  };

  return {
    ...restartCoordinator,
    applyHotReload,
    hasPendingModelRuntimeReload: modelRuntimeReload.hasPending,
    getDeferredChannelReloads,
  };
}

function describeMemoryTranscriptReaders(registry: PluginRegistry): string {
  const agentIds = new Set<string>();
  for (const { reader } of registry.memoryTranscriptReaders) {
    if (reader.agentIds === "all") {
      return "all";
    }
    for (const agentId of reader.agentIds) {
      agentIds.add(agentId);
    }
  }
  return JSON.stringify([...agentIds].toSorted());
}
