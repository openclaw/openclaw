import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { runOutsideSetupCredentialAccess } from "../agents/auth-profiles/setup-access.js";
import type { ConfigRuntimeEnvPublication } from "../config/config-env-vars.js";
import {
  configSnapshotAuditRecordMatchesPath,
  fingerprintConfigSnapshotAuthoredConfig,
  readLatestConfigSnapshotAuditRecordAsync,
  upsertConfigSnapshotAuditRecordAsync,
} from "../config/config-journal-snapshot.js";
import { capConfigAuditIssues, capConfigAuditPaths } from "../config/io.audit.js";
import { coerceConfig, hashConfigRaw } from "../config/io.read-helpers.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import { configSourceSnapshotsMatch } from "../config/runtime-config-snapshot-match.js";
import { resolveConfigWriteFollowUp } from "../config/runtime-snapshot.js";
import type { RuntimeConfigSnapshotRefreshOptions } from "../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import { createConfigSource } from "../config/source.js";
import {
  findSshMachineWithMovedCredential,
  movedSshCredentialMessage,
} from "../config/ssh-machine-credentials.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayScheduledJob } from "../infra/gateway-scheduler.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { artifactKey } from "../plugins/installs.js";
import {
  getPluginRuntimeGeneration,
  PluginRuntimeApplicationError,
  type PluginLifecycleRuntimeApply,
  type PluginRuntimeApplication,
} from "../plugins/lifecycle.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import {
  capturePluginInvocationGuardScope,
  type PluginInstanceHandle,
} from "../plugins/plugin-instance-scope.js";
import {
  capturePluginLifecycleLeaseScope,
  runAfterPluginLifecycleCommit,
  runOutsidePluginLifecycleLease,
  withPluginLifecycleLeaseAsync,
} from "../plugins/plugin-lifecycle-lease.js";
import {
  createGatewayReloadWaiters,
  retainGatewayRootWorkAdmissionContinuationScope,
} from "../process/gateway-work-admission.js";
import { OpenClawStateLeaseAcquisitionError } from "../state/openclaw-state-lease-error.js";
import { createConfigAppliedRevisionTracker } from "./config-applied-revision.js";
import { diffConfigPaths, diffGatewayConfigPaths } from "./config-diff.js";
import {
  candidateApplications,
  createObservedCandidate,
  formatConfigReloadFailure,
  isConfigReloadSuperseded,
  isDeferredPluginApplication,
  promoteAcceptedConfigSnapshot,
  reportConfigReloadFailure,
  runWithCandidateWaitingRoots,
  settleCandidateApplications,
  transferCandidateApplications,
} from "./config-reload-candidates.js";
import { reconcileInitialConfigSource } from "./config-reload-initial-source.js";
import {
  isNoopGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
  type GatewayReloadPlan,
} from "./config-reload-plan.js";
import { resolveGatewayReloadSettings } from "./config-reload-settings.js";
import { refreshConfigReloadSkills } from "./config-reload-skills.js";
import { appendExternalConfigReloadAudit } from "./config-reload-source-audit.js";
import type {
  GatewayConfigReloader,
  GatewayHotReloadApplication,
} from "./config-reload-status.types.js";
import {
  prepareConfigReloadTarget,
  resolveConfigReloadDelta,
  settleIndependentConfigApplications,
} from "./config-reload-target.js";
import type {
  GatewayConfigReloadTransactionOwnership,
  GatewayConfigReloaderOptions,
  GatewayConfigReloadCandidate,
  PluginInstallRecords,
  VerifiedSshDestinations,
} from "./config-reload.types.js";
import { PluginSelfTurnReloadDeferredError } from "./server-plugin-reload-cleanup.js";
import {
  assertConfigReloadWriteSnapshot,
  assertReloadPublicationCurrent,
  GatewayConfigReloadSupersededError,
} from "./server-reload-contracts.js";

export type { GatewayReloadPlan } from "./config-reload-plan.js";
export type { GatewayConfigReloadTransactionOwnership } from "./config-reload.types.js";

function otherPluginArtifactsChanged(
  previous: PluginInstallRecords,
  next: PluginInstallRecords,
  selected: readonly string[],
) {
  for (const id of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (!selected.includes(id) && artifactKey(previous[id]) !== artifactKey(next[id])) {
      return true;
    }
  }
  return false;
}

const MISSING_CONFIG_RETRY_DELAY_MS = 150;
const MISSING_CONFIG_MAX_RETRIES = 2;
const LEASE_PENDING_ACKNOWLEDGEMENT_MS = 5_000;
const LEASE_RETRY_INITIAL_DELAY_MS = 250;
const LEASE_RETRY_MAX_DELAY_MS = 5_000;

