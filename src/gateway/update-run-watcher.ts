import { waitForAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduledJob } from "../infra/gateway-scheduler.js";
import type { UpdateCheckLifecycle } from "../infra/update-check-lifecycle.js";
import { isPendingControlPlaneUpdateRestartSentinel } from "../infra/update-control-plane-sentinel.js";
import { reconcileInterruptedUpdateRuns } from "../infra/update-run-interruption.js";
import {
  getUpdateRunAsync,
  listUpdateRunsAsync,
  reconcileAbandonedUpdateRunsAsync,
} from "../infra/update-run-ledger.js";
import type { UpdateRunPhase, UpdateRunRecord } from "../infra/update-run-record.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { reconcileOpenClawStateSchemaPublicationAsync } from "../state/openclaw-state-schema-publication.async.js";
import { GATEWAY_EVENT_UPDATE_RUN_CHANGED } from "./events.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";

const UPDATE_RUN_POLL_MS = 2_000;
const TERMINAL_SENTINEL_WAIT_MS = 30 * 60_000;
let wakeCurrentWatcher: ((runId?: string, advisoryWork?: () => Promise<void>) => void) | undefined;

/**
 * Wake the Gateway-lifetime watcher. It also owns advisory jobs: it runs them, logs their
 * failures, then refreshes the run. Returns false when no watcher can take the work.
 */
export function wakeUpdateRunWatcher(runId?: string, advisoryWork?: () => Promise<void>): boolean {
  wakeCurrentWatcher?.(runId, advisoryWork);
  return wakeCurrentWatcher !== undefined;
}

