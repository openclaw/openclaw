import { AsyncLocalStorage } from "node:async_hooks";
import { getRuntimeConfig } from "../config/config.js";
import { withPostgresStartup } from "../infra/database-engine/writer-operation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { getResourceProfile } from "../infra/gateway-resource-profile.js";
import type { GatewayScheduledJob } from "../infra/gateway-scheduler.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import type { UpdateCheckLifecycle } from "../infra/update-check-lifecycle.js";
import { isPendingControlPlaneUpdateRestartSentinel } from "../infra/update-control-plane-sentinel.js";
import { reconcileInterruptedUpdateRuns } from "../infra/update-run-interruption.js";
import {
  getUpdateRunAsync,
  listUpdateRunsAsync,
  reconcileAbandonedUpdateRunsAsync,
} from "../infra/update-run-ledger.js";
import type { UpdateRunPhase, UpdateRunRecord } from "../infra/update-run-record.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission-state.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { reconcileOpenClawStateSchemaPublicationAsync } from "../state/openclaw-state-schema-publication.async.js";
import { GATEWAY_EVENT_UPDATE_RUN_CHANGED } from "./events.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import { schedulePostReadyWorkRelease } from "./server-post-ready-release.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

const UPDATE_RUN_POLL_MS = 2_000;
const TERMINAL_SENTINEL_WAIT_MS = 30 * 60_000;
let wakeCurrentWatcher: ((runId?: string, advisoryWork?: () => Promise<void>) => void) | undefined;

export function wakeUpdateRunWatcher(runId?: string, advisoryWork?: () => Promise<void>): boolean {
  wakeCurrentWatcher?.(runId, advisoryWork);
  return wakeCurrentWatcher !== undefined;
}

