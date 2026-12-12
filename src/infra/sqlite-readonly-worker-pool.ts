import { isWorkerIdleForPressure } from "@openclaw/worker-runtime";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SpawnBrokerHost } from "../process/spawn-broker/host.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createStateWorkerMemoryPressureSubscription } from "../state/openclaw-state-worker-memory-pressure.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { getSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import { throwSettledAggregate } from "./error-graph-internal.js";
import { isMemoryPressureHigh } from "./host-memory.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import { sqliteReadOnlyOperationRequiresProcessRetirement } from "./sqlite-readonly-operation-lifecycle.js";
import {
  readOnlyWorkerScope,
  type SqliteReadOnlyWorkerScope,
} from "./sqlite-readonly-worker-context.js";
import type {
  SqliteAuthProfileReadOptions,
  SqliteBackupEngineReadOptions,
  SqliteReadOnlyOperationOptions,
  SqliteReadOnlyWorkerValue,
} from "./sqlite-readonly-worker-protocol.js";
import type {
  SqliteReadOnlyWorkerLaunch,
  SqliteReadOnlyWorkerSession,
} from "./sqlite-readonly-worker-session-types.js";
import {
  isSameSqliteReadOnlyWorkerHost,
  isSameSqliteReadOnlyWorkerLaunch,
} from "./sqlite-readonly-worker-session.js";
import { classifyWorkerRequest } from "./sqlite-worker-request-class.js";
import { trackWorkerRequest } from "./worker-request-diagnostics.js";

const log = createSubsystemLogger("state/sqlite");

type PooledSqliteReadOptions =
  | SqliteAuthProfileReadOptions
  | SqliteReadOnlyOperationOptions
  | SqliteBackupEngineReadOptions;

function trackSqliteRead(options: PooledSqliteReadOptions) {
  return trackWorkerRequest(
    "sqlite_read",
    classifyWorkerRequest(options.mode === "operation" ? options.command.type : options.mode),
    options.signal,
  );
}

export function createSqliteReadOnlyWorkerPool(
  createSession: (
    launch: SqliteReadOnlyWorkerLaunch & { pooledRead: true },
  ) => SqliteReadOnlyWorkerSession,
) {
  // Process reuse is bounded independently of request scopes. Each slot serializes
  // its requests; cancellation retires only the active child, never another slot.
  const scopedReadWorkers: Array<{
    launch?: SqliteReadOnlyWorkerLaunch;
    session?: SqliteReadOnlyWorkerSession;
    tail: Promise<void>;
    queued: number;
    idle?: ReturnType<typeof setTimeout>;
    idleSince?: number;
    pressureRetirement?: number;
    releasedInBatch?: number;
    leased?: { started: boolean };
    quarantined?: { error: unknown };
  }> = [];
  let nextPressureBatch = 0;
  const SCOPED_READ_WORKER_LIMIT = 4;
  const SCOPED_READ_WORKER_IDLE_MS = 60_000;
  const statefulReadWorkers = new WeakMap<
    SqliteReadOnlyWorkerScope,
    (typeof scopedReadWorkers)[number]
  >();
  const readWorkerReleaseWaiters = new Set<() => void>();
  const closingBrokers = new WeakSet<SpawnBrokerHost>();
  const refreshPressureSubscription = createStateWorkerMemoryPressureSubscription(
    () =>
      scopedReadWorkers.some((slot) => slot.idleSince !== undefined && !slot.session?.isRetired()),
    (critical) => {
      for (const slot of scopedReadWorkers) {
        if (
          slot.session &&
          !slot.leased &&
          !slot.quarantined &&
          slot.queued === 0 &&
          isWorkerIdleForPressure(slot.idleSince, critical)
        ) {
          void retireIdleSlot(slot, true);
        }
      }
    },
  );
  const assertBrokerOpen = (launch: SqliteReadOnlyWorkerLaunch) => {
    if (launch.transport.kind === "broker" && closingBrokers.has(launch.transport.owner)) {
      throw new Error("SQLite read-only worker broker is closing");
    }
  };

  function pressureBatchFor(launch: SqliteReadOnlyWorkerLaunch) {
    return scopedReadWorkers.find(
      (slot) =>
        slot.pressureRetirement !== undefined &&
        slot.launch &&
        isSameSqliteReadOnlyWorkerHost(slot.launch, launch),
    )?.pressureRetirement;
  }

  function notifyWorkerRelease() {
    for (const released of readWorkerReleaseWaiters) {
      released();
    }
  }

  async function waitForWorkerRelease(signal?: AbortSignal) {
    let released!: () => void;
    const availableWorker = runInDetachedAsyncContext(
      () =>
        new Promise<void>((resolve) => {
          released = resolve;
        }),
    );
    readWorkerReleaseWaiters.add(released);
    try {
      await racePromiseWithAbortSignal(availableWorker, signal, (aborted) => aborted.reason);
    } finally {
      readWorkerReleaseWaiters.delete(released);
    }
  }

  async function closeSlot(slot: (typeof scopedReadWorkers)[number]) {
    const worker = slot.session;
    try {
      await worker?.close();
      if (slot.session === worker) {
        // Only a confirmed exit frees physical capacity during overlapping pressure
        // retirements. A vacant slot from an earlier burst supplies no such capacity.
        if (slot.pressureRetirement !== undefined && !slot.queued && !slot.leased) {
          slot.releasedInBatch = slot.pressureRetirement;
        }
        slot.session = undefined;
        settleSlot(slot);
      }
    } catch (error) {
      // An unconfirmed native exit still occupies capacity, but must not poison
      // compatible reads that can use another healthy slot.
      slot.quarantined = { error };
      throw error;
    } finally {
      if (slot.pressureRetirement !== undefined || slot.quarantined) {
        notifyWorkerRelease();
      }
      slot.pressureRetirement = undefined;
    }
  }

  async function selectScopedReadWorker(
    options: PooledSqliteReadOptions,
    launch: SqliteReadOnlyWorkerLaunch,
  ): Promise<(typeof scopedReadWorkers)[number]> {
    assertBrokerOpen(launch);
    const stateful =
      options.mode === "operation" &&
      (options.command.type === "pageCache.begin" || options.command.type === "pageCache.step");
    const scope = readOnlyWorkerScope.getStore();
    if (stateful) {
      if (!scope?.active) {
        throw new Error("Database page-cache warm requires an active read-only worker scope");
      }
      const retained = statefulReadWorkers.get(scope);
      if (retained) {
        if (!retained.launch || !isSameSqliteReadOnlyWorkerLaunch(retained.launch, launch)) {
          throw new Error("Database page-cache warm worker launch changed during its scope");
        }
        return retained;
      }
      if (options.command.type === "pageCache.step") {
        throw new Error("Database page-cache warm is no longer active");
      }
    }
    for (;;) {
      assertBrokerOpen(launch);
      options.signal?.throwIfAborted();
      const available = scopedReadWorkers.filter(
        (candidate) => !candidate.leased && !candidate.quarantined,
      );
      let slot = available.find(
        (candidate) =>
          candidate.launch && isSameSqliteReadOnlyWorkerLaunch(candidate.launch, launch),
      );
      if (!slot) {
        const batch = pressureBatchFor(launch);
        if (batch !== undefined) {
          slot = available.find(
            (candidate) => !candidate.launch && candidate.releasedInBatch === batch,
          );
        }
        if (!slot) {
          const idle = available.find(
            (candidate) =>
              candidate.idleSince !== undefined &&
              candidate.queued === 0 &&
              candidate.session &&
              !candidate.session.isRetired() &&
              candidate.launch &&
              isSameSqliteReadOnlyWorkerHost(candidate.launch, launch),
          );
          if (idle && isMemoryPressureHigh()) {
            // Reserve the replacement environment while the old child exits. Matching
            // arrivals share the close promise in its tail before a fresh child starts.
            void retireIdleSlot(idle, true);
            idle.launch = launch;
            slot = idle;
          } else if (batch !== undefined) {
            // Grow only after an actual exit. An idle replacement can itself make
            // room without waiting for another, slower retirement in this batch.
            await waitForWorkerRelease(options.signal);
            continue;
          }
        }
      }
      slot ??= available.find((candidate) => !candidate.launch);
      if (!slot && scopedReadWorkers.length < SCOPED_READ_WORKER_LIMIT) {
        slot = { launch, tail: Promise.resolve(), queued: 0 };
        scopedReadWorkers.push(slot);
      }
      slot ??= available.find((candidate) => candidate.queued === 0 && !candidate.session);
      slot ??= available.reduce<(typeof scopedReadWorkers)[number] | undefined>(
        (best, candidate) => (!best || candidate.queued < best.queued ? candidate : best),
        undefined,
      );
      if (slot) {
        // A selected read is no longer idle, even before its awaiting caller resumes.
        clearTimeout(slot.idle);
        slot.idleSince = undefined;
        // Reserve a vacant slot before run() resumes so simultaneous matching reads share its tail.
        slot.launch ??= launch;
        if (stateful && scope) {
          const retained = slot;
          const lease = { started: false };
          retained.leased = lease;
          statefulReadWorkers.set(scope, retained);
          // Stateful iterators span requests; their scope joins native retirement
          // before making the slot available to another launch or caller.
          scope.releaseReadWorker = async () => {
            try {
              if (lease.started) {
                await retained.tail;
                await closeSlot(retained);
              }
            } finally {
              retained.leased = undefined;
              statefulReadWorkers.delete(scope);
              scope.releaseReadWorker = undefined;
              settleSlot(retained);
              notifyWorkerRelease();
            }
          };
        }
        return slot;
      }
      if (scopedReadWorkers.every((candidate) => candidate.quarantined)) {
        throw new AggregateError(
          scopedReadWorkers.map((candidate) => candidate.quarantined?.error),
          "SQLite read-only worker capacity is held by unconfirmed cleanup",
        );
      }
      await waitForWorkerRelease(options.signal);
    }
  }

  function settleSlot(slot: (typeof scopedReadWorkers)[number]) {
    if (slot.queued || slot.leased || slot.quarantined) {
      return;
    }
    if (!slot.session) {
      // Keep the slot and its queue: a selector may already be resuming with it.
      slot.launch = undefined;
      if (slot.releasedInBatch !== undefined && slot.pressureRetirement === undefined) {
        notifyWorkerRelease();
      }
    } else if (!slot.session.isRetired()) {
      slot.session.setIdle(true);
      armScopedReadWorkerIdle(slot);
      // A waiter can now reclaim this reader while another native close is pending.
      notifyWorkerRelease();
    }
  }

  function retireIdleSlot(
    slot: (typeof scopedReadWorkers)[number],
    pressure = false,
  ): Promise<void> {
    clearTimeout(slot.idle);
    slot.idleSince = undefined;
    refreshPressureSubscription();
    // Leave the retiring session in the slot until its native close has joined.
    const closing = runInDetachedAsyncContext(() => closeSlot(slot));
    slot.tail = closing.catch(() => {
      log.warn("Idle SQLite read-only worker cleanup failed");
    });
    if (pressure && slot.launch) {
      // Quarantine belongs to this slot. Other environments reselect healthy
      // capacity after the close attempt settles, including when cleanup fails.
      slot.pressureRetirement = pressureBatchFor(slot.launch) ?? ++nextPressureBatch;
    }
    return closing;
  }

  function armScopedReadWorkerIdle(slot: (typeof scopedReadWorkers)[number]) {
    if (
      slot.launch?.transport.kind === "broker" &&
      closingBrokers.has(slot.launch.transport.owner)
    ) {
      void retireIdleSlot(slot);
      return;
    }
    slot.idleSince = performance.now();
    refreshPressureSubscription();
    slot.idle = runInDetachedAsyncContext(() =>
      setTimeout(() => {
        void retireIdleSlot(slot);
      }, SCOPED_READ_WORKER_IDLE_MS),
    );
    slot.idle.unref();
  }

  const run = async function runSqliteScopedReadWorker(
    pathname: string,
    options: PooledSqliteReadOptions,
    launch: SqliteReadOnlyWorkerLaunch,
    observation = trackSqliteRead(options),
  ): Promise<SqliteReadOnlyWorkerValue> {
    const stateful =
      options.mode === "operation" &&
      (options.command.type === "pageCache.begin" || options.command.type === "pageCache.step");
    let selected: (typeof scopedReadWorkers)[number] | undefined;
    try {
      selected = await selectScopedReadWorker(options, launch);
      assertBrokerOpen(launch);
    } catch (error) {
      if (selected && !selected.session) {
        settleSlot(selected);
      }
      observation.completed();
      throw error;
    }
    refreshPressureSubscription();
    selected.queued++;
    const previous = selected.tail;
    const operation = runInDetachedAsyncContext(() =>
      racePromiseWithAbortSignal(previous, options.signal, (signal) => signal.reason),
    )
      .then(async () => {
        options.signal?.throwIfAborted();
        if (selected.quarantined) {
          throw selected.quarantined.error;
        }
        observation.started();
        if (
          selected.leased &&
          options.mode === "operation" &&
          options.command.type === "pageCache.begin"
        ) {
          selected.leased.started = true;
        }
        if (selected.session && !selected.session.compatible(launch)) {
          await closeSlot(selected);
        }
        options.signal?.throwIfAborted();
        selected.launch = launch;
        if (!selected.session) {
          // Retirement can outlast broker admission. Never open a replacement on a closing owner.
          assertBrokerOpen(launch);
          selected.session = createSession({ ...launch, pooledRead: true });
          selected.releasedInBatch = undefined;
          const { closed } = selected.session;
          void runInDetachedAsyncContext(() =>
            closed.then(refreshPressureSubscription, refreshPressureSubscription),
          );
        }
        const worker = selected.session;
        worker.setIdle(false);
        try {
          const value = await worker.run(pathname, options);
          options.signal?.throwIfAborted();
          if (
            !stateful &&
            ((options.mode === "operation" &&
              sqliteReadOnlyOperationRequiresProcessRetirement(options.command.type)) ||
              !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources)
          ) {
            await closeSlot(selected);
          }
          return value;
        } catch (error) {
          // Confirm native retirement before releasing a failed request's bytes.
          try {
            await closeSlot(selected);
          } catch (cleanupError) {
            throw createSqliteLifecycleAggregateError(
              [error, cleanupError],
              "SQLite read and child cleanup failed",
              error,
            );
          }
          throw error;
        }
      })
      .finally(() => {
        observation.completed();
        selected.queued--;
        settleSlot(selected);
      });
    selected.tail = runInDetachedAsyncContext(() =>
      Promise.allSettled([previous, operation]).then(() => {}),
    );
    return operation;
  };
  return {
    run,
    async closeBroker(broker: SpawnBrokerHost): Promise<void> {
      closingBrokers.add(broker);
      // In-flight reads retire on settlement; broker shutdown may cancel them first.
      const outcomes = await Promise.allSettled(
        scopedReadWorkers
          .filter(
            (slot) =>
              slot.launch?.transport.kind === "broker" &&
              slot.launch.transport.owner === broker &&
              slot.session &&
              slot.queued === 0 &&
              !slot.leased &&
              !slot.quarantined,
          )
          .map((slot) => retireIdleSlot(slot)),
      );
      throwSettledAggregate(outcomes, "SQLite read-only broker worker cleanup failed");
    },
  };
}
