import { isDeepStrictEqual } from "node:util";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { CronOwnerAccess } from "../cron/human-owner-access.types.js";
import { assertCronHumanOwner, CronHumanOwnerUnavailableError } from "../cron/human-owner.js";
import { CronOperatorSourceError } from "../cron/operator-source-error.js";
import { hasCanonicalCronDeliveryMode } from "../cron/store/delivery-codec.js";
import type { CronJob, CronStoredJob } from "../cron/types.js";
import { waitForAbortSignal } from "../infra/abort-signal.js";
import type { GatewayScheduledJob, GatewayScheduler } from "../infra/gateway-scheduler.js";
import { markOpenClawExecEnv } from "../infra/openclaw-exec-env.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type { ManagedRun, ProcessSupervisor } from "../process/supervisor/index.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveExitWatchShell } from "./cron-exit-watch-shell.js";

const ON_EXIT_WATCH_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const ON_EXIT_WATCH_RETRY_BACKOFF_MS = [1_000, 5_000, 30_000, 5 * 60_000] as const;

type Logger = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
};

type OnExitCronJob = CronStoredJob & {
  schedule: Extract<CronJob["schedule"], { kind: "on-exit" }>;
};

export type CronExitResult = {
  exitCode: number | null;
  reason: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  noOutputTimedOut: boolean;
};

export type CronExitWatcherHandlers = {
  getDefaultAgentId?: () => string | undefined;
  runUnderSource?: <T>(
    job: CronStoredJob,
    sourceGuard: () => void,
    run: (signal?: AbortSignal) => Promise<T>,
  ) => Promise<T>;
  getJob?: (id: string) => CronStoredJob | undefined;
  getProcessSupervisor: () => ProcessSupervisor;
  fireOnExit: (
    job: OnExitCronJob,
    exit: CronExitResult,
    controls: {
      signal: AbortSignal;
      commitGuard: () => void;
      onTerminalWriteStarted: () => void;
      onReserved: () => void;
    },
  ) => Promise<void>;
  updateWatcherState?: (
    job: OnExitCronJob,
    patch: Pick<CronJob["state"], "lastError" | "consecutiveErrors">,
  ) => Promise<CronJob | void>;
  ownerAccess?: CronOwnerAccess;
  logger: Logger;
};

export type CronExitWatchers = {
  reconcile: (jobs: CronJob[]) => void;
  cancel: (jobId: string) => void;
  /** Cancels a job's watchers and waits for their processes to end. */
  stop: (jobId: string) => Promise<void>;
  cancelAll: () => Promise<void>;
  activeJobIds: () => string[];
  updateHandlers: (handlers: CronExitWatcherHandlers) => Promise<void> | void;
};

const SCOPE_PREFIX = "cron-exit";

function scopeKey(jobId: string): string {
  return `${SCOPE_PREFIX}:${jobId}`;
}

function isWatchableExitJob(job: CronJob, defaultAgentId?: string): job is OnExitCronJob {
  return (
    job.enabled &&
    tryResolveCronJobEffectiveAgentId(job, defaultAgentId) !== undefined &&
    hasCanonicalCronDeliveryMode(job.delivery) &&
    job.schedule.kind === "on-exit"
  );
}