export function startUpdateRunWatcher(params: {
  lifecycle: UpdateCheckLifecycle;
  isClosing?: () => boolean;
  broadcast: GatewayBroadcastFn;
  log: { warn: (message: string) => void };
}): { stop: () => Promise<void> } {
  const work = new AsyncWorkScope();
  const inStartupContext = AsyncLocalStorage.snapshot();
  const scheduler = params.lifecycle.scheduler.scope();
  let timer: GatewayScheduledJob | undefined;
  let publicationTimer: GatewayScheduledJob | undefined;
  let watched:
    | { runId: string; revision?: number; phase?: UpdateRunPhase; sentinelDeadline?: number }
    | undefined;
  let notices = Promise.resolve();
  const latestNotices = new Map<string | undefined, UpdateRunRecord>();
  let reconciled: UpdateRunRecord[] = [];
  let polling = false;
  let pollAgain = false;
  let leanMaintenancePending = false;
  let scanning: Promise<void> | undefined;
  let scanRequested = false;
  let reconcileAllRequested = false;

  const schedulePublication = async () => {
    publicationTimer?.cancel();
    publicationTimer = undefined;
    if (work.isClosing) {
      return;
    }
    try {
      const blocker = await reconcileOpenClawStateSchemaPublicationAsync({ signal: work.signal });
      if (!work.isClosing && blocker?.publishAfterMs != null) {
        publicationTimer = scheduler.schedule({
          id: "update.schema-publication",
          atMs: blocker.publishAfterMs,
          run: () => work.track(schedulePublication),
        });
      }
    } catch (error) {
      if (!work.isClosing) {
        params.log.warn(`state schema publication deferred: ${formatErrorMessage(error)}`);
      }
    }
  };

  const schedulePoll = () => {
    timer = scheduler.schedule({
      id: "update.run-poll",
      delayMs: UPDATE_RUN_POLL_MS,
      run: poll,
    });
  };

  const scanOnce = async (reconcileAll: boolean): Promise<void> => {
    if (work.isClosing) {
      return;
    }
    timer?.cancel();
    timer = undefined;
    try {
      const abandoned = await reconcileAbandonedUpdateRunsAsync(
        { legacyOnly: !reconcileAll },
        { signal: work.signal },
      );
      if (work.isClosing) {
        return;
      }
      reconciled.push(...abandoned.filter((run) => run.runId !== watched?.runId));
      await schedulePublication();
      if (work.isClosing) {
        return;
      }
      const nextActive =
        watched?.sentinelDeadline || (!watched && reconciled.length === 0)
          ? (await listUpdateRunsAsync({ active: true, limit: 1 }))[0]
          : undefined;
      const run =
        nextActive ?? (watched ? await getUpdateRunAsync(watched.runId) : reconciled.shift());
      if (work.isClosing) {
        return;
      }
      if (!run) {
        watched = undefined;
        return;
      }
      reconciled = reconciled.filter((entry) => entry.runId !== run.runId);
      if (watched?.runId !== run.runId) {
        watched = { runId: run.runId };
      }
      const terminal = run.status !== "running";
      params.lifecycle.campaign?.reconcileRun(run);
      let awaitingSentinel = false;
      if (watched.revision !== run.updatedAtMs || terminal) {
        const { refreshLatestUpdateRestartSentinel, getLatestUpdateRestartSentinel } =
          await import("./server-update-sentinel.js");
        let sentinelFailed = false;
        const sentinel = await refreshLatestUpdateRestartSentinel(
          undefined,
          () => !work.isClosing && params.lifecycle.isCurrent(),
        ).catch((error: unknown) => {
          sentinelFailed = true;
          params.log.warn(`update sentinel refresh failed: ${formatErrorMessage(error)}`);
          return getLatestUpdateRestartSentinel();
        });
        if (work.isClosing || !params.lifecycle.isCurrent()) {
          return;
        }
        if (
          terminal &&
          (sentinelFailed ||
            (sentinel?.stats?.runId === run.runId &&
              isPendingControlPlaneUpdateRestartSentinel(sentinel)))
        ) {
          watched.sentinelDeadline ??= scheduler.now() + TERMINAL_SENTINEL_WAIT_MS;
          awaitingSentinel = scheduler.now() < watched.sentinelDeadline;
          if (!awaitingSentinel) {
            params.log.warn(`update run ${run.runId} terminal notification remained pending`);
          }
        }
        params.broadcast(GATEWAY_EVENT_UPDATE_RUN_CHANGED, {
          runId: run.runId,
          phase: run.phase,
          status: run.status,
          updatedAtMs: run.updatedAtMs,
        });
        watched.revision = run.updatedAtMs;
      }
      if (watched.phase !== run.phase) {
        watched.phase = run.phase;
        const acknowledged = run.steps.some(
          (step) => step.step === "notice:ack" && step.status === "completed",
        );
        if (run.phase === "activating" || (terminal && acknowledged)) {
          const { sessionKey } = run.origin;
          latestNotices.set(sessionKey, run);
          void work.track(async () => {
            try {
              if (terminal && sessionKey) {
                const cfg = getRuntimeConfig();
                const { agentId } = resolveSessionStoreIdentity({ cfg, sessionKey });
                await inStartupContext(() =>
                  waitForAgentDatabasePreparation(agentId, { signal: work.signal }),
                );
                if (latestNotices.get(sessionKey) !== run) {
                  return;
                }
              }
              const notice = notices.then(async () => {
                const { notifyUpdateRunPhase } = await import("./update-run-notice.runtime.js");
                if (!work.isClosing) {
                  await notifyUpdateRunPhase(run);
                }
              });
              notices = notice.catch(() => {});
              await notice;
            } catch (error) {
              if (!work.isClosing) {
                params.log.warn(`update run notice failed: ${formatErrorMessage(error)}`);
              }
            }
          });
        }
      }
      if (terminal && !awaitingSentinel) {
        watched = undefined;
        void scan(reconcileAll);
        return;
      }
      schedulePoll();
    } catch (error) {
      if (!work.isClosing) {
        params.log.warn(
          `update run watcher ${watched ? "deferred" : "stopped"}: ${formatErrorMessage(error)}`,
        );
        if (watched) {
          schedulePoll();
        }
      }
    }
  };
  const scan = (requestReconciliation = true): Promise<void> => {
    if (work.isClosing) {
      return Promise.resolve();
    }
    scanRequested = true;
    reconcileAllRequested ||= requestReconciliation;
    if (scanning) {
      return scanning;
    }
    scanning = work.track(async () => {
      try {
        while (scanRequested && !work.isClosing) {
          const reconcileAll = reconcileAllRequested;
          scanRequested = false;
          reconcileAllRequested = false;
          await withPostgresStartup(() => scanOnce(reconcileAll));
        }
      } finally {
        scanning = undefined;
      }
    });
    return scanning;
  };
  const poll = () => {
    if (work.isClosing) {
      return;
    }
    timer = undefined;
    void scan(false);
    if (polling) {
      pollAgain = true;
      return;
    }
    polling = true;
    void work
      .track(async () => {
        const settled = await withPostgresStartup(() =>
          reconcileInterruptedUpdateRuns({ signal: work.signal }),
        );
        if (work.isClosing) {
          return;
        }
        reconciled.push(...settled.filter((run) => run.runId !== watched?.runId));
        await scan();
      })
      .catch(async (error: unknown) => {
        if (!work.isClosing) {
          params.log.warn(`update run reconciliation deferred: ${formatErrorMessage(error)}`);
          await scan();
        }
      })
      .finally(() => {
        polling = false;
        if (pollAgain) {
          pollAgain = false;
          if (!timer) {
            poll();
          }
        }
      });
  };
  const wake = (runId?: string, advisoryWork?: () => Promise<void>): void => {
    if (advisoryWork) {
      if (leanMaintenancePending) {
        return;
      }
      const run = () =>
        work
          .track(advisoryWork)
          .catch((error: unknown) =>
            params.log.warn(
              `update run ${runId ?? "unknown"} advisory work failed: ${formatErrorMessage(error)}`,
            ),
          )
          .finally(() => wake(runId));
      if (getResourceProfile() === "lean") {
        leanMaintenancePending = true;
        schedulePostReadyWorkRelease({
          id: "startup:boot-plugin-maintenance",
          scheduler,
          profile: "lean",
          isClosing: () =>
            work.isClosing || params.lifecycle.signal.aborted || params.isClosing?.() === true,
          isBusy: () =>
            getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0 || isMemoryPressureHigh(),
          release: () => {
            void run().finally(() => {
              leanMaintenancePending = false;
            });
          },
        });
      } else {
        void run();
      }
      return;
    }
    if (runId) {
      void work
        .track(async () => {
          const run = await withPostgresStartup(() => getUpdateRunAsync(runId));
          if (run && !work.isClosing) {
            reconciled.push(run);
            await scan(false);
          }
        })
        .catch((error: unknown) =>
          params.log.warn(`update run refresh failed: ${formatErrorMessage(error)}`),
        );
    } else if (!timer && !watched) {
      poll();
    }
  };
  wakeCurrentWatcher = wake;
  wake();
  return {
    stop: async () => {
      work.beginClose();
      if (wakeCurrentWatcher === wake) {
        wakeCurrentWatcher = undefined;
      }
      await Promise.all([scheduler.stop(), work.drain()]);
    },
  };
}