/** The update-check lifecycle joins notices and their transport tails before Gateway teardown. */
export function startUpdateRunWatcher(params: {
  lifecycle: UpdateCheckLifecycle;
  broadcast: GatewayBroadcastFn;
  log: { warn: (message: string) => void };
  waitForNoticeRecovery?: () => Promise<unknown>;
}): { stop: () => Promise<void> } {
  const work = new AsyncWorkScope();
  const scheduler = params.lifecycle.scheduler.scope();
  let timer: GatewayScheduledJob | undefined;
  let publicationTimer: GatewayScheduledJob | undefined;
  let watched:
    | { runId: string; revision?: number; phase?: UpdateRunPhase; sentinelDeadline?: number }
    | undefined;
  let notices = Promise.resolve();
  const activeNoticeRuns = new Set<string>();
  let reconciled: UpdateRunRecord[] = [];
  let polling = false;
  let pollAgain = false;
  let scanning: Promise<void> | undefined;
  let scanRequested = false;
  let reconcileAllRequested = false;
  let historyRequested = false;
  let history: Promise<void> | undefined;
  const waitForNoticeRecovery = async () => {
    if (params.waitForNoticeRecovery) {
      await waitForAbortSignal(work.signal, params.waitForNoticeRecovery());
    }
  };
  const recoverPendingNotices = () => {
    historyRequested = true;
    if (history || work.isClosing) {
      return;
    }
    // Historical delivery has its own bounded chain: it cannot publish old UI
    // activity or hold an active update's notice behind a slow transport.
    history = work
      .track(async () => {
        // Deferred plugins must attach before an absent route can become a final skip.
        await waitForNoticeRecovery();
        while (historyRequested && !work.isClosing) {
          historyRequested = false;
          let before: { createdAtMs: number; runId: string } | undefined;
          while (!work.isClosing) {
            const [run] = await listUpdateRunsAsync({
              completedStep: "notice:ack",
              pendingNotice: true,
              limit: 1,
              before,
              ...(activeNoticeRuns.size ? { excludeRunIds: [...activeNoticeRuns] } : {}),
            });
            if (!run || work.isClosing) {
              break;
            }
            before = { createdAtMs: run.createdAtMs, runId: run.runId };
            const { notifyUpdateRunPhase } = await import("./update-run-notice.runtime.js");
            if (work.isClosing) {
              break;
            }
            // A query may finish while an active scan is still admitting its notice.
            if (activeNoticeRuns.has(run.runId)) {
              continue;
            }
            try {
              await notifyUpdateRunPhase(run);
            } catch (error) {
              params.log.warn(`update run notice failed: ${formatErrorMessage(error)}`);
            }
          }
        }
      })
      .catch((error: unknown) => {
        historyRequested = false;
        if (!work.isClosing) {
          params.log.warn(`update history notice failed: ${formatErrorMessage(error)}`);
        }
      })
      .finally(() => {
        history = undefined;
        if (historyRequested && !work.isClosing) {
          recoverPendingNotices();
        }
      });
  };

  const schedulePublication = async () => {
    publicationTimer?.cancel();
    publicationTimer = undefined;
    if (work.isClosing) {
      return;
    }
    try {
      const blocker = await reconcileOpenClawStateSchemaPublicationAsync({ signal: work.signal });
      if (!work.isClosing && blocker?.publishAfterMs != null) {
        // Deadline belongs to the ledger row, so process restarts never restart the grace.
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
    // The detached orchestrator writes the shared ledger. Keep observing the
    // admitted run until terminal or teardown, including across failed reads.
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
      // Claim the observed run before sentinel reads can yield to history recovery.
      if (!terminal) {
        activeNoticeRuns.add(run.runId);
      }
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
        // Older detached updaters may commit terminal history before their notification.
        // Keep that handoff with this watcher, never with reconnecting status clients.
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
        // The command owns refusals before acknowledgement. Only an admitted
        // conversation with durable ack custody receives an automatic final notice.
        const acknowledged = run.steps.some(
          (step) => step.step === "notice:ack" && step.status === "completed",
        );
        if (run.phase === "activating" || (terminal && acknowledged)) {
          const previousNotices = notices;
          const noticeWork = work.track(() =>
            previousNotices
              .then(async () => {
                await waitForNoticeRecovery();
                if (work.isClosing) {
                  return;
                }
                const { notifyUpdateRunPhase } = await import("./update-run-notice.runtime.js");
                if (!work.isClosing) {
                  await notifyUpdateRunPhase(run);
                }
              })
              .catch((error: unknown) => {
                params.log.warn(`update run notice failed: ${formatErrorMessage(error)}`);
              }),
          );
          notices = noticeWork;
          activeNoticeRuns.add(run.runId);
          const releaseNoticeRuns = () => {
            // The entire active chain owns its runs until the last milestone settles.
            if (notices === noticeWork) {
              activeNoticeRuns.clear();
              if (watched && watched.phase !== "finished") {
                activeNoticeRuns.add(watched.runId);
              }
              recoverPendingNotices();
            }
          };
          void noticeWork.then(releaseNoticeRuns, releaseNoticeRuns);
        } else if (terminal) {
          activeNoticeRuns.delete(run.runId);
        }
        if (terminal) {
          recoverPendingNotices();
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
          await scanOnce(reconcileAll);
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
    // Candidate verification must not delay terminal observations or schema publication.
    // Other abandonment still waits for candidate verification.
    void scan(false);
    if (polling) {
      pollAgain = true;
      return;
    }
    polling = true;
    void work
      .track(async () => {
        const settled = await reconcileInterruptedUpdateRuns({ signal: work.signal });
        if (work.isClosing) {
          return;
        }
        // A delayed worker reply may repeat a terminal broadcast; notice delivery
        // deduplicates at its durable effect boundary.
        reconciled.push(...settled.filter((run) => run.runId !== watched?.runId));
        // The first history read may still be pending when verification settles.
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
      void work
        .track(advisoryWork)
        .catch((error: unknown) =>
          params.log.warn(
            `update run ${runId ?? "unknown"} advisory work failed: ${formatErrorMessage(error)}`,
          ),
        )
        .finally(() => wake(runId));
      return;
    }
    if (runId) {
      void work
        .track(async () => {
          const run = await getUpdateRunAsync(runId);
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
  recoverPendingNotices();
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