export function startGatewayConfigReloader(
  opts: GatewayConfigReloaderOptions,
): GatewayConfigReloader {
  const runInReloadContext = AsyncLocalStorage.snapshot();
  const initialSourceConfig = opts.initialCompareConfig ?? opts.initialConfig;
  let currentConfig = opts.initialConfig;
  let currentCompareConfig = initialSourceConfig;
  let deferredRestartRuntimeBaseline:
    | { compareConfig: OpenClawConfig; installRecords: PluginInstallRecords }
    | undefined;
  let currentSourceConfig = initialSourceConfig;
  let currentSshSource =
    opts.initialSshSource ?? coerceConfig(opts.initialAuthoredConfig).gateway?.nodes?.ssh;
  const acceptedSshSource = (): OpenClawConfig => {
    const machines = currentSourceConfig.gateway?.nodes?.ssh;
    if (!machines || !currentSshSource) {
      return currentSourceConfig;
    }
    const ssh = Object.fromEntries(
      Object.entries(machines).map(([name, settings]) => {
        const authored = currentSshSource?.[name];
        return [
          name,
          authored
            ? {
                ...settings,
                ...authored,
                host: settings.host,
                port: settings.port,
                user: settings.user,
              }
            : settings,
        ];
      }),
    );
    return {
      ...currentSourceConfig,
      gateway: {
        ...currentSourceConfig.gateway,
        nodes: { ...currentSourceConfig.gateway?.nodes, ssh },
      },
    };
  };
  let currentRawHash = opts.initialSnapshotRawHash;
  let lastObservedRawHash = opts.initialSnapshotRawHash;
  let currentFingerprintedAuthoredConfig: unknown;
  let currentRuntimeEnvSourceConfig = initialSourceConfig;
  let currentReapplyRuntimeOverlays = (config: OpenClawConfig) => config;
  let currentRuntimeRefresh: RuntimeConfigSnapshotRefreshOptions | undefined;
  const resolveSettings = (config: OpenClawConfig) =>
    resolveGatewayReloadSettings(config, opts.testDebounceMs);
  let settings = resolveSettings(currentConfig);
  let reloadJob: GatewayScheduledJob | null = null;
  let leaseRetryDelayMs = 0;
  let pending = false;
  let running = false;
  let stopped = false;
  let initialized = false;
  let readyCompleted = false;
  let initialReconcile: Promise<void> | undefined;
  let wakeStartup: (() => void) | undefined;
  const wakeStartupDrain = () => {
    wakeStartup?.();
    wakeStartup = undefined;
  };
  const lifecycle = new AbortController();
  const withRestartPreparation = <T>(
    ownership: GatewayConfigReloadTransactionOwnership,
    checkpointOwned: (assertOwned: () => void) => Promise<void>,
    run: (ownership: GatewayConfigReloadTransactionOwnership) => Promise<T>,
  ): Promise<T> =>
    runOutsidePluginLifecycleLease(() =>
      withPluginLifecycleLeaseAsync(
        { signal: lifecycle.signal, processBound: true },
        async (lease) => {
          const current = {
            ...ownership,
            assertInvokerOwned: () => lease.assertCurrent(),
            checkpoint: async () => {
              await lease.assertOwned();
              await checkpointOwned(() => lease.assertCurrent());
            },
          };
          await current.checkpoint();
          return run(current);
        },
      ),
    );
  let watcherReload: Promise<void> | undefined;
  const activeReloads = new Set<Promise<unknown>>();
  let pluginOperationTail: Promise<unknown> = Promise.resolve();
  let missingConfigRetries = 0;
  const waiters = createGatewayReloadWaiters();
  let pendingInProcessConfig: GatewayConfigReloadCandidate | null = null;
  let activeConfigCandidate: GatewayConfigReloadCandidate | null = null;
  let retryCandidate: GatewayConfigReloadCandidate | null = null;
  let acceptedSourceSnapshot: ConfigFileSnapshot | undefined;
  let lastSourceOnly:
    | {
        hash: string | null;
        config: OpenClawConfig;
        sourceConfig: OpenClawConfig;
        reapplyRuntimeOverlays: GatewayConfigReloadTransactionOwnership["reapplyRuntimeOverlays"];
        runtimeRefresh?: RuntimeConfigSnapshotRefreshOptions;
      }
    | undefined;

  const assertSourceLive = () => {
    if (stopped) {
      throw new GatewayConfigReloadSupersededError();
    }
  };
  const appendExternalAudit = appendExternalConfigReloadAudit.bind(undefined, opts.watchPath);
  const describeAuditChange = (paths: string[]) =>
    paths.length ? { changedPaths: capConfigAuditPaths(paths) } : { opaqueChange: true as const };

  let currentSnapshotSlot: Awaited<ReturnType<typeof readLatestConfigSnapshotAuditRecordAsync>> =
    null;

  const readSnapshotSlot = () =>
    readLatestConfigSnapshotAuditRecordAsync(undefined, assertSourceLive);
  const matchingSnapshot = (slot: typeof currentSnapshotSlot) =>
    configSnapshotAuditRecordMatchesPath(slot, opts.watchPath) ? slot : null;
  const updateAcceptedSnapshot = async (rawHash: string, authoredConfig: unknown) => {
    const fingerprinted = await fingerprintConfigSnapshotAuthoredConfig(authoredConfig);
    const updatedSlot = await upsertConfigSnapshotAuditRecordAsync(
      {
        configPath: opts.watchPath,
        rawHash,
        authoredConfig,
        expectedSnapshot: currentSnapshotSlot,
      },
      assertSourceLive,
    );
    currentRawHash = rawHash;
    currentFingerprintedAuthoredConfig = fingerprinted;
    if (updatedSlot) {
      currentSnapshotSlot = updatedSlot;
      return;
    }
    currentSnapshotSlot = await readSnapshotSlot();
    const accepted = matchingSnapshot(currentSnapshotSlot);
    if (accepted) {
      currentRawHash = accepted.rawHash;
      currentFingerprintedAuthoredConfig = accepted.fingerprintedAuthoredConfig;
    }
  };

  const readCurrentInstallRecords = () =>
    withPluginCache(createPluginCache(), loadInstalledPluginIndexInstallRecords);
  let currentPluginInstallRecords: PluginInstallRecords = {};
  let pluginDrainRetry: AbortController | undefined;
  let drainedPluginInstances: GatewayReloadPlan["drainedPluginInstances"];
  let deferredPluginApplication:
    | {
        snapshot: ConfigFileSnapshot;
        error: PluginRuntimeApplicationError;
        independentApplied?: true;
        readyIds?: string[];
      }
    | undefined;
  const clearDeferredPluginApplication = () => {
    pluginDrainRetry?.abort();
    pluginDrainRetry = undefined;
    drainedPluginInstances = undefined;
    deferredPluginApplication = undefined;
  };
  const retryDeferredPlugins = (drained?: readonly PluginInstanceHandle[]) => {
    pluginDrainRetry = undefined;
    drainedPluginInstances = drained && new Set(drained);
    deferredPluginApplication = undefined;
    acceptedSourceSnapshot = undefined;
    schedule();
  };
  const readPluginInstallRecords = opts.readPluginInstallRecords ?? readCurrentInstallRecords;
  const appliedRevision = createConfigAppliedRevisionTracker({
    onConfigApplied: (plan, nextConfig) =>
      runAfterPluginLifecycleCommit(() => opts.onConfigApplied?.(plan, nextConfig)),
    onRevisionApplied: opts.onConfigRevisionApplied,
  });

  const clearReloadTimer = () => {
    reloadJob?.cancel();
    reloadJob = null;
  };
  const schedule = (wait = pendingInProcessConfig ? 0 : settings.debounceMs) => {
    if (stopped || !initialized || opts.scheduler.signal.aborted) {
      return;
    }
    reloadJob = runInReloadContext(() =>
      opts.scheduler.schedule({
        id: "config:reload",
        delayMs: Math.max(wait, leaseRetryDelayMs),
        run: startTrackedReload,
      }),
    );
  };

  const applySnapshot = async (
    sourceSnapshot: ConfigFileSnapshot,
    candidate: GatewayConfigReloadCandidate | null,
    initialEpoch: number,
    {
      pluginLifecycle,
      onRuntimeCommitted,
      assertInvokerOwned: pluginInvokerGuard,
    }: {
      pluginLifecycle?: GatewayReloadPlan["pluginLifecycle"];
      onRuntimeCommitted?: () => void;
      assertInvokerOwned?: () => void;
    },
  ) => {
    const carriedSshWrites = candidate?.carriedSshWrites;
    const authoredSource = sourceSnapshot.authoredConfig ?? coerceConfig(sourceSnapshot.parsed);
    if (currentSourceConfig.gateway?.nodes?.ssh) {
      const moved = findSshMachineWithMovedCredential({
        snapshot: {
          config: currentSourceConfig,
          sourceConfig: currentSourceConfig,
          authoredConfig: acceptedSshSource(),
        },
        submitted: authoredSource.gateway?.nodes?.ssh
          ? authoredSource
          : sourceSnapshot.sourceConfig,
        effective: sourceSnapshot.sourceConfig,
        external: true,
        verified:
          candidate?.origin === "write"
            ? candidate.runtimeRefresh?.verifiedSshDestinations
            : undefined,
      });
      if (moved !== undefined) {
        throw new Error(movedSshCredentialMessage(moved));
      }
    }
    const { hash: persistedHash } = sourceSnapshot;
    const { afterWrite, runtimeRefresh, application } = candidate ?? {};
    const acceptedRefresh = runtimeRefresh?.verifiedSshDestinations
      ? { ...runtimeRefresh, verifiedSshDestinations: undefined }
      : runtimeRefresh;
    const supersededSshWrites = new Set<VerifiedSshDestinations>();
    const settleRuntimeApplication = (result: GatewayHotReloadApplication = "applied") => {
      const status = typeof result === "string" ? result : result.status;
      if (candidate?.carriedApplications && supersededSshWrites.size) {
        candidate.carriedApplications = candidate.carriedApplications.filter((claim) => {
          if (
            !claim.verifiedSshDestinations ||
            !supersededSshWrites.has(claim.verifiedSshDestinations)
          ) {
            return true;
          }
          claim.settle("superseded");
          return false;
        });
      }
      settleCandidateApplications(
        candidate,
        opts.hasOutstandingGatewayRestart?.() ? "applied-restart-required" : status,
      );
    };
    let observedInstallRecords: PluginInstallRecords | undefined;
    let committedRuntimeConfig: OpenClawConfig | null = null;
    const isCurrent = () => {
      if (stopped) {
        return false;
      }
      const pendingWrite = pendingInProcessConfig;
      return !(
        committedRuntimeConfig === null &&
        !pluginLifecycle &&
        candidate?.origin !== "write" &&
        pendingWrite &&
        (pendingWrite.application || pendingWrite.carriedApplications?.length) &&
        configSourceSnapshotsMatch(sourceSnapshot, pendingWrite.snapshot)
      );
    };
    const assertInvokerOwned = () => {
      if (!committedRuntimeConfig) {
        pluginInvokerGuard?.();
      }
    };
    const assertPublication = (assertOwned: () => void) => {
      assertOwned();
      assertReloadPublicationCurrent(isCurrent(), false);
    };
    const assertCurrent = () => assertPublication(assertInvokerOwned);
    const checkpointOwned = async (assertOwned: () => void) => assertPublication(assertOwned);
    const checkpoint = () => checkpointOwned(assertInvokerOwned);
    const completeApplication = (runtime?: PluginRuntimeApplication) => {
      if (isCurrent() && source.observation.revision === initialEpoch) {
        clearReloadTimer();
        pending = false;
        leaseRetryDelayMs = 0;
        source.accept(initialEpoch);
      }
      return { runtime, isCurrent, sourceAccepted: true };
    };
    assertInvokerOwned();
    try {
      observedInstallRecords = await readPluginInstallRecords();
    } catch (err) {
      opts.log.warn(`config reload plugin install record check failed: ${String(err)}`);
    }
    await checkpoint();
    await application?.prepare?.(assertCurrent);
    await checkpoint();
    const followUp = resolveConfigWriteFollowUp(pluginLifecycle ? undefined : afterWrite);
    const deferred = pluginDrainRetry ? deferredPluginApplication : undefined;
    const requested = pluginLifecycle
      ? !pluginLifecycle.waitForDrain &&
        (pluginLifecycle.reason === "enable" ||
          pluginLifecycle.reason === "install" ||
          pluginLifecycle.reason === "reload")
        ? pluginLifecycle.pluginIds
        : undefined
      : deferred?.readyIds &&
          !deferred.independentApplied &&
          configSourceSnapshotsMatch(sourceSnapshot, deferred.snapshot)
        ? deferred.readyIds
        : undefined;
    const activationIds =
      deferred &&
      requested &&
      observedInstallRecords &&
      !otherPluginArtifactsChanged(
        currentPluginInstallRecords,
        observedInstallRecords,
        pluginLifecycle ? requested : [],
      )
        ? requested
        : undefined;
    let nextPluginInstallRecords = observedInstallRecords ?? currentPluginInstallRecords;
    const target = await prepareConfigReloadTarget({
      opts,
      sourceSnapshot,
      candidate,
      deferred: !pluginLifecycle || activationIds ? deferred : undefined,
      activationIds,
      mixedEdit: !pluginLifecycle && activationIds !== undefined,
      followUp,
      currentConfig,
      currentCompareConfig,
      currentRuntimeEnvSourceConfig,
    });
    assertSourceLive();
    assertInvokerOwned();
    const {
      independent,
      preparedCandidate,
      nextConfig,
      nextSourceConfig,
      nextCompareConfig,
      nextConfigRevisionHash,
    } = target;
    let publishedRuntimeEnv: ConfigRuntimeEnvPublication | undefined;
    let runtimeEnvCommitted = false;
    const nextSettings = resolveSettings(nextConfig);
    const commitPublishedRuntimeEnv = () => {
      runtimeEnvCommitted = true;
      publishedRuntimeEnv?.commit();
      publishedRuntimeEnv = undefined;
    };
    const publishRuntimeBaseline = (config: OpenClawConfig, next = resolveSettings(config)) => {
      currentConfig = config;
      currentCompareConfig = nextCompareConfig;
      currentRuntimeEnvSourceConfig = nextSourceConfig;
      currentReapplyRuntimeOverlays = ownership.reapplyRuntimeOverlays;
      currentRuntimeRefresh = acceptedRefresh;
      currentPluginInstallRecords = nextPluginInstallRecords;
      settings = next;
    };
    const ownership: GatewayConfigReloadTransactionOwnership = {
      isCurrent,
      hasNewerSourceObservation: () => source.observation.revision > initialEpoch,
      checkpoint,
      withRestartPreparation: (run) => withRestartPreparation(ownership, checkpointOwned, run),
      assertInvokerOwned,
      reapplyRuntimeOverlays: preparedCandidate?.reapplyRuntimeOverlays ?? ((config) => config),
      ...(preparedCandidate?.runtimeEnv ? { runtimeEnv: preparedCandidate.runtimeEnv } : {}),
      ...(carriedSshWrites?.length
        ? {
            carriedSshWrites,
            supersedeSshWrite: (write) => {
              supersededSshWrites.add(write);
            },
          }
        : {}),
      ...(runtimeRefresh ? { runtimeRefresh } : {}),
      publishRuntimeEnv: () => {
        assertCurrent();
        if (runtimeEnvCommitted) {
          return;
        }
        publishedRuntimeEnv ??= preparedCandidate?.runtimeEnv?.publish();
      },
      rollbackRuntimeEnv: () => {
        if (runtimeEnvCommitted) {
          return;
        }
        publishedRuntimeEnv?.();
        publishedRuntimeEnv = undefined;
      },
      commitRuntimeEnv: commitPublishedRuntimeEnv,
      markRuntimeCommitted: (runtimeConfig, plan) => {
        commitPublishedRuntimeEnv();
        onRuntimeCommitted?.();
        runAfterPluginLifecycleCommit(() => opts.onRuntimeConfigCommitted?.(plan, runtimeConfig));
        committedRuntimeConfig = runtimeConfig;
        deferredRestartRuntimeBaseline = undefined;
        acceptedSourceSnapshot = undefined;
        if (!independent) {
          currentSourceConfig = nextSourceConfig;
          currentSshSource = authoredSource.gateway?.nodes?.ssh;
        }
        publishRuntimeBaseline(runtimeConfig);
        appliedRevision.defer(plan, nextConfigRevisionHash);
      },
    };
    if (independent && !pluginLifecycle) {
      nextPluginInstallRecords = currentPluginInstallRecords;
    }
    await checkpoint();
    const { changedPaths, buildPlan } = resolveConfigReloadDelta(
      target,
      currentConfig,
      currentCompareConfig,
      currentPluginInstallRecords,
      nextPluginInstallRecords,
    );
    await appliedRevision.flush(currentConfig);
    await checkpoint();
    let publishedSource: { rollback: () => Promise<void>; commit?: () => void } | undefined;
    const revertsDeferredRestart =
      deferredRestartRuntimeBaseline !== undefined &&
      !pluginLifecycle &&
      !independent &&
      followUp.mode === "auto" &&
      opts.canRetireDeferredRestart?.() === true &&
      diffConfigPaths(deferredRestartRuntimeBaseline.installRecords, nextPluginInstallRecords)
        .length === 0 &&
      diffGatewayConfigPaths(
        deferredRestartRuntimeBaseline.compareConfig,
        nextCompareConfig,
        listConfigReloadRefinementPrefixes(),
      ).changedPaths.length === 0;
    const unchanged = (changedPaths.length === 0 || revertsDeferredRestart) && !pluginLifecycle;
    const runtimeConfig = unchanged && !revertsDeferredRestart ? currentConfig : nextConfig;
    const publishSource =
      unchanged && opts.onEffectiveConfigUnchanged
        ? async () => {
            publishedSource ??= await opts.onEffectiveConfigUnchanged!(
              runtimeConfig,
              ownership,
              nextSourceConfig,
            );
          }
        : undefined;
    const commitReloadBaseline = async (runtimeApplied = true) => {
      await checkpoint();
      await appliedRevision.flush(currentConfig);
      await checkpoint();
      const notifyCommitted = () =>
        runAfterPluginLifecycleCommit(async () => {
          opts.log.info(
            `config source revision ${initialEpoch} accepted (${candidate?.origin ?? "file"})`,
          );
          opts.onReloadEnabledChange?.(nextSettings.mode !== "off");
          if (changedPaths.length > 0) {
            opts.onConfigCandidateCommitted?.({
              path: opts.watchPath,
              persistedHash: persistedHash ?? null,
              changedPaths,
            });
          }
          if (runtimeApplied && !unchanged) {
            try {
              await refreshConfigReloadSkills(currentConfig);
            } catch (error) {
              opts.log.warn(
                `config applied, but skills discovery refresh failed: ${String(error)}`,
              );
            }
          }
        });
      try {
        await opts.onConfigAccepted?.(
          committedRuntimeConfig ?? runtimeConfig,
          ownership,
          nextSourceConfig,
          {
            runtimeApplied,
            ...(publishSource ? { publishSource } : {}),
            ...(revertsDeferredRestart ? { revertsDeferredRestart } : {}),
          },
        );
        await checkpoint();
        if (!publishedSource) {
          await publishSource?.();
        }
        await checkpoint();
        await updateAcceptedSnapshot(hashConfigRaw(sourceSnapshot.raw), sourceSnapshot.parsed);
        await checkpoint();
        currentSourceConfig = nextSourceConfig;
        currentSshSource = authoredSource.gateway?.nodes?.ssh;
        acceptedSourceSnapshot = sourceSnapshot;
        if (!runtimeApplied) {
          lastSourceOnly = {
            hash: persistedHash ?? null,
            config: nextConfig,
            sourceConfig: nextSourceConfig,
            reapplyRuntimeOverlays: ownership.reapplyRuntimeOverlays,
            runtimeRefresh: acceptedRefresh,
          };
          await notifyCommitted();
          return;
        }
        ownership.publishRuntimeEnv();
        if (persistedHash === lastSourceOnly?.hash) {
          lastSourceOnly = undefined;
        }
        if (!committedRuntimeConfig) {
          publishRuntimeBaseline(runtimeConfig, nextSettings);
        }
        commitPublishedRuntimeEnv();
      } catch (error) {
        ownership.rollbackRuntimeEnv();
        await publishedSource?.rollback();
        throw error;
      }
      await notifyCommitted();
    };
    if (unchanged) {
      if (
        !revertsDeferredRestart &&
        candidate &&
        acceptedSourceSnapshot &&
        persistedHash !== lastSourceOnly?.hash &&
        configSourceSnapshotsMatch(sourceSnapshot, acceptedSourceSnapshot) &&
        followUp.mode === "auto" &&
        !runtimeRefresh?.includeAuthStoreRefs &&
        !runtimeRefresh?.requireImmediateApplication &&
        !runtimeRefresh?.verifiedSshDestinations &&
        !carriedSshWrites?.length &&
        !candidateApplications(candidate).some(
          (claim) => claim.prepare || claim.requireImmediateApplication,
        )
      ) {
        await acceptCurrentRuntimeEcho(initialEpoch, sourceSnapshot, true, assertInvokerOwned);
        settleRuntimeApplication();
        return completeApplication();
      }
      await commitReloadBaseline();
      if (revertsDeferredRestart) {
        deferredRestartRuntimeBaseline = undefined;
      }
      clearDeferredPluginApplication();
      publishedSource?.commit?.();
      opts.onConfigRevisionApplied?.(nextConfigRevisionHash);
      settleRuntimeApplication();
      return completeApplication();
    }

    opts.log.info(
      changedPaths.length > 0
        ? `config change detected; evaluating reload (${changedPaths.join(", ")})`
        : "plugin metadata changed with identical config; applying plugin lifecycle",
    );
    const acceptSourceOnly = async (message: string) => {
      opts.log.info(message);
      await commitReloadBaseline(false);
      settleCandidateApplications(candidate, "failed");
      return completeApplication();
    };
    if (followUp.mode === "none") {
      return acceptSourceOnly(`config reload skipped by writer intent (${followUp.reason})`);
    }
    const plan = await buildPlan(pluginLifecycle);
    if (!pluginLifecycle) {
      plan.drainedPluginInstances = drainedPluginInstances;
    }
    await checkpoint();
    if (nextSettings.mode === "off" && !pluginLifecycle) {
      return acceptSourceOnly("config reload disabled (gateway.reload.mode=off)");
    }
    if (followUp.requiresRestart) {
      plan.restartGateway = true;
      plan.restartReasons.push(followUp.reason);
    }
    if (application?.requireImmediateApplication && (plan.restartGateway || plan.reloadPlugins)) {
      throw new Error(
        "The plugin or restart requirement changed before activation. Complete that update separately, then retry the saved sign-in.",
      );
    }
    if (plan.restartGateway) {
      await opts.onConfigChange?.(plan, nextConfig);
      const baseline = opts.hasOutstandingGatewayRestart?.()
        ? opts.canRetireDeferredRestart?.()
          ? deferredRestartRuntimeBaseline
          : undefined
        : { compareConfig: currentCompareConfig, installRecords: currentPluginInstallRecords };
      await opts.onRestart(plan, nextConfig, ownership, nextSourceConfig);
      await commitReloadBaseline();
      deferredRestartRuntimeBaseline = followUp.requiresRestart ? undefined : baseline;
      settleCandidateApplications(candidate, "restart-pending");
      return completeApplication();
    }

    if (
      !independent &&
      !pluginLifecycle &&
      deferred &&
      deferredPluginApplication === deferred &&
      configSourceSnapshotsMatch(sourceSnapshot, deferred.snapshot)
    ) {
      if (deferred.independentApplied) {
        for (const claim of candidateApplications(candidate)) {
          if (claim.isCarriedBy?.(currentRuntimeEnvSourceConfig)) {
            claim.settle("applied");
          }
        }
      }
      throw deferred.error;
    }
    if (!independent) {
      clearDeferredPluginApplication();
    }
    const applyRuntime = isNoopGatewayReloadPlan(plan) ? opts.onNoopConfigCommit : opts.onHotReload;
    await opts.onConfigChange?.(plan, nextConfig);
    let applicationStatus: void | GatewayHotReloadApplication;
    try {
      applicationStatus = await applyRuntime(plan, nextConfig, ownership, nextSourceConfig);
    } catch (error) {
      ownership.rollbackRuntimeEnv();
      if (!pluginLifecycle && isDeferredPluginApplication(error)) {
        const { instances, retirements } = error.cause;
        const readyIds = instances
          .filter((instance) => !instance.retainedWorkCount && !instance.ordinaryCallCount)
          .map((instance) => instance.pluginId);
        deferredPluginApplication = { snapshot: sourceSnapshot, error };
        if (
          !independent &&
          !retirements.length &&
          readyIds.length &&
          readyIds.length < instances.length
        ) {
          deferredPluginApplication.readyIds = readyIds;
          pending = true;
        }
      }
      throw error;
    }
    await checkpoint();
    await appliedRevision.apply(plan, nextConfig, nextConfigRevisionHash);
    const runtime =
      typeof applicationStatus === "object" && applicationStatus.status === "applied"
        ? applicationStatus.runtime
        : undefined;
    if (independent && deferred) {
      deferredRestartRuntimeBaseline = undefined;
      ownership.publishRuntimeEnv();
      commitPublishedRuntimeEnv();
      currentConfig = committedRuntimeConfig ?? nextConfig;
      currentCompareConfig = nextCompareConfig;
      currentRuntimeEnvSourceConfig = nextSourceConfig;
      if (deferredPluginApplication === deferred) {
        deferred.snapshot = sourceSnapshot;
        deferred.independentApplied = true;
      }
      settleIndependentConfigApplications(
        candidate,
        nextSourceConfig,
        applicationStatus,
        deferred.error.message,
      );
      if (runtime) {
        currentPluginInstallRecords = nextPluginInstallRecords;
      }
      return { runtime, isCurrent, sourceAccepted: false };
    }
    await commitReloadBaseline();
    deferredRestartRuntimeBaseline = undefined;
    settleRuntimeApplication(applicationStatus ?? "applied");
    return completeApplication(runtime);
  };

  const runWithWaitingWriters = <T>(
    run: () => Promise<T>,
    candidate?: GatewayConfigReloadCandidate | null,
  ) => waiters.run(() => runWithCandidateWaitingRoots(run, candidate));

  const runAcceptedTransaction = async (
    run: () => Promise<void>,
    candidate?: GatewayConfigReloadCandidate,
  ) => {
    const runTransaction = opts.runTransaction;
    const transaction = () => runWithWaitingWriters(run, candidate);
    await runOutsideSetupCredentialAccess(() =>
      runTransaction ? runTransaction(transaction) : transaction(),
    );
  };

  const acceptCurrentRuntimeEcho = async (
    transactionEpoch: number,
    snapshot: ConfigFileSnapshot,
    runtimeApplied: boolean,
    assertLeaseOwned: () => void,
  ) => {
    const sourceOnly = runtimeApplied ? undefined : lastSourceOnly;
    const runtimeRefresh = runtimeApplied ? currentRuntimeRefresh : sourceOnly?.runtimeRefresh;
    const checkpointOwned = async (assertOwned: () => void) => {
      if (stopped || source.observation.revision !== transactionEpoch) {
        throw new GatewayConfigReloadSupersededError();
      }
      assertOwned();
    };
    const ownership: GatewayConfigReloadTransactionOwnership = {
      isCurrent: () => !stopped && source.observation.revision === transactionEpoch,
      hasNewerSourceObservation: () => source.observation.revision > transactionEpoch,
      checkpoint: () => checkpointOwned(assertLeaseOwned),
      withRestartPreparation: (run) => withRestartPreparation(ownership, checkpointOwned, run),
      reapplyRuntimeOverlays: sourceOnly?.reapplyRuntimeOverlays ?? currentReapplyRuntimeOverlays,
      publishRuntimeEnv: () => {},
      rollbackRuntimeEnv: () => {},
      commitRuntimeEnv: () => {},
      ...(runtimeRefresh ? { runtimeRefresh } : {}),
      markRuntimeCommitted: () => {},
    };
    await appliedRevision.flush(currentConfig);
    assertLeaseOwned();
    if (!ownership.isCurrent()) {
      throw new GatewayConfigReloadSupersededError();
    }
    await opts.onConfigAccepted?.(
      sourceOnly?.config ?? currentConfig,
      ownership,
      sourceOnly?.sourceConfig ?? currentSourceConfig,
      { runtimeApplied },
    );
    assertLeaseOwned();
    if (!ownership.isCurrent()) {
      throw new GatewayConfigReloadSupersededError();
    }
    if (snapshot.valid && typeof snapshot.hash === "string") {
      await updateAcceptedSnapshot(hashConfigRaw(snapshot.raw), snapshot.parsed);
    }
  };

  const runReload = async (assertLeaseOwned: () => void) => {
    if (stopped) {
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = false;
    clearReloadTimer();
    const pendingWrite = pendingInProcessConfig;
    const savedCandidate = pendingWrite ?? retryCandidate;
    let attemptedCandidate = savedCandidate;
    let attemptedHash = savedCandidate?.persistedHash;
    const applyReload = (
      snapshot: ConfigFileSnapshot,
      epoch: number,
      candidate: GatewayConfigReloadCandidate | null,
    ) =>
      runAcceptedTransaction(async () => {
        if (pendingWrite) {
          assertConfigReloadWriteSnapshot(snapshot);
          if (
            source.observation.writerRevision > epoch ||
            snapshot.hash !== pendingWrite.persistedHash ||
            diffConfigPaths(snapshot.sourceConfig, pendingWrite.compareConfig).length > 0
          ) {
            throw new GatewayConfigReloadSupersededError();
          }
        }
        const applied = await applySnapshot(snapshot, candidate, epoch, {
          assertInvokerOwned: assertLeaseOwned,
        });
        activeConfigCandidate = null;
        if (candidate) {
          await source.acceptPaths(snapshot.includedPaths ?? []);
        }
        if (applied.sourceAccepted && applied.isCurrent()) {
          await promoteAcceptedConfigSnapshot(
            snapshot,
            candidate?.origin === "write" ? "in-process-write" : "valid-config",
            opts,
          );
        }
      }, candidate ?? undefined);
    try {
      if (pendingWrite) {
        pendingInProcessConfig = null;
        activeConfigCandidate = pendingWrite;
        missingConfigRetries = 0;
        await applyReload(pendingWrite.snapshot, pendingWrite.epoch, pendingWrite);
        return;
      }
      const transactionEpoch = source.observation.revision;
      const snapshot = await source.readSnapshot();
      attemptedHash = snapshot.hash;
      if (source.observation.revision !== transactionEpoch) {
        throw new GatewayConfigReloadSupersededError();
      }
      if (!snapshot.exists) {
        if (missingConfigRetries < MISSING_CONFIG_MAX_RETRIES) {
          missingConfigRetries += 1;
          source.observe();
          opts.log.info(
            `config reload retry (${missingConfigRetries}/${MISSING_CONFIG_MAX_RETRIES}): config file not found`,
          );
          schedule(MISSING_CONFIG_RETRY_DELAY_MS);
        } else {
          opts.log.warn("config reload skipped (config file not found)");
          settleCandidateApplications(savedCandidate, "failed");
        }
        await appliedRevision.flush(currentConfig);
        return;
      }
      missingConfigRetries = 0;
      await source.observePaths(snapshot.includedPaths ?? []);
      const observedRawHash = hashConfigRaw(snapshot.raw);
      const previousObservedRawHash = lastObservedRawHash;
      const newObservedRawHash = observedRawHash !== previousObservedRawHash;
      lastObservedRawHash = observedRawHash;
      if (
        savedCandidate &&
        snapshot.valid &&
        configSourceSnapshotsMatch(snapshot, savedCandidate.snapshot)
      ) {
        retryCandidate = null;
        activeConfigCandidate = savedCandidate;
        await applyReload(snapshot, transactionEpoch, savedCandidate);
        return;
      }
      let observedCandidate: GatewayConfigReloadCandidate | null = null;
      if (retryCandidate === savedCandidate) {
        observedCandidate = createObservedCandidate(snapshot, transactionEpoch, [savedCandidate]);
        retryCandidate = null;
      }
      attemptedCandidate = observedCandidate;
      activeConfigCandidate = observedCandidate;
      if (
        !observedCandidate &&
        acceptedSourceSnapshot &&
        configSourceSnapshotsMatch(snapshot, acceptedSourceSnapshot)
      ) {
        await runAcceptedTransaction(() =>
          acceptCurrentRuntimeEcho(
            transactionEpoch,
            snapshot,
            snapshot.hash !== lastSourceOnly?.hash,
            assertLeaseOwned,
          ),
        );
        source.accept(transactionEpoch);
        if (snapshot.valid) {
          await source.acceptPaths(snapshot.includedPaths ?? []);
        }
        return;
      }
      acceptedSourceSnapshot = undefined;
      if (!snapshot.valid) {
        const issues = formatConfigIssueLines(snapshot.issues, "", { normalizeRoot: true });
        if (newObservedRawHash) {
          await appendExternalAudit({
            detectedBy: "watch",
            previousHash: previousObservedRawHash,
            nextHash: observedRawHash,
            valid: false,
            issues: capConfigAuditIssues(issues),
          });
        }
        opts.log.warn(`config reload skipped (invalid config): ${issues.join(", ")}`);
        await appliedRevision.flush(currentConfig);
        return;
      }
      const externalChangedPaths = diffConfigPaths(currentSourceConfig, snapshot.sourceConfig);
      const fingerprintedAuthoredChangedPaths = diffConfigPaths(
        currentFingerprintedAuthoredConfig,
        await fingerprintConfigSnapshotAuthoredConfig(snapshot.parsed),
      );
      const journalChangedPaths = [
        ...new Set([...externalChangedPaths, ...fingerprintedAuthoredChangedPaths]),
      ];
      const matchingWriterSlot = matchingSnapshot(await readSnapshotSlot());
      if (
        newObservedRawHash &&
        (observedRawHash === currentRawHash || matchingWriterSlot?.rawHash !== observedRawHash)
      ) {
        await appendExternalAudit({
          detectedBy: "watch",
          previousHash: previousObservedRawHash,
          nextHash: observedRawHash,
          valid: true,
          ...describeAuditChange(journalChangedPaths),
        });
      }
      await applyReload(snapshot, transactionEpoch, observedCandidate);
      if (!observedCandidate) {
        await source.acceptPaths(snapshot.includedPaths ?? []);
      }
    } catch (err) {
      const superseded = isConfigReloadSuperseded(err);
      if (superseded && pendingWrite && source.observation.revision > pendingWrite.epoch) {
        pending = true;
      }
      if (superseded && pendingInProcessConfig) {
        pendingInProcessConfig.carriedApplications = [
          ...(pendingInProcessConfig.carriedApplications ?? []),
          ...transferCandidateApplications(
            attemptedCandidate,
            pendingInProcessConfig.compareConfig,
            (pendingInProcessConfig.carriedSshWrites ??= []),
          ),
        ];
      }
      if (attemptedCandidate && !pendingInProcessConfig && !retryCandidate) {
        const saved = attemptedCandidate === savedCandidate;
        const current = source.observation.writerRevision <= attemptedCandidate.epoch;
        if (saved ? !pendingWrite || current : superseded && current) {
          retryCandidate = attemptedCandidate;
          pending ||= !saved;
        }
      }
      if (superseded) {
        if (retryCandidate !== attemptedCandidate) {
          settleCandidateApplications(attemptedCandidate, "superseded");
        }
        opts.log.info(`config reload superseded: ${String(err)}`);
      } else {
        if (attemptedHash && !isDeferredPluginApplication(err)) {
          opts.onConfigCandidateFailed?.(attemptedHash);
        }
        pluginDrainRetry = reportConfigReloadFailure({
          error: err,
          candidate: attemptedCandidate,
          retry: pluginDrainRetry,
          signal: lifecycle.signal,
          onIdle: retryDeferredPlugins,
          automatic: true,
          log: opts.log,
        });
      }
    } finally {
      activeConfigCandidate = null;
      running = false;
    }
  };

  function trackReload(reload: Promise<unknown>): void {
    activeReloads.add(reload);
    void reload.then(
      () => activeReloads.delete(reload),
      () => activeReloads.delete(reload),
    );
  }

  function acknowledgeLeaseWait(elapsedMs: number) {
    if (elapsedMs < LEASE_PENDING_ACKNOWLEDGEMENT_MS) {
      return;
    }
    const candidate = pendingInProcessConfig ?? retryCandidate;
    const reloadOff = candidate && resolveSettings(candidate.config).mode === "off";
    for (const claim of candidateApplications(candidate)) {
      claim.acknowledgeDeferred?.({
        status: "deferred",
        reason: "The Gateway is waiting for the plugin lifecycle lease.",
        appliesWhen: reloadOff
          ? "Automatic reload is off (gateway.reload.mode=off). Restart the Gateway to apply the saved change. No retry is needed."
          : "The saved change will be processed automatically when the lease is available. No retry is needed.",
      });
    }
  }

  function startTrackedReload(): void | Promise<void> {
    if (stopped) {
      return;
    }
    if (running || watcherReload) {
      pending = true;
      return;
    }
    let enteredReload = false;
    const reload = runOutsidePluginLifecycleLease(() =>
      withPluginLifecycleLeaseAsync(
        { signal: lifecycle.signal, processBound: true, onHeld: acknowledgeLeaseWait },
        async (lease) => {
          await lease.assertOwned();
          enteredReload = true;
          leaseRetryDelayMs = 0;
          await runReload(() => lease.assertCurrent());
        },
      ),
    ).catch((error: unknown) => {
      if (stopped) {
        return;
      }
      if (
        !enteredReload &&
        leaseRetryDelayMs < LEASE_RETRY_MAX_DELAY_MS &&
        error instanceof OpenClawStateLeaseAcquisitionError &&
        error.outcome.kind === "store-unavailable" &&
        (error.outcome.reason === "lifecycle-busy" || error.outcome.reason === "sqlite-busy")
      ) {
        pending = true;
        leaseRetryDelayMs = Math.min(
          LEASE_RETRY_MAX_DELAY_MS,
          leaseRetryDelayMs ? leaseRetryDelayMs * 2 : LEASE_RETRY_INITIAL_DELAY_MS,
        );
        opts.log.warn(`config reload retry in ${leaseRetryDelayMs}ms: ${String(error)}`);
      } else {
        if (!enteredReload) {
          const hash = (pendingInProcessConfig ?? retryCandidate)?.persistedHash;
          if (hash) {
            opts.onConfigCandidateFailed?.(hash);
          }
          settleCandidateApplications(pendingInProcessConfig, "failed");
          settleCandidateApplications(retryCandidate, "failed");
          pending = false;
          clearReloadTimer();
        }
        leaseRetryDelayMs = 0;
        opts.log.error(formatConfigReloadFailure(error));
      }
    });
    watcherReload = reload;
    trackReload(reload);
    void reload.then(() => {
      watcherReload = undefined;
      if (pending && !running) {
        pending = false;
        schedule();
      }
      wakeStartupDrain();
    });
    return reload;
  }

  const applyPluginLifecycleChange: PluginLifecycleRuntimeApply = (params) => {
    const operationId = randomUUID();
    const runWithLifecycleLease = capturePluginLifecycleLeaseScope();
    const runWithInvokerPluginScope = capturePluginInvocationGuardScope();
    const invokerRootWork = retainGatewayRootWorkAdmissionContinuationScope();
    const assertInvokerOwned = params.assertInvokerOwned
      ? () =>
          invokerRootWork
            ? invokerRootWork.runSync(() => params.assertInvokerOwned!())
            : params.assertInvokerOwned!()
      : undefined;
    const operation: Promise<PluginRuntimeApplication> = runInReloadContext(() =>
      runWithLifecycleLease(() =>
        pluginOperationTail.then(async () => {
          try {
            assertInvokerOwned?.();
            await prepared;
            assertInvokerOwned?.();
            for (;;) {
              const reload = watcherReload;
              if (!running || !reload) {
                break;
              }
              await reload;
            }
            assertInvokerOwned?.();
            if (stopped) {
              throw new Error("Gateway plugin lifecycle is stopped.");
            }
            running = true;
            pending ||= reloadJob !== null;
            clearReloadTimer();
            const retriedCandidate = retryCandidate;
            let candidate = pendingInProcessConfig ?? retriedCandidate;
            let committed = false;
            let reloadOff = settings.mode === "off";
            const earlierPending = pluginDrainRetry !== undefined;
            try {
              const expectedSourceConfig = params.write
                ? params.write.persistedSourceConfig
                : params.config;
              source.observe(undefined, false);
              const epoch = source.observation.revision;
              const snapshot = await source.readSnapshot(undefined, () =>
                opts.readSnapshot(currentRuntimeEnvSourceConfig, {
                  allowCurrentPluginMetadata: false,
                }),
              );
              assertInvokerOwned?.();
              if (!snapshot.valid || !snapshot.exists) {
                throw new Error("Plugin runtime application requires a valid persisted config.");
              }
              reloadOff = resolveSettings(snapshot.sourceConfig).mode === "off";
              if (
                !expectedSourceConfig ||
                (params.write &&
                  (typeof params.write.persistedHash !== "string" ||
                    snapshot.hash !== params.write.persistedHash)) ||
                diffConfigPaths(snapshot.sourceConfig, expectedSourceConfig).length > 0
              ) {
                throw new GatewayConfigReloadSupersededError();
              }
              if (pendingInProcessConfig === candidate) {
                pendingInProcessConfig = null;
              }
              if (source.observation.writerRevision > epoch) {
                throw new GatewayConfigReloadSupersededError();
              }
              const queued = [candidate, retryCandidate];
              const exact = queued.find(
                (entry) => entry && configSourceSnapshotsMatch(snapshot, entry.snapshot),
              );
              const observed = createObservedCandidate(
                snapshot,
                epoch,
                queued.filter((entry) => entry !== exact),
              );
              candidate = exact ?? observed;
              if (exact && observed) {
                exact.carriedSshWrites = [
                  ...(exact.carriedSshWrites ?? []),
                  ...(observed.carriedSshWrites ?? []),
                ];
                exact.carriedApplications = [
                  ...(exact.carriedApplications ?? []),
                  ...(observed.carriedApplications ?? []),
                ];
              }
              retryCandidate = null;
              activeConfigCandidate = candidate;
              const runApply = () =>
                applySnapshot(snapshot, candidate, epoch, {
                  pluginLifecycle: {
                    pluginIds: params.pluginIds,
                    reason: params.reason,
                    operationId,
                    ...(params.waitForDrain
                      ? { waitForDrain: true, drainSignal: params.drainSignal }
                      : {}),
                    expectedSourceDigests: params.expectedSourceDigests,
                    reloadGroups: params.reloadGroups,
                    metadata: params.metadata,
                    runWithInvokerPluginScope,
                  },
                  onRuntimeCommitted: () => {
                    committed = true;
                  },
                  assertInvokerOwned,
                });
              const applied = await (invokerRootWork
                ? invokerRootWork.run(() => runWithWaitingWriters(runApply, candidate))
                : runWithWaitingWriters(runApply, candidate));
              if (!applied.runtime) {
                throw new Error("Plugin runtime application did not produce a completed receipt.");
              }
              await source.acceptPaths(snapshot.includedPaths ?? []);
              if (applied.sourceAccepted && applied.isCurrent()) {
                await promoteAcceptedConfigSnapshot(snapshot, "plugin-lifecycle", opts);
              }
              return applied.runtime;
            } catch (error) {
              if (candidate === retriedCandidate && !pendingInProcessConfig && !retryCandidate) {
                retryCandidate = candidate;
              }
              const interrupted = earlierPending && !committed && !pluginDrainRetry && !reloadOff;
              if (error instanceof PluginRuntimeApplicationError && error.retryAfterDrain) {
                const selfTurn =
                  error.cause instanceof PluginSelfTurnReloadDeferredError
                    ? error.cause.instances[0]
                    : undefined;
                if (reloadOff) {
                  settleCandidateApplications(candidate, "failed");
                  const reloadIds = params.pluginIds.join(" ");
                  const message = selfTurn
                    ? `Plugin ${selfTurn.pluginId} cannot replace itself from its own active turn, and gateway.reload.mode is off. Run \`openclaw plugins reload ${reloadIds}\` after that turn finishes.`
                    : `Running work did not finish within the drain budget, and gateway.reload.mode is off. Run \`openclaw plugins reload ${reloadIds}\` after that work finishes.`;
                  throw new PluginRuntimeApplicationError(message, error.details, { cause: error });
                }
                pluginDrainRetry = reportConfigReloadFailure({
                  error,
                  candidate,
                  retry: pluginDrainRetry,
                  signal: lifecycle.signal,
                  onIdle: retryDeferredPlugins,
                  log: opts.log,
                });
                if (interrupted && selfTurn) {
                  pluginDrainRetry?.abort();
                  retryDeferredPlugins();
                }
              } else {
                settleCandidateApplications(candidate, "failed");
                if (interrupted) {
                  retryDeferredPlugins();
                }
              }
              if (error instanceof PluginRuntimeApplicationError) {
                throw error;
              }
              throw new PluginRuntimeApplicationError(
                String(error),
                {
                  operationId,
                  generation: getPluginRuntimeGeneration(),
                  pluginIds: [...params.pluginIds],
                  phase: "prepare",
                  committed,
                },
                { cause: error },
              );
            } finally {
              activeConfigCandidate = null;
              running = false;
              if (pending || pendingInProcessConfig) {
                pending = false;
                schedule();
              }
              wakeStartupDrain();
            }
          } finally {
            invokerRootWork?.release();
          }
        }),
      ),
    );
    pluginOperationTail = operation.catch(() => {});
    trackReload(operation);
    return operation;
  };

  const source = createConfigSource({
    path: opts.watchPath,
    includedPaths: opts.initialIncludedPaths,
    readSnapshot: () => opts.readSnapshot(currentRuntimeEnvSourceConfig),
    subscribeToWrites: opts.subscribeToWrites
      ? (listener) => opts.subscribeToWrites!(listener, acceptedSshSource)
      : undefined,
    log: opts.log,
    onReady: (isCurrent) => {
      opts.onWatcherReady?.();
      initialReconcile = reconcileInitialConfigSource({
        source,
        isCurrent,
        getAcceptedSource: () => ({ rawHash: currentRawHash, config: currentSourceConfig }),
        initialIncludedPaths: opts.initialIncludedPaths,
        log: opts.log,
      });
      trackReload(initialReconcile);
    },
    onObserved: (observation) => {
      opts.onConfigCandidateObserved?.();
      const event = observation.write;
      if (!event) {
        schedule(activeConfigCandidate ? 0 : undefined);
        return;
      }
      const receipt = getRuntimeConfigWriteApplication(event);
      const application = receipt?.claim();
      if (receipt && application?.runTransaction) {
        waiters.track(receipt.result);
      }
      if (application && event.runtimeRefresh?.verifiedSshDestinations) {
        application.verifiedSshDestinations = event.runtimeRefresh.verifiedSshDestinations;
      }
      const pendingRestartIntent = [
        pendingInProcessConfig,
        activeConfigCandidate,
        retryCandidate,
      ].find((candidate) => candidate?.afterWrite?.mode === "restart")?.afterWrite;
      const carriedSshWrites: VerifiedSshDestinations[] = [];
      const carriedApplications = [...new Set([pendingInProcessConfig, retryCandidate])].flatMap(
        (candidate) =>
          transferCandidateApplications(candidate, event.sourceConfig, carriedSshWrites),
      );
      retryCandidate = null;
      const afterWrite =
        pendingRestartIntent && event.afterWrite?.mode !== "restart"
          ? pendingRestartIntent
          : event.afterWrite;
      pendingInProcessConfig = {
        origin: "write",
        config: event.runtimeConfig,
        compareConfig: event.sourceConfig,
        persistedHash: event.persistedHash,
        snapshot: event.snapshot,
        afterWrite,
        ...(event.preparedCandidate ? { preparedCandidate: event.preparedCandidate } : {}),
        ...(event.runtimeRefresh ? { runtimeRefresh: event.runtimeRefresh } : {}),
        ...(application ? { application } : {}),
        carriedApplications,
        carriedSshWrites,
        epoch: observation.revision,
      };
      schedule(0);
    },
  });

  const prepared = (async () => {
    currentFingerprintedAuthoredConfig = await fingerprintConfigSnapshotAuthoredConfig(
      opts.initialAuthoredConfig,
    );
    const initialCandidate = opts.prepareConfigCandidate
      ? await opts.prepareConfigCandidate({
          runtimeConfig: opts.initialConfig,
          sourceConfig: initialSourceConfig,
          previousSourceConfig: initialSourceConfig,
        })
      : undefined;
    const initialPluginInstallRecords =
      opts.initialPluginInstallRecords ?? (await readCurrentInstallRecords());
    assertSourceLive();
    currentConfig = initialCandidate?.runtimeConfig ?? opts.initialConfig;
    currentCompareConfig = initialCandidate?.compareConfig ?? initialSourceConfig;
    currentReapplyRuntimeOverlays =
      initialCandidate?.reapplyRuntimeOverlays ?? ((config) => config);
    settings = resolveSettings(currentConfig);
    opts.onReloadEnabledChange?.(settings.mode !== "off");
    currentSnapshotSlot = await readSnapshotSlot();
    if (source.observation.revision === 0) {
      const priorSnapshot = matchingSnapshot(currentSnapshotSlot);
      const rawHash = opts.initialSnapshotRawHash;
      const valid = rawHash !== null && opts.initialSnapshotValid;
      if (priorSnapshot && priorSnapshot.rawHash !== rawHash) {
        if (!valid) {
          currentRawHash = priorSnapshot.rawHash;
          currentFingerprintedAuthoredConfig = priorSnapshot.fingerprintedAuthoredConfig;
        }
        await appendExternalAudit({
          detectedBy: "startup",
          previousHash: priorSnapshot.rawHash,
          nextHash: rawHash,
          valid,
          ...(valid
            ? describeAuditChange(
                diffConfigPaths(
                  priorSnapshot.fingerprintedAuthoredConfig,
                  currentFingerprintedAuthoredConfig,
                ),
              )
            : {
                issues: capConfigAuditIssues(
                  rawHash === null
                    ? ["config file missing"]
                    : formatConfigIssueLines(opts.initialSnapshotIssues, "", {
                        normalizeRoot: true,
                      }),
                ),
              }),
        });
      }
      if (valid) {
        await updateAcceptedSnapshot(rawHash, opts.initialAuthoredConfig);
      }
    }
    currentPluginInstallRecords = initialPluginInstallRecords;
    initialized = true;
    await source.start();
    await initialReconcile;
    if (pendingInProcessConfig || pending) {
      schedule(0);
    }
  })();
  const ready = (async () => {
    await prepared;
    for (;;) {
      await source.whenSettled();
      if (stopped || (!reloadJob && !watcherReload && !running)) {
        break;
      }
      await new Promise<void>((resolve) => {
        wakeStartup = resolve;
      });
    }
    assertSourceLive();
    readyCompleted = true;
  })();

  return {
    ready,
    isReady: () => readyCompleted,
    applyPluginLifecycleChange,
    isReloading: () => activeReloads.size > 0,
    stop: async () => {
      stopped = true;
      wakeStartupDrain();
      lifecycle.abort(new GatewayConfigReloadSupersededError());
      settleCandidateApplications(pendingInProcessConfig, "stopped");
      settleCandidateApplications(activeConfigCandidate, "stopped");
      settleCandidateApplications(retryCandidate, "stopped");
      clearReloadTimer();
      await source.stop();
      await ready.catch(() => {});
      await Promise.all(activeReloads);
      deferredPluginApplication = undefined;
    },
    hotReloadStatus: () => (initialized ? source.status() : undefined),
  };
}
