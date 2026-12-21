import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { clearActiveProgressLine } from "../../packages/terminal-core/src/progress-line.js";
import { getChildLogger } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { ensureSqliteLibrarySelected } from "./bun-sqlite-library.js";
import { extractErrorCode, readErrorCause } from "./errors.js";
import { resolveNodeCompileCacheEnv } from "./node-compile-cache-env.js";
import { createPostgresPoolEndpoints, postgresPoolTransferList } from "./postgres-sync/pool.js";
import type { RuntimeWorkerGeneration } from "./runtime-worker-generation.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import {
  claimsSharedHostSlot,
  createHostedWorker,
  isHostedWorkerEndpoint,
} from "./shared-worker-host.js";
import { sharedHostSqliteKeys } from "./shared-worker-host.types.js";
import {
  captureSqliteDatabaseAdmissions,
  createSqliteDatabaseAdmissionCursor,
  trackSqliteDatabaseAdmissionWorker,
} from "./sqlite-database-admission.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "./sqlite-lifecycle-errors.js";
import { SQLITE_WORKER_ADMISSION_TIMEOUT_MS } from "./sqlite-worker-broker-admission.js";
import { receiveSqliteWorkerReply } from "./sqlite-worker-broker-reply.js";
import type {
  Actor,
  EnqueueOptions,
  Slot,
  SqliteWorkerReplyOwner,
  StoreClient,
  PreparedSqliteWorkerOpen,
} from "./sqlite-worker-broker.types.js";
import { SqliteWorkerError, type SqliteWorkerReply } from "./sqlite-worker-contract.js";
import type { SqliteWorkerInputAdmission } from "./sqlite-worker-input-admission.js";
import { normalizeWorkerRequestClass } from "./sqlite-worker-request-class.js";
import { SqliteWorkerSlotCustody } from "./sqlite-worker-request-custody.js";
import {
  createCpuTrackedWorker,
  markWorkerRetirement,
  receiveWorkerMemoryPort,
} from "./worker-cpu.js";