export function createCronExitWatchers(
  initialHandlers: CronExitWatcherHandlers,
  scheduler: GatewayScheduler,
): CronExitWatchers {
  const spawnBroker = getSpawnBroker();
  let handlers = initialHandlers;
  let retries = scheduler.scope();
  const ownerSettlements = new Set<Promise<void>>();
  const settleOwnerCallback = async <T>(operation: Promise<T>): Promise<T> => {
    const settlement = operation.then(
      () => undefined,
      () => undefined,
    );
    ownerSettlements.add(settlement);
    try {
      return await operation;
    } finally {
      ownerSettlements.delete(settlement);
    }
  };
  const shell = resolveExitWatchShell();
  type WatcherSlot = {
    job: OnExitCronJob;
    run: ManagedRun | undefined;
    fired: boolean;
    terminalPersisting: boolean;
    cancelled: boolean;
    admission: AbortController | undefined;
    lifecycleSettled: boolean;
    armed: ReturnType<typeof createDeferredCore<void>>;
    closeScope: (() => Promise<void>) | undefined;
    settlement: ReturnType<typeof createDeferredCore<void>>;
    settlementFailure?: { error: unknown };
    command: string;
    cwd: string | undefined;
    consecutiveFailures: number;
    retryJob: GatewayScheduledJob | undefined;
    ownerBlocked?: true;
  };
  const active = new Map<string, WatcherSlot>();
  const settlingSlots = new Set<WatcherSlot>();

  const cancel = (jobId: string, preserveReserved = false) => {
    const slots = new Set(Array.from(settlingSlots).filter((slot) => slot.job.id === jobId));
    const current = active.get(jobId);
    if (current) {
      slots.add(current);
    }
    if (slots.size === 0) {
      return;
    }
    for (const slot of slots) {
      slot.cancelled = true;
      if (!preserveReserved || !slot.fired) {
        slot.admission?.abort();
      }
      slot.retryJob?.cancel();
      slot.retryJob = undefined;
      if (!slot.lifecycleSettled) {
        settlingSlots.add(slot);
      }
      if (!slot.terminalPersisting && active.get(jobId) === slot) {
        active.delete(jobId);
      }
      slot.run?.cancel("manual-cancel");
    }
    try {
      handlers.getProcessSupervisor().cancelScope(scopeKey(jobId), "manual-cancel");
    } catch (err) {
      handlers.logger.warn({ err: String(err), jobId }, "cron-exit: cancel watcher failed");
    }
  };

  const arm = (job: OnExitCronJob, consecutiveFailures = 0): Promise<void> => {
    if (!isWatchableExitJob(job, handlers.getDefaultAgentId?.())) {
      return Promise.resolve();
    }
    const predecessors = Array.from(settlingSlots).filter((previous) => previous.job.id === job.id);
    if (predecessors.some((previous) => previous.settlementFailure)) {
      return Promise.resolve();
    }
    const armed = createDeferredCore();
    const command = job.schedule.command;
    const cwd = job.schedule.cwd;
    const slot: WatcherSlot = {
      job,
      run: undefined,
      fired: false,
      terminalPersisting: false,
      cancelled: false,
      admission: undefined,
      lifecycleSettled: false,
      armed,
      closeScope: undefined,
      settlement: createDeferredCore(),
      command,
      cwd,
      consecutiveFailures,
      retryJob: undefined,
    };
    active.set(job.id, slot);
    const owns = () => active.get(job.id) === slot;
    const persistWatcherState = async (
      patch: Pick<CronJob["state"], "lastError" | "consecutiveErrors">,
    ) => {
      const owner = handlers;
      if (!owner.updateWatcherState) {
        return;
      }
      try {
        const updated = await settleOwnerCallback(owner.updateWatcherState(slot.job, patch));
        if (owns() && updated && isWatchableExitJob(updated, handlers.getDefaultAgentId?.())) {
          slot.job = updated;
        }
      } catch (err) {
        owner.logger.warn(
          { err: String(err), jobId: slot.job.id },
          "cron-exit: failed to persist watcher state",
        );
      }
    };
    const scheduleRetry = (
      error: unknown,
      phase: "spawn" | "wait" | "admission",
      failures: number,
      run: () => void | Promise<void>,
    ) => {
      const delayMs =
        ON_EXIT_WATCH_RETRY_BACKOFF_MS[
          Math.min(failures - 1, ON_EXIT_WATCH_RETRY_BACKOFF_MS.length - 1)
        ]!;
      const retry = retries.schedule({ id: `${scopeKey(job.id)}:retry`, delayMs, run });
      handlers.logger.warn(
        { err: String(error), jobId: job.id, retryInMs: delayMs },
        `cron-exit: watcher ${phase} failed; retry scheduled`,
      );
      return retry;
    };
    const retryWatch = async (error: unknown, phase: "spawn" | "wait") => {
      if (!owns() || slot.cancelled) {
        return;
      }
      slot.consecutiveFailures += 1;
      const errorText = `${phase} failed: ${String(error)}`;
      await persistWatcherState({
        lastError: `cron on-exit watcher ${errorText}`,
        consecutiveErrors: slot.consecutiveFailures,
      });
      if (!owns() || slot.cancelled) {
        return;
      }
      slot.retryJob = scheduleRetry(error, phase, slot.consecutiveFailures, () => {
        slot.retryJob = undefined;
        if (!owns() || slot.cancelled) {
          return undefined;
        }
        active.delete(slot.job.id);
        return arm(slot.job, slot.consecutiveFailures);
      });
    };
    void runInDetachedAsyncContext(() =>
      runWithSpawnBroker(spawnBroker, async () => {
        for (const previous of predecessors) {
          await previous.armed.promise;
          await previous.closeScope?.();
          if (previous.settlementFailure) {
            throw previous.settlementFailure.error;
          }
        }
        if (!owns() || slot.cancelled) {
          return;
        }
        const supervisor = handlers.getProcessSupervisor();
        const closeScope = supervisor.acquireScopeCleanup(scopeKey(job.id), {
          processTree: "required-all",
        });
        slot.closeScope = closeScope;
        let exit: Awaited<ReturnType<ManagedRun["wait"]>> | undefined;
        try {
          const runProcess = async (signal?: AbortSignal) => {
            const stop = () => {
              if (owns()) {
                cancel(job.id);
              }
            };
            signal?.addEventListener("abort", stop, { once: true });
            try {
              signal?.throwIfAborted();
              const access = handlers.ownerAccess?.assert(slot.job);
              if (access) {
                await access;
              }
              const run = await supervisor.spawn({
                initiateSpawn: (launch) => {
                  const owner = handlers;
                  const current = owner.getJob ? owner.getJob(job.id) : slot.job;
                  signal?.throwIfAborted();
                  if (
                    !owns() ||
                    slot.cancelled ||
                    !current ||
                    !isWatchableExitJob(current, owner.getDefaultAgentId?.()) ||
                    current.schedule.command !== command ||
                    current.schedule.cwd !== cwd
                  ) {
                    throw new Error("cron on-exit watcher no longer owns this launch");
                  }
                  if (!slot.job.operatorSource) {
                    assertCronHumanOwner(current);
                  }
                  return launch();
                },
                scopeKey: scopeKey(job.id),
                replaceExistingScope: true,
                mode: "child",
                argv: [shell.command, ...shell.argsFor(command)],
                ...(cwd ? { cwd } : {}),
                env: markOpenClawExecEnv({ ...process.env }),
                timeoutMs: ON_EXIT_WATCH_TIMEOUT_MS,
                captureOutput: true,
              });
              slot.run = run;
              if (!owns() || slot.cancelled || signal?.aborted) {
                run.cancel("manual-cancel");
              } else {
                handlers.logger.info(
                  { jobId: job.id, runId: run.runId, command },
                  "cron-exit: watcher armed",
                );
              }
              armed.resolve();
              return await run.wait();
            } finally {
              await closeScope();
              signal?.removeEventListener("abort", stop);
            }
          };
          if (slot.job.operatorSource) {
            const runUnderSource = handlers.runUnderSource;
            if (!runUnderSource) {
              throw new CronOperatorSourceError("Scheduled host-process admission is unavailable");
            }
            exit = await runUnderSource(
              slot.job,
              () => {
                if (!owns() || slot.cancelled) {
                  throw new Error("cron on-exit watcher no longer owns this launch");
                }
              },
              runProcess,
            );
          } else {
            exit = await runProcess();
          }
        } catch (err) {
          await closeScope();
          if (
            err instanceof CronOperatorSourceError ||
            (err instanceof CronHumanOwnerUnavailableError && !err.retryable)
          ) {
            if (owns() && !slot.cancelled) {
              handlers.logger.warn(
                { jobId: job.id, err: err.message },
                "cron-exit: owner unavailable",
              );
              await persistWatcherState({ lastError: err.message });
              slot.ownerBlocked = true;
              const { ownerAccess } = handlers;
              if (
                ownerAccess &&
                err instanceof CronHumanOwnerUnavailableError &&
                err.refusal === "automation-owner-access-ended"
              ) {
                await settleOwnerCallback(ownerAccess.pause(slot.job));
              }
            }
            return;
          }
          await retryWatch(err, slot.run ? "wait" : "spawn");
          return;
        }
        if (!owns() || slot.cancelled) {
          return;
        }
        if (predecessors.length > 0) {
          await Promise.all(predecessors.map((previous) => previous.settlement.promise));
          const failed = predecessors.find((previous) => previous.settlementFailure);
          if (failed?.settlementFailure) {
            throw failed.settlementFailure.error;
          }
        }
        let admissionFailures = 0;
        while (owns() && !slot.cancelled) {
          const owner = handlers;
          const admission = new AbortController();
          slot.admission = admission;
          try {
            await settleOwnerCallback(
              owner.fireOnExit(
                slot.job,
                {
                  exitCode: exit.exitCode,
                  reason: exit.reason,
                  stdout: exit.stdout,
                  stderr: exit.stderr,
                  timedOut: exit.timedOut,
                  noOutputTimedOut: exit.noOutputTimedOut,
                },
                {
                  signal: admission.signal,
                  commitGuard: () => {
                    if (admission.signal.aborted || (!slot.fired && (!owns() || slot.cancelled))) {
                      throw new Error("cron on-exit watcher no longer owns this exit");
                    }
                  },
                  onTerminalWriteStarted: () => {
                    slot.terminalPersisting = true;
                  },
                  onReserved: () => {
                    slot.fired = true;
                    slot.terminalPersisting = true;
                  },
                },
              ),
            );
          } catch (err) {
            if (!owns() || slot.cancelled) {
              return;
            }
            if (owner !== handlers && !slot.fired) {
              continue;
            }
            if (!slot.fired && isSqliteLockError(err)) {
              slot.terminalPersisting = false;
              const closing = retries.signal;
              const ready = createDeferredCore();
              const retry = scheduleRetry(err, "admission", ++admissionFailures, ready.resolve);
              await waitForAbortSignal(AbortSignal.any([admission.signal, closing]), ready.promise);
              retry.cancel();
              if (closing.aborted) {
                return;
              }
              continue;
            }
            active.delete(job.id);
            owner.logger.warn(
              { err: String(err), jobId: job.id },
              "cron-exit: fireOnExit after exit failed",
            );
          } finally {
            slot.admission = undefined;
            slot.terminalPersisting = false;
          }
          if (owner === handlers || slot.fired) {
            return;
          }
        }
      })
        .catch((error: unknown) => {
          slot.settlementFailure = { error };
          handlers.logger.warn(
            { err: String(error), jobId: job.id, runId: slot.run?.runId },
            "cron-exit: cleanup failed; recover the command before restarting the Gateway",
          );
        })
        .finally(() => {
          armed.resolve();
          slot.lifecycleSettled = true;
          if (slot.settlementFailure) {
            settlingSlots.add(slot);
          } else {
            settlingSlots.delete(slot);
          }
          if ((slot.cancelled || slot.settlementFailure) && active.get(job.id) === slot) {
            active.delete(job.id);
          }
          slot.settlement.resolve(undefined);
        }),
    );
    return armed.promise;
  };

  const reconcile = (jobs: CronJob[]) => {
    if (retries.signal.aborted) {
      retries = scheduler.scope();
    }
    const jobsById = new Map(jobs.map((job) => [job.id, job] as const));
    const want = new Map(
      jobs
        .filter((job): job is OnExitCronJob =>
          isWatchableExitJob(job, handlers.getDefaultAgentId?.()),
        )
        .map((j) => [j.id, j] as const),
    );
    for (const [jobId, slot] of Array.from(active.entries())) {
      if (!want.has(jobId)) {
        const storedJob = jobsById.get(jobId);
        if (
          slot.terminalPersisting &&
          storedJob?.schedule.kind === "on-exit" &&
          !storedJob.enabled &&
          slot.command === storedJob.schedule.command &&
          slot.cwd === storedJob.schedule.cwd
        ) {
          continue;
        }
        cancel(jobId);
      }
    }
    for (const [jobId, job] of want) {
      const slot = active.get(jobId);
      if (slot) {
        const { command, cwd } = job.schedule;
        if (
          !slot.fired &&
          slot.command === command &&
          slot.cwd === cwd &&
          (slot.run !== undefined ||
            (slot.job.ownerProfileId === job.ownerProfileId &&
              (!slot.ownerBlocked ||
                isDeepStrictEqual(slot.job.operatorSource, job.operatorSource))))
        ) {
          slot.job = job;
          continue;
        }
        cancel(jobId, slot.fired && slot.command === command && slot.cwd === cwd);
      }
      void arm(job);
    }
  };

  const settleSlots = async (slots: readonly WatcherSlot[]) => {
    await Promise.all(slots.map((slot) => slot.settlement.promise));
    const failed = slots.find((slot) => slot.settlementFailure);
    if (failed?.settlementFailure) {
      throw failed.settlementFailure.error;
    }
  };
  const stop = async (jobId: string) => {
    cancel(jobId);
    await settleSlots(Array.from(settlingSlots).filter((slot) => slot.job.id === jobId));
  };
  const cancelAll = async () => {
    const closingRetries = retries;
    closingRetries.beginClose();
    const jobIds = new Set([...active.keys(), ...Array.from(settlingSlots, (slot) => slot.job.id)]);
    for (const jobId of jobIds) {
      cancel(jobId);
    }
    const slots = Array.from(settlingSlots);
    await Promise.all([closingRetries.stop(), settleSlots(slots)]);
  };

  return {
    reconcile,
    cancel,
    stop,
    cancelAll,
    activeJobIds: () =>
      Array.from(
        new Set([
          ...Array.from(active.entries())
            .filter(([, slot]) => !slot.fired && !slot.ownerBlocked)
            .map(([jobId]) => jobId),
          ...Array.from(settlingSlots, (slot) => slot.job.id),
        ]),
      ),
    updateHandlers: (nextHandlers) => {
      if (handlers !== nextHandlers) {
        handlers = nextHandlers;
        for (const slot of active.values()) {
          if (!slot.terminalPersisting) {
            slot.admission?.abort();
          }
        }
      }
      if (ownerSettlements.size > 0) {
        return Promise.all(ownerSettlements).then(() => undefined);
      }
      return undefined;
    },
  };
}
