import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  listAgentEntries,
  listAgentIds,
  tryResolveLegacyCompatibilityAgentId,
  tryResolveLegacyDataOwnerAgentId,
} from "../agents/agent-scope-config.js";
import { listActiveExecOutputPaths } from "../agents/bash-process-registry.js";
import { spillRootName } from "../agents/sessions/tools/private-temp-file.js";
import { WorktreeGcProgress } from "../agents/worktrees/gc-progress.js";
import { createWorktreeGcStallMonitor } from "../agents/worktrees/gc-result.js";
import { createManagedWorktreeOwnerPolicy } from "../agents/worktrees/owner-protection.js";
import { managedWorktrees, WORKTREE_GC_INTERVAL_MS } from "../agents/worktrees/service.js";
import type {
  ManagedWorktreeGcReceipt,
  ManagedWorktreeGcResult,
} from "../agents/worktrees/types.js";
import { getRuntimeConfigSnapshotMetadata } from "../config/runtime-snapshot.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import {
  captureSessionStoreEnvironment,
  captureSessionStoreInventoryRouting,
} from "../config/sessions/session-store-target-routing.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPostgresStartup } from "../infra/database-engine/writer-operation.js";
import { toErrorObject } from "../infra/errors.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import {
  createBtrfsReservationProbe,
  createHostIoPressureProbe,
} from "../infra/host-io-pressure.js";
import { cleanSavedOutput } from "../infra/saved-output-cleanup.js";
import {
  cleanScratch,
  closeScratchCleanupCursor,
  type ScratchCleanupCursor,
  ScratchCleanupPressureError,
} from "../infra/scratch-cleanup.js";
import {
  isGatewayWorkAdmissionClosed,
  onGatewaySuspendAdmissionChange,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { onMaintenanceWorktreeArchive } from "../sessions/session-lifecycle-events.js";
import { readSavedOutputActivity } from "./saved-output-activity.js";
import { prepareScratchMaintenanceTargets } from "./scratch-maintenance-custody.js";
import { sweepLocalWorkspaceManifests } from "./worker-environments/local-workspace-gc.js";

export class WorktreeCleanupRetryConflictError extends Error {
  constructor(jobId: string) {
    super(
      `Worktree cleanup job ${jobId} does not retry deferred worktrees. Wait for it to finish, then run openclaw worktrees gc --retry-deferred again.`,
    );
  }
}

function listRunningOutput(): string[] {
  const root = tmpdir();
  return listActiveExecOutputPaths().flatMap((file) => {
    const folder = path.dirname(file);
    if (folder === root) {
      return path.basename(file);
    }
    return path.dirname(folder) === path.join(root, spillRootName())
      ? path.relative(root, folder)
      : [];
  });
}

type MaintenanceRequest = { jobId?: string; retryDeferred?: boolean };
type MaintenanceOwner = {
  request: (options?: MaintenanceRequest & { automatic?: boolean }) => ManagedWorktreeGcReceipt;
  notifyArchive: () => boolean;
  stop: () => Promise<void>;
};
const owners = new WeakMap<() => OpenClawConfig, MaintenanceOwner>();
const REMOVAL_INTERVAL_MS = 4_000;
const PRESSURE_BACKOFF_MS = 5 * 60_000;
const PRESSURE_WAIT_REPORT_MS = 60 * 60_000;

function captureCleanupInputs(config: OpenClawConfig) {
  const defaults = config.agents?.defaults;
  return {
    worktreeRoot: config.worktreeRoot,
    worktreeMaxCount: config.worktreeMaxCount,
    sessionStore: config.session?.store,
    mainKey: config.session?.mainKey,
    sessionScope: config.session?.scope,
    agentIds: listAgentIds(config),
    compatibilityOwner: tryResolveLegacyCompatibilityAgentId(config),
    legacyDataOwner: tryResolveLegacyDataOwnerAgentId(config),
    sessionStoreOwner: defaults?.sessionStore?.agentId,
    storeAgentIds: listConfiguredSessionStoreAgentIds(config),
    workspace: defaults?.workspace,
    sandboxMode: defaults?.sandbox?.mode,
    agents: listAgentEntries(config).map(({ id, workspace, agentDir, sandbox }) => ({
      id,
      workspace,
      agentDir,
      sandboxMode: sandbox?.mode,
    })),
  };
}

export function startWorktreeMaintenance(params: {
  scheduler: GatewayScheduler;
  getRuntimeConfig: () => OpenClawConfig;
  onComplete: (result: ManagedWorktreeGcResult) => void;
  onBacklogGrowth?: (message: string) => void;
  onPressureWait?: (message: string) => void;
  onError: (message: string) => void;
  deferBackground?: boolean;
}): MaintenanceOwner & { startBackground: () => void } {
  const previousDrain = owners.get(params.getRuntimeConfig)?.stop();
  const scheduler = params.scheduler.scope();
  const inOwnerContext = AsyncLocalStorage.snapshot();
  const onBacklogGrowth = params.onBacklogGrowth ?? params.onError;
  const sweepStall = createWorktreeGcStallMonitor(onBacklogGrowth);
  const artifactStall = createWorktreeGcStallMonitor(onBacklogGrowth);
  const reportStall = (message: string | undefined) => message && params.onError(message);
  let receipt: ManagedWorktreeGcReceipt | undefined;
  let retriesDeferred = false;
  let sweepPending = false;
  const suspended = new Error("Worktree cleanup yielded to Gateway suspension");
  const configChanged = new Error(
    "Worktree cleanup canceled because its runtime configuration changed",
  );
  let backgroundStarted = false;
  let manifestSweepPending = true;
  let nextRemovalAt = 0;
  let pressureBackoffUntil = 0;
  const scratchCursor: ScratchCleanupCursor = {};
  const savedOutputDeferred = new ScratchCleanupPressureError(
    "host IO pressure or Btrfs metadata reservations",
  );
  const probeHostPressure = createHostIoPressureProbe();
  const hasIoPressure = async () => {
    const pressured = await probeHostPressure();
    // A slow commit is reported once, to whichever cleanup checks first.
    if (pressured) {
      pressureBackoffUntil = scheduler.now() + PRESSURE_BACKOFF_MS;
      nextRemovalAt = Math.max(nextRemovalAt, pressureBackoffUntil);
    }
    return pressured;
  };
  const hasStatePressure = createBtrfsReservationProbe({ reservationRoot: resolveStateDir });
  const isActive = () =>
    !scheduler.signal.aborted &&
    owners.get(params.getRuntimeConfig) === owner &&
    !isGatewayWorkAdmissionClosed();
  const assertActive = () => {
    if (!isActive()) {
      throw new Error(
        "Worktree cleanup canceled because the Gateway maintenance owner is stopping",
      );
    }
  };
  const pause = (delayMs: number, wake?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const abort = () =>
        reject(toErrorObject(scheduler.signal.reason, "Worktree cleanup canceled"));
      scheduler.signal.addEventListener("abort", abort, { once: true });
      const resume = () => {
        scheduler.signal.removeEventListener("abort", abort);
        wake?.removeEventListener("abort", resume);
        job.cancel();
        resolve();
      };
      const job = scheduler.schedule({
        id: `maintenance:worktrees:resume:${randomUUID()}`,
        delayMs,
        run: resume,
      });
      wake?.addEventListener("abort", resume, { once: true });
    });
  const paceRemoval = async (
    assertCurrent: () => void,
    wake: AbortSignal,
    deadline?: number,
    progress?: ManagedWorktreeGcReceipt,
  ) => {
    let reported = false;
    const pressureWait = async (delayMs: number) => {
      if (!progress) {
        await pause(delayMs, wake);
        return;
      }
      const pausedAt = scheduler.now();
      const pressure = (progress.removalPressure ??= {
        waits: 0,
        waitedMs: 0,
        waitingSince: null,
      });
      pressure.waits += 1;
      pressure.waitingSince ??= pausedAt;
      try {
        await pause(delayMs, wake);
      } finally {
        pressure.waitedMs += Math.max(0, scheduler.now() - pausedAt);
      }
      // Pressure may clear on the first probe after the hour.
      const elapsed = scheduler.now() - pressure.waitingSince;
      if (!reported && elapsed >= PRESSURE_WAIT_REPORT_MS) {
        reported = true;
        (params.onPressureWait ?? params.onError)(
          `Managed worktree removal has waited ${Math.round(elapsed / 60_000)} min for host IO pressure to clear: removed ${progress.removed.length} so far, pressure waits ${pressure.waits}`,
        );
      }
    };
    try {
      for (;;) {
        assertCurrent();
        if (deadline !== undefined && Math.max(scheduler.now(), nextRemovalAt) >= deadline) {
          return false;
        }
        const remaining = nextRemovalAt - scheduler.now();
        if (remaining > 0) {
          if (scheduler.now() < pressureBackoffUntil) {
            await pressureWait(Math.min(remaining, pressureBackoffUntil - scheduler.now()));
          } else {
            await pause(remaining, wake);
          }
          continue;
        }
        if (await hasIoPressure()) {
          assertCurrent();
          if (deadline !== undefined) {
            return false;
          }
          await pressureWait(PRESSURE_BACKOFF_MS);
          continue;
        }
        assertCurrent();
        if (scheduler.now() >= nextRemovalAt) {
          nextRemovalAt = scheduler.now() + REMOVAL_INTERVAL_MS;
          return true;
        }
      }
    } finally {
      if (progress?.removalPressure) {
        progress.removalPressure.waitingSince = null;
      }
    }
  };
  const refreshPending = new Set<string>();
  let refreshScheduled = false;
  const scheduleTemplateRefresh = () => {
    if (refreshScheduled) {
      return;
    }
    refreshScheduled = true;
    inOwnerContext(() =>
      scheduler.schedule({
        id: "maintenance:worktrees:template-refresh",
        delayMs: 0,
        run: () =>
          runWithGatewayIndependentRootWorkAdmission(
            () =>
              withPostgresStartup(async () => {
                await previousDrain;
                const { prewarmRecentManagedTemplates } =
                  await import("../agents/worktrees/template-prewarm.js");
                for (const repoRoot of refreshPending) {
                  refreshPending.delete(repoRoot);
                  if (!isActive()) {
                    break;
                  }
                  try {
                    await prewarmRecentManagedTemplates({
                      getConfig: params.getRuntimeConfig,
                      signal: scheduler.signal,
                      repoRoot,
                    });
                  } catch (error) {
                    params.onError(`Worktree template refresh failed: ${String(error)}`);
                  }
                }
              }),
            "runtime:worktree-template-refresh",
            scheduler.signal,
          ).finally(() => {
            refreshScheduled = false;
            if (refreshPending.size && isActive()) {
              scheduleTemplateRefresh();
            }
          }),
      }),
    );
  };
  const stopTemplateRefresh = managedWorktrees.onTemplateUsed((repoRoot) => {
    if (
      !backgroundStarted ||
      !isActive() ||
      params.getRuntimeConfig().worktreeAcceleration === false
    ) {
      return;
    }
    // Bounded like the recent-recipe map it refreshes from.
    if (!refreshPending.has(repoRoot) && refreshPending.size >= 32) {
      return;
    }
    refreshPending.add(repoRoot);
    scheduleTemplateRefresh();
  });
  const owner: MaintenanceOwner = {
    request: (options = {}) => {
      const { jobId, retryDeferred, automatic } = options;
      assertActive();
      if (jobId) {
        if (!receipt || receipt.jobId !== jobId) {
          throw new Error(
            "Worktree cleanup job is no longer available; only the latest job is retained",
          );
        }
        return structuredClone(receipt);
      }
      if (receipt?.state === "queued" || receipt?.state === "running") {
        if (retryDeferred && !retriesDeferred) {
          throw new WorktreeCleanupRetryConflictError(receipt.jobId);
        }
        return structuredClone(receipt);
      }
      const config = params.getRuntimeConfig();
      const cleanupInputs = captureCleanupInputs(config);
      let checkedConfig = config;
      let checkedPublication = getRuntimeConfigSnapshotMetadata();
      const current: ManagedWorktreeGcReceipt = {
        ...new WorktreeGcProgress().result,
        jobId: randomUUID(),
        state: "queued",
        startedAt: null,
        completedAt: null,
        error: null,
      };
      receipt = current;
      retriesDeferred = retryDeferred === true;
      const suspension = new AbortController();
      let yielding = false;
      const assertCurrent = () => {
        if (yielding) {
          throw suspended;
        }
        assertActive();
        const nextConfig = params.getRuntimeConfig();
        const publication = getRuntimeConfigSnapshotMetadata();
        if (nextConfig !== checkedConfig || publication !== checkedPublication) {
          if (!isDeepStrictEqual(captureCleanupInputs(nextConfig), cleanupInputs)) {
            throw configChanged;
          }
          checkedConfig = nextConfig;
          checkedPublication = publication;
        }
      };
      inOwnerContext(() =>
        scheduler.schedule({
          id: "maintenance:worktrees:run",
          delayMs: 0,
          run: () => {
            let stopObserving: (() => void) | undefined;
            current.state = "running";
            current.startedAt = scheduler.now();
            let batchStartedAt = scheduler.now();
            let batchItems = 0;
            const assertBetweenRemovals = () => {
              yielding ||= suspension.signal.aborted;
              assertCurrent();
            };
            const beforeRemoval = async () => {
              await paceRemoval(assertBetweenRemovals, suspension.signal, undefined, current);
              batchStartedAt = scheduler.now();
              batchItems = 0;
            };
            return runWithGatewayIndependentRootWorkAdmission(
              () =>
                withPostgresStartup(async () => {
                  stopObserving = onGatewaySuspendAdmissionChange((phase) => {
                    if (phase !== "accepting") {
                      suspension.abort();
                    }
                  });
                  await previousDrain;
                  assertCurrent();
                  let storagePressure = false;
                  const updateStoragePressure = async () => {
                    const hostPressure =
                      (await hasIoPressure()) || scheduler.now() < pressureBackoffUntil;
                    // Remember a high watermark even if the host is already under pressure.
                    const statePressure = await hasStatePressure(!hostPressure);
                    storagePressure = hostPressure || statePressure;
                  };
                  try {
                    await updateStoragePressure();
                    const assertSavedOutputCurrent = () => {
                      assertBetweenRemovals();
                      if (storagePressure || scheduler.now() < pressureBackoffUntil) {
                        throw savedOutputDeferred;
                      }
                    };
                    const pacing = {
                      now: scheduler.now(),
                      assertCurrent: assertBetweenRemovals,
                      pause: async (milliseconds: number) => {
                        assertBetweenRemovals();
                        await pause(milliseconds, suspension.signal);
                        assertBetweenRemovals();
                        await updateStoragePressure();
                      },
                      signal: scheduler.signal,
                    };
                    const scratch = await prepareScratchMaintenanceTargets(config);
                    try {
                      current.scratch = await cleanScratch({
                        ...pacing,
                        targets: scratch.targets,
                        cursor: scratchCursor,
                        onProgress: (progress) => {
                          current.scratch = progress;
                        },
                      });
                    } finally {
                      scratch.release();
                    }
                    assertSavedOutputCurrent();
                    await cleanSavedOutput({
                      ...pacing,
                      assertCurrent: assertSavedOutputCurrent,
                      root: tmpdir(),
                      directory: spillRootName(),
                      listRunning: listRunningOutput,
                      readChatActivity: (since) => readSavedOutputActivity(config, since),
                      result: current.scratch,
                    });
                  } catch (error) {
                    assertCurrent();
                    if (error === savedOutputDeferred && current.scratch) {
                      current.scratch.deferred++;
                      current.scratch.errors = [
                        `saved output: ${savedOutputDeferred.message}`,
                        ...current.scratch.errors.slice(0, 15),
                      ];
                    } else {
                      params.onError(`Scratch cleanup failed: ${String(error)}`);
                    }
                  }
                  sweepPending = false;
                  const result = await managedWorktrees.gc({
                    ...createManagedWorktreeOwnerPolicy(config),
                    retryDeferred,
                    automatic,
                    deferArtifacts: automatic,
                    signal: scheduler.signal,
                    commitGuard: assertCurrent,
                    beforeRemoval: async (record) => {
                      await closeScratchCleanupCursor(scratchCursor, record.path);
                      await beforeRemoval();
                    },
                    beforeTemplateRemoval: async (subvolume) => {
                      assertBetweenRemovals();
                      if (!subvolume) {
                        await beforeRemoval();
                      }
                    },
                    beforeArtifactRemoval: assertBetweenRemovals,
                    beforeOrphanRemoval: async (alreadyRetired) => {
                      assertBetweenRemovals();
                      if (!alreadyRetired) {
                        await beforeRemoval();
                      }
                    },
                    checkpoint: async (progress) => {
                      Object.assign(current, progress);
                      current.issues = progress.issues.slice();
                      if (progress.failuresByStage) {
                        current.failuresByStage = { ...progress.failuresByStage };
                      }
                      if ((yielding ||= suspension.signal.aborted)) {
                        return;
                      }
                      assertCurrent();
                      if (++batchItems < 8 && scheduler.now() - batchStartedAt < 5_000) {
                        return;
                      }
                      await pause(1_000, suspension.signal);
                      if ((yielding ||= suspension.signal.aborted)) {
                        return;
                      }
                      assertCurrent();
                      batchItems = 0;
                      batchStartedAt = scheduler.now();
                    },
                  });
                  assertCurrent();
                  if (manifestSweepPending && automatic) {
                    await updateStoragePressure();
                    assertBetweenRemovals();
                  }
                  const canSweep =
                    !automatic || (!storagePressure && scheduler.now() >= pressureBackoffUntil);
                  if (manifestSweepPending && canSweep) {
                    manifestSweepPending = false;
                    try {
                      await sweepLocalWorkspaceManifests({
                        signal: scheduler.signal,
                        assertCurrent,
                      });
                    } catch (error) {
                      manifestSweepPending = true;
                      throw error;
                    }
                  }
                  assertCurrent();
                  result.scratch = current.scratch;
                  result.removalPressure = current.removalPressure;
                  Object.assign(current, result);
                  params.onComplete(result);
                  reportStall(sweepStall(result, scheduler.now()));
                  current.state = "completed";
                }),
              "runtime:worktree-cleanup",
              scheduler.signal,
            )
              .catch((error: unknown) => {
                sweepPending ||= error === configChanged;
                current.state = "failed";
                current.error = error instanceof Error ? error.message : String(error);
                if (error !== suspended) {
                  params.onError(current.error);
                }
              })
              .finally(() => {
                stopObserving?.();
                current.completedAt = scheduler.now();
                if (sweepPending && !suspension.signal.aborted && isActive()) {
                  sweepPending = false;
                  owner.request({ automatic: true });
                }
              });
          },
        }),
      );
      return structuredClone(current);
    },
    notifyArchive: () => {
      if (!backgroundStarted || !isActive()) {
        return false;
      }
      if (receipt?.state === "running") {
        sweepPending = true;
      } else {
        owner.request({ automatic: true });
      }
      return true;
    },
    stop: async () => {
      stopStoreArchives();
      stopTemplateRefresh();
      refreshPending.clear();
      await scheduler.stop();
      await closeScratchCleanupCursor(scratchCursor);
      await previousDrain;
      if (owners.get(params.getRuntimeConfig) === owner) {
        owners.delete(params.getRuntimeConfig);
      }
    },
  };
  const stopStoreArchives = onMaintenanceWorktreeArchive(resolveStateDir(), async (store) => {
    if (!backgroundStarted) {
      return false;
    }
    try {
      if (store) {
        const config = params.getRuntimeConfig();
        const { logicalPaths } = captureSessionStoreInventoryRouting(
          captureSessionStoreEnvironment(config),
          [store.agentId],
        );
        if (!logicalPaths.has(store.selector ?? store.databasePath)) {
          const resolve = (storePath: string) =>
            preparePhysicalSessionStorePath({ agentId: store.agentId, storePath }, config);
          const [source, ...targets] = await Promise.all([
            resolve(store.databasePath),
            ...Array.from(logicalPaths, resolve),
          ]);
          if (!targets.includes(source)) {
            return false;
          }
        }
      }
      return owner.notifyArchive();
    } catch (error) {
      params.onError(`Worktree archive wake failed: ${String(error)}`);
      return false;
    }
  });
  owners.set(params.getRuntimeConfig, owner);
  const startBackground = () => {
    if (
      backgroundStarted ||
      scheduler.signal.aborted ||
      owners.get(params.getRuntimeConfig) !== owner
    ) {
      return;
    }
    backgroundStarted = true;
    scheduler.schedule({
      id: "maintenance:worktrees:artifacts",
      delayMs: 0,
      everyMs: PRESSURE_BACKOFF_MS,
      phase: "maintenance",
      run: async () => {
        if (!isActive()) {
          return;
        }
        const suspension = new AbortController();
        const stopObserving = onGatewaySuspendAdmissionChange((phase) => {
          if (phase !== "accepting") {
            suspension.abort(suspended);
          }
        });
        const assertCurrent = () => {
          suspension.signal.throwIfAborted();
          assertActive();
        };
        await runWithGatewayIndependentRootWorkAdmission(
          () =>
            withPostgresStartup(async () => {
              await previousDrain;
              assertCurrent();
              const deadline = scheduler.now() + PRESSURE_BACKOFF_MS - REMOVAL_INTERVAL_MS;
              const result = await managedWorktrees.collectArtifacts({
                signal: scheduler.signal,
                commitGuard: assertCurrent,
                admitOrphanRemoval: (alreadyRetired) =>
                  alreadyRetired
                    ? scheduler.now() < deadline
                    : paceRemoval(assertCurrent, suspension.signal, deadline),
              });
              assertCurrent();
              if (result.orphansDeleted || result.snapshotsPruned || result.issueCount) {
                params.onComplete(result);
              }
              reportStall(artifactStall(result, scheduler.now()));
            }),
          "runtime:worktree-artifact-cleanup",
          scheduler.signal,
        )
          .catch((error: unknown) => {
            if (error !== suspended && !scheduler.signal.aborted) {
              params.onError(`Worktree artifact cleanup failed: ${String(error)}`);
            }
          })
          .finally(stopObserving);
      },
    });
    scheduler.schedule({
      id: "maintenance:worktrees:git",
      delayMs: PRESSURE_BACKOFF_MS,
      everyMs: PRESSURE_BACKOFF_MS,
      phase: "maintenance",
      run: () =>
        runWithGatewayIndependentRootWorkAdmission(
          () =>
            withPostgresStartup(async () => {
              await previousDrain;
              assertActive();
              await managedWorktrees.maintainGit({
                signal: scheduler.signal,
                commitGuard: assertActive,
                checkBacklog: true,
                automatic: true,
              });
            }),
          "runtime:worktree-git-maintenance",
          scheduler.signal,
        ).catch((error: unknown) =>
          params.onError(`Worktree Git maintenance failed: ${String(error)}`),
        ),
    });
    let startupSweep = params.deferBackground === true;
    scheduler.schedule({
      id: "maintenance:worktrees",
      delayMs: 0,
      everyMs: WORKTREE_GC_INTERVAL_MS,
      phase: "maintenance",
      run: () => {
        const hasStartupReceipt = startupSweep && receipt !== undefined;
        startupSweep = false;
        if (!hasStartupReceipt && !isGatewayWorkAdmissionClosed()) {
          manifestSweepPending = true;
          owner.request({ automatic: true });
        }
      },
    });
  };
  if (!params.deferBackground) {
    startBackground();
  }
  return { ...owner, startBackground };
}

export function requestGatewayWorktreeMaintenance(
  getRuntimeConfig: () => OpenClawConfig,
  options: MaintenanceRequest = {},
): ManagedWorktreeGcReceipt {
  const owner = owners.get(getRuntimeConfig);
  if (!owner) {
    throw new Error("Worktree maintenance is not running; wait for Gateway startup to finish");
  }
  return owner.request({ jobId: options.jobId, retryDeferred: options.retryDeferred });
}

export function notifyGatewayWorktreeArchive(getRuntimeConfig: () => OpenClawConfig): void {
  owners.get(getRuntimeConfig)?.notifyArchive();
}