type SqliteWorkerEvents = {
  on(event: "message", listener: (reply: SqliteWorkerReply) => void): unknown;
  on(event: "error" | "messageerror", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
};

function cleanupFailures(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}

export function createSqliteWorkerLifecycle({
  explicitSqliteCloseReleasesNativeResources,
  actors,
  slots,
  stores,
  enqueueClose,
  fail,
}: {
  explicitSqliteCloseReleasesNativeResources: boolean;
  actors: Map<string, Actor>;
  slots: Set<Slot>;
  stores: Map<object, StoreClient>;
  enqueueClose: (
    actor: Actor,
    maintenanceScope?: EnqueueOptions["maintenanceScope"],
  ) => Promise<unknown>;
  fail: (slot: Slot, error: unknown) => void;
}) {
  const retiringEmpty = new WeakSet<Slot>();
  const plannedEmptyExit = new WeakMap<Slot, Error>();
  function unpostedSlotSettled(slot: Slot): boolean {
    return (
      !slot.failed ||
      (slot.exited && slot.custody.retired && slot.failed === plannedEmptyExit.get(slot))
    );
  }
  function sealClients(
    waiters: Iterable<Iterable<(error?: unknown) => void>>,
    retainSharedState = false,
  ): void {
    for (const waiting of waiters) {
      for (const resume of waiting) {
        resume(new SqliteWorkerError("SQLite worker host is closing", "overloaded"));
      }
    }
    for (const client of stores.values()) {
      if (!retainSharedState || !client.actor.stateContext) {
        client.sealed = true;
      }
    }
  }

  async function closeHost({
    inputAdmission,
    operations,
    waiters,
  }: {
    inputAdmission: Pick<SqliteWorkerInputAdmission, "joinOpens" | "joinPreparations">;
    operations: Iterable<Promise<void>>;
    waiters: Iterable<Iterable<(error?: unknown) => void>>;
  }): Promise<void> {
    sealClients(waiters);
    const errors: unknown[] = [];
    try {
      await inputAdmission.joinOpens();
      await Promise.allSettled(operations);
      const results = await Promise.allSettled(
        [...actors.values()].map((actor) => closeActor(actor)),
      );
      errors.push(...cleanupFailures(results));
      await inputAdmission.joinPreparations();
    } catch (error) {
      errors.push(error);
    }
    errors.push(...cleanupFailures(await Promise.allSettled([...slots].map(retireEmpty))));
    if (errors.length) {
      throw new AggregateError(errors, "SQLite worker host cleanup failed");
    }
    stores.clear();
  }

  async function acquireSlot(
    options: PreparedSqliteWorkerOpen,
    limits: { maxWorkers: number; maxStores: number },
    createReplyOwner: (slot: Slot) => SqliteWorkerReplyOwner,
    excluded?: Slot,
  ): Promise<Slot> {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    options.signal?.throwIfAborted();
    const shareWorkers = explicitSqliteCloseReleasesNativeResources;
    const pool = [...slots].filter((slot) => slot.carrierClass === options.carrierClass);
    const maxWorkers =
      options.carrierClass && options.carrierClass !== "agent" ? 1 : limits.maxWorkers;
    const available = pool.filter(
      (slot) =>
        slot !== excluded &&
        !slot.custody.retired &&
        slot.runtimeGeneration === options.runtimeGeneration,
    );
    const borrowedGenerationSlot =
      !excluded &&
      shareWorkers &&
      options.runtimeGeneration !== undefined &&
      available.length === 0 &&
      pool.length >= maxWorkers &&
      !pool.some((slot) => slot.borrowedGenerationSlot);
    if (
      !borrowedGenerationSlot &&
      (shareWorkers ? pool.length >= maxWorkers : slots.size >= limits.maxStores)
    ) {
      if (
        excluded &&
        (!shareWorkers || !available.some((slot) => !slot.current && !slot.pendingOpens))
      ) {
        throw new SqliteWorkerError("Optional writer slot is busy", "overloaded");
      }
      if (!available.length || !shareWorkers) {
        const retiring = (shareWorkers ? pool : [...slots]).filter((slot) => slot.custody.retired);
        if (retiring.length > 0) {
          await racePromiseWithAbortSignal(
            Promise.race(retiring.map(({ exit }) => exit)),
            options.signal,
            (signal) => signal.reason,
          );
          return acquireSlot(options, limits, createReplyOwner, excluded);
        }
        throw new SqliteWorkerError(
          `SQLite worker ${shareWorkers ? "runtime" : "store"} capacity reached`,
          "overloaded",
        );
      }
      const idle = available.filter((slot) => !slot.current);
      let selected: Slot;
      if (idle.length === 0) {
        selected = await raceWithTimeout(
          Promise.race(
            available.map((slot) =>
              slot.current!.result.then(
                () => slot,
                () => slot,
              ),
            ),
          ),
          SQLITE_WORKER_ADMISSION_TIMEOUT_MS,
          () => {
            throw new SqliteWorkerError("SQLite worker queue capacity reached", "overloaded");
          },
          {
            signal: options.signal,
            onAbort: (signal) => {
              throw signal.reason;
            },
          },
        );
        options.signal?.throwIfAborted();
        options.assertCurrent?.();
        options.signal?.throwIfAborted();
        if (selected.custody.retired) {
          return acquireSlot(options, limits, createReplyOwner, excluded);
        }
      } else {
        selected = idle.reduce((left, right) =>
          left.actors.size <= right.actors.size ? left : right,
        );
      }
      selected.pendingOpens += 1;
      return selected;
    }
    return createSlot(options, borrowedGenerationSlot, createReplyOwner);
  }

  function createSlot(
    options: Pick<
      PreparedSqliteWorkerOpen,
      "carrierUrl" | "runtimeGeneration" | "assertCurrent" | "signal" | "carrierClass"
    >,
    borrowedGenerationSlot: boolean,
    createReplyOwner: (slot: Slot) => SqliteWorkerReplyOwner,
  ): Slot {
    options.signal?.throwIfAborted();
    ensureSqliteLibrarySelected();
    options.assertCurrent?.();
    options.signal?.throwIfAborted();
    const { carrierUrl } = options;
    const databaseAdmissionCursor = createSqliteDatabaseAdmissionCursor();
    const hostedKey =
      options.carrierClass === undefined ||
      options.carrierClass === "agent" ||
      options.carrierClass === "shared-state"
        ? sharedHostSqliteKeys[options.carrierClass ?? "agent"]
        : "";
    const hosted =
      hostedKey !== "" &&
      explicitSqliteCloseReleasesNativeResources &&
      claimsSharedHostSlot(carrierUrl, hostedKey);
    if (!hosted) {
      captureSqliteDatabaseAdmissions(databaseAdmissionCursor);
    }
    const postgresPool = hosted ? undefined : createPostgresPoolEndpoints();
    const { worker, exited } = runInDetachedAsyncContext(() => ({
      worker: hosted
        ? createHostedWorker(carrierUrl, {}, { key: hostedKey, ready: false })
        : createCpuTrackedWorker(
            carrierUrl,
            {
              resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16 },
              env: resolveNodeCompileCacheEnv(),
              execArgv: resolveRuntimeWorkerThreadExecArgv(carrierUrl),
              workerData: { postgresPool },
              transferList: postgresPoolTransferList(postgresPool),
            },
            () => slot.current?.observation.requestClass,
          ),
      exited: createDeferredCore(),
    }));
    if (!isHostedWorkerEndpoint(worker)) {
      worker.stderr.prependListener("data", clearActiveProgressLine);
      trackSqliteDatabaseAdmissionWorker(worker);
    }
    const slot: Slot = {
      carrierClass: options.carrierClass,
      postgresPoolSent: postgresPool !== undefined,
      custody: new SqliteWorkerSlotCustody(),
      databaseAdmissionCursor,
      runtimeGeneration: options.runtimeGeneration,
      ...(borrowedGenerationSlot ? { borrowedGenerationSlot: true as const } : {}),
      worker,
      receiveReply: (reply) => receiveSqliteWorkerReply(slot, reply, replyOwner),
      actors: new Set(),
      queue: [],
      exit: exited.promise,
      exited: false,
      pendingOpens: 1,
    };
    const replyOwner = createReplyOwner(slot);
    slots.add(slot);
    const events: SqliteWorkerEvents = worker;
    events.on("message", (reply: SqliteWorkerReply) => {
      if (!receiveWorkerMemoryPort(worker, reply)) {
        slot.receiveReply(reply);
      }
    });
    let departureReported = false;
    const reportDeparture = (event: "error" | "messageerror" | number, error?: Error) => {
      const isEndpoint = isHostedWorkerEndpoint(worker);
      if (departureReported || slot.custody.retired || (isEndpoint && worker.isStopping())) {
        return;
      }
      departureReported = true;
      try {
        const oom =
          event === "error" &&
          (extractErrorCode(error) === "ERR_WORKER_OUT_OF_MEMORY" ||
            (isEndpoint && extractErrorCode(readErrorCause(error)) === "ERR_WORKER_OUT_OF_MEMORY"));
        const exitCode =
          typeof event === "number" ? event : isEndpoint ? worker.executionExitCode : undefined;
        const observation = slot.current?.observation;
        getChildLogger({ subsystem: "infra/sqlite-worker" }).warn(
          "SQLite store worker left without a retirement request",
          {
            reason: oom ? "ERR_WORKER_OUT_OF_MEMORY" : typeof event === "number" ? "exit" : event,
            exitCode,
            requestClass: normalizeWorkerRequestClass(observation?.requestClass),
            threadId: observation?.threadId,
          },
        );
      } catch {}
    };
    const onError = (event: "error" | "messageerror", error: Error) => {
      if (!isHostedWorkerEndpoint(worker)) {
        markWorkerRetirement(worker, "failure");
      }
      reportDeparture(event, error);
      fail(slot, error);
    };
    events.on("error", (error) => onError("error", error));
    events.on("messageerror", (error) => onError("messageerror", error));
    events.once("exit", (code) => {
      const expected =
        retiringEmpty.has(slot) &&
        slot.custody.retired &&
        !slot.failed &&
        !slot.actors.size &&
        !slot.pendingOpens;
      slot.exited = true;
      reportDeparture(code);
      fail(slot, new Error(`SQLite worker exited with code ${code}`));
      if (expected && slot.failed) {
        plannedEmptyExit.set(slot, slot.failed);
      }
      for (const actor of slot.actors) {
        actor.backendClosed = true;
        actor.markNativeStopped();
        if (actor.cleanupState === "pending" && !actor.closing) {
          forget(actor);
        }
      }
      slots.delete(slot);
      exited.resolve();
    });
    worker.unref();
    return slot;
  }

  async function settleGeneration(
    generation: RuntimeWorkerGeneration,
  ): Promise<() => Promise<void>> {
    const retained = [...actors.values()].filter((actor) => actor.runtimeGeneration === generation);
    const retirement = Promise.allSettled(retained.map((actor) => retireActor(actor)));
    await Promise.all(retained.map(async (actor) => await actor.settlement));
    return async () => {
      const results = await retirement;
      const errors = cleanupFailures(results);
      throwSqliteLifecycleErrors(errors, "Retained SQLite worker cleanup failed");
      await Promise.all(
        [...slots]
          .filter((slot) => slot.runtimeGeneration === generation)
          .map((slot) => retireEmpty(slot)),
      );
    };
  }

  function releaseActorReference(actor: Actor): void {
    actor.references -= 1;
    if (!actor.references) {
      actor.onReferencesDrained?.();
    }
  }

  function bindClientRelease({
    actor,
    client,
    clientReservations,
    releasePaths,
    maintenanceScope,
    resumeScheduledMaintenance,
    readDraining,
  }: {
    actor: Actor;
    client: object;
    clientReservations: Set<object>;
    releasePaths: () => void;
    maintenanceScope: EnqueueOptions["maintenanceScope"];
    resumeScheduledMaintenance: (() => void) | undefined;
    readDraining: () => Promise<void> | undefined;
  }): (store: object, reclaiming: boolean) => Promise<void> {
    let referenceReleased = false;
    return async (store, reclaiming) => {
      if (!referenceReleased) {
        referenceReleased = true;
        resumeScheduledMaintenance?.();
        releaseActorReference(actor);
        stores.delete(store);
        clientReservations.delete(client);
        releasePaths();
      }
      const draining = readDraining();
      if (draining && !reclaiming && !actor.stateContext) {
        await draining;
      } else if (actor.slot.failed) {
        await actor.slot.exit;
      }
      if (!actor.references) {
        await closeActor(actor, maintenanceScope);
      }
    };
  }

  async function rejectSlotAdmission(slot: Slot, error: unknown): Promise<never> {
    slot.pendingOpens -= 1;
    try {
      await retireEmpty(slot);
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "SQLite slot admission and cleanup failed",
        error,
      );
    }
    throw error;
  }

  async function rejectActorAdmission(
    actor: Actor,
    error: unknown,
    maintenanceScope: EnqueueOptions["maintenanceScope"],
  ): Promise<never> {
    releaseActorReference(actor);
    if (!actor.references) {
      const errors = [error];
      try {
        if (actor.initialized) {
          await closeActor(actor, maintenanceScope);
        } else {
          const nativeOpenMayHaveEntered =
            actor.openDispatch.custody.postAttempted &&
            !actor.openDispatch.openNotEntered &&
            !actor.openDispatch.openRefused;
          if (!nativeOpenMayHaveEntered && !actor.slot.failed) {
            actor.backendClosed = true;
            actor.markNativeStopped();
            actor.cleanupState = "pending";
          }
          if (nativeOpenMayHaveEntered) {
            fail(actor.slot, error);
            await actor.slot.exit;
          }
          forget(actor);
          await retireEmpty(actor.slot);
        }
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "SQLite worker admission and cleanup failed", {
          cause: error,
        });
      }
    }
    throw error;
  }

  function retireActor(identity: object): Promise<void> {
    const actor = [...actors.values()].find((entry) => entry === identity);
    if (!actor) {
      return Promise.resolve();
    }
    if (actor.retirement) {
      return actor.retirement;
    }
    actor.retirementRequested = true;
    const drained = createDeferredCore();
    actor.onReferencesDrained = drained.resolve;
    if (!actor.references) {
      drained.resolve();
    }
    actor.settlement = drained.promise;
    const clients = [...stores.values()].filter((client) => client.actor === actor);
    actor.retirement = (async () => {
      const results = await Promise.allSettled(clients.map((client) => client.close()));
      await actor.settlement;
      const errors = cleanupFailures(results);
      if (!errors.length) {
        try {
          await closeActor(actor);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, "SQLite actor retirement failed", { cause: errors[0] });
      }
    })().finally(() => {
      actor.retirement = undefined;
      actor.onReferencesDrained = undefined;
    });
    return actor.retirement;
  }

  function closeActor(
    actor: Actor,
    maintenanceScope?: EnqueueOptions["maintenanceScope"],
  ): Promise<void> {
    if (actor.cleanupState === "complete") {
      return Promise.resolve();
    }
    if (actor.closing) {
      return actor.closing;
    }
    actor.cleanupState = "pending";
    actor.closing = (async () => {
      const errors: unknown[] = [];
      if (!actor.backendClosed) {
        try {
          await enqueueClose(actor, maintenanceScope);
          actor.backendClosed = true;
          if (explicitSqliteCloseReleasesNativeResources) {
            actor.markNativeStopped();
          }
        } catch (error) {
          if (error !== actor.slot.failed) {
            errors.push(error);
          }
          fail(actor.slot, error instanceof Error ? error : new Error(String(error)));
          await actor.slot.exit;
        }
      }
      try {
        if (
          !explicitSqliteCloseReleasesNativeResources ||
          actor.slot.failed ||
          (!actor.slot.pendingOpens && [...actor.slot.actors].every((entry) => entry.backendClosed))
        ) {
          await retire(actor.slot);
        }
      } catch (error) {
        errors.push(error);
      }
      throwSqliteLifecycleErrors(errors, "SQLite worker actor cleanup failed");
    })().finally(() => {
      actor.closing = undefined;
      if (!actor.slot.custody.retired || actor.slot.exited) {
        forget(actor);
      }
    });
    return actor.closing;
  }

  function forget(actor: Actor): void {
    const key = actor.sessionPeerKey ?? actor.key;
    if (actors.get(key) === actor) {
      actors.delete(key);
    }
    actor.slot.actors.delete(actor);
    actor.cleanupState = "complete";
  }

  async function retireEmpty(slot: Slot): Promise<void> {
    if (!slot.actors.size && !slot.pendingOpens) {
      if (!slot.custody.retired && !slot.failed) {
        retiringEmpty.add(slot);
      }
      await retire(slot);
    }
  }

  function retire(slot: Slot): Promise<void> {
    slot.custody.retire();
    slot.retiring ??= (async () => {
      if (!slot.exited) {
        if (!isHostedWorkerEndpoint(slot.worker)) {
          markWorkerRetirement(slot.worker, slot.failed ? "failure" : "closed");
        } else if (
          explicitSqliteCloseReleasesNativeResources &&
          !slot.failed &&
          !slot.pendingOpens &&
          [...slot.actors].every((actor) => actor.backendClosed)
        ) {
          slot.worker.retiring("closed");
        }
        await slot.worker.terminate();
      }
      await slot.exit;
    })().finally(() => {
      slot.retiring = undefined;
    });
    return slot.retiring;
  }

  return {
    sealClients,
    closeHost,
    acquireSlot,
    createSlot,
    settleGeneration,
    releaseActorReference,
    bindClientRelease,
    rejectSlotAdmission,
    unpostedSlotSettled,
    rejectActorAdmission,
    retireActor,
    closeActor,
    async retireFailedSlot(slot: Slot): Promise<void> {
      try {
        await retire(slot);
      } finally {
        await slot.exit;
      }
    },
  };
}
