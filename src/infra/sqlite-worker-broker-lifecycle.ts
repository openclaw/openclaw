import { getChildLogger } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { ensureSqliteLibrarySelected } from "./bun-sqlite-library.js";
import { extractErrorCode } from "./errors.js";
import { resolveNodeCompileCacheEnv } from "./node-compile-cache-env.js";
import type { RuntimeWorkerGeneration } from "./runtime-worker-generation.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "./sqlite-lifecycle-errors.js";
import {
  receiveSqliteWorkerReply,
  type SqliteWorkerReplyOwner,
} from "./sqlite-worker-broker-reply.js";
import type {
  Actor,
  EnqueueOptions,
  Slot,
  StoreClient,
  PreparedSqliteWorkerOpen,
} from "./sqlite-worker-broker.types.js";
import { SqliteWorkerError, type SqliteWorkerReply } from "./sqlite-worker-contract.js";
import { createCpuTrackedWorker, markWorkerRetirement } from "./worker-cpu.js";

/** The broker retains these maps; this owner drains clients before native close custody. */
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
  async function acquireSlot(
    options: PreparedSqliteWorkerOpen,
    limits: { maxWorkers: number; maxStores: number },
    createReplyOwner: (slot: Slot) => SqliteWorkerReplyOwner,
  ): Promise<Slot> {
    options.assertCurrent?.();
    const shareWorkers = explicitSqliteCloseReleasesNativeResources;
    const hasEphemeral = Boolean(options.target) || [...slots].some((slot) => slot.ephemeral);
    const available = [...slots].filter(
      (slot) =>
        !slot.ephemeral &&
        !slot.failed &&
        !slot.retiring &&
        slot.runtimeGeneration === options.runtimeGeneration,
    );
    // A retained updater cannot borrow another generation's carrier or evict its actors.
    // One extra slot belongs to the broker, not to each generation requesting one.
    const borrowedGenerationSlot =
      shareWorkers &&
      !hasEphemeral &&
      options.runtimeGeneration !== undefined &&
      available.length === 0 &&
      slots.size >= limits.maxWorkers &&
      ![...slots].some((slot) => slot.borrowedGenerationSlot);
    if (
      !borrowedGenerationSlot &&
      slots.size >= (shareWorkers || hasEphemeral ? limits.maxWorkers : limits.maxStores)
    ) {
      if (options.target || !available.length || !shareWorkers) {
        const retiring = [...slots].filter((slot) => Boolean(slot.failed || slot.retiring));
        if (retiring.length > 0) {
          await Promise.race(retiring.map(({ exit }) => exit));
          return acquireSlot(options, limits, createReplyOwner);
        }
        throw new SqliteWorkerError(
          `SQLite worker ${shareWorkers ? "runtime" : "store"} capacity reached`,
          "overloaded",
        );
      }
      const selected = available.reduce((left, right) =>
        left.actors.size <= right.actors.size ? left : right,
      );
      selected.pendingOpens += 1;
      return selected;
    }
    return createSlot(options, borrowedGenerationSlot, createReplyOwner);
  }

  function createSlot(
    options: PreparedSqliteWorkerOpen,
    borrowedGenerationSlot: boolean,
    createReplyOwner: (slot: Slot) => SqliteWorkerReplyOwner,
  ): Slot {
    ensureSqliteLibrarySelected();
    options.assertCurrent?.();
    // Slot listeners share this closure scope; never capture the opening admission in it.
    const { carrierUrl } = options;
    const { worker, exited } = runInDetachedAsyncContext(() => ({
      worker: createCpuTrackedWorker(carrierUrl, {
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        env: resolveNodeCompileCacheEnv(),
        execArgv: resolveRuntimeWorkerThreadExecArgv(carrierUrl),
      }),
      exited: createDeferredCore(),
    }));
    const slot: Slot = {
      ...(options.target ? { ephemeral: true as const } : {}),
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
    let departureReported = false;
    const reportDeparture = (event: "error" | "messageerror" | number, error?: unknown) => {
      if (departureReported || slot.retiring || slot.failed) {
        return;
      }
      departureReported = true;
      try {
        const reason =
          typeof event === "number"
            ? `exit code ${event}`
            : event === "error" && extractErrorCode(error) === "ERR_WORKER_OUT_OF_MEMORY"
              ? "ERR_WORKER_OUT_OF_MEMORY"
              : event;
        getChildLogger({ subsystem: "infra/sqlite-worker" }).warn(
          "SQLite store worker left without a retirement request",
          { reason },
        );
      } catch {
        return;
      }
    };
    worker.on("message", (reply: SqliteWorkerReply) => slot.receiveReply(reply));
    worker.on("error", (error) => {
      markWorkerRetirement(worker, "failure");
      reportDeparture("error", error);
      fail(slot, error);
    });
    worker.on("messageerror", (error) => {
      markWorkerRetirement(worker, "failure");
      reportDeparture("messageerror");
      fail(slot, error);
    });
    worker.once("exit", (code) => {
      slot.exited = true;
      const error = new Error(`SQLite worker exited with code ${code}`);
      reportDeparture(code);
      fail(slot, error);
      for (const actor of slot.actors) {
        actor.backendClosed = true;
        actor.markNativeStopped();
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
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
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
    // References drop only after accepted scopes and commands finish, independently
    // of a client close that may already be waiting on native termination.
    // Failed commands keep their references until the worker actually exits.
    actor.settlement = drained.promise;
    const clients = [...stores.values()].filter((client) => client.actor === actor);
    // Seal every client synchronously, then drain accepted scopes before native close custody.
    actor.retirement = (async () => {
      const results = await Promise.allSettled(clients.map((client) => client.close()));
      await actor.settlement;
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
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
          errors.push(error);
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
          // Unproven close retains pathname ownership until VM exit.
          await retire(actor.slot);
        }
      } catch (error) {
        errors.push(error);
      } finally {
        forget(actor);
      }
      throwSqliteLifecycleErrors(errors, "SQLite worker actor cleanup failed");
    })().finally(() => {
      actor.closing = undefined;
    });
    return actor.closing;
  }

  function forget(actor: Actor): void {
    if (actors.get(actor.key) === actor) {
      actors.delete(actor.key);
    }
    actor.slot.actors.delete(actor);
    actor.cleanupState = "complete";
  }

  async function retireEmpty(slot: Slot): Promise<void> {
    if (!slot.actors.size && !slot.pendingOpens) {
      await retire(slot);
    }
  }

  function retire(slot: Slot): Promise<void> {
    slot.retiring ??= (async () => {
      const errors: unknown[] = [];
      if (!slot.exited) {
        markWorkerRetirement(slot.worker, slot.failed ? "failure" : "closed");
        try {
          await slot.worker.terminate();
        } catch (error) {
          errors.push(error);
        }
      }
      await slot.exit;
      throwSqliteLifecycleErrors(errors, "SQLite worker retirement cleanup failed");
    })().finally(() => {
      slot.retiring = undefined;
    });
    return slot.retiring;
  }

  return {
    acquireSlot,
    createSlot,
    settleGeneration,
    releaseActorReference,
    rejectSlotAdmission,
    retireActor,
    closeActor,
    forget,
    retireEmpty,
    retire,
  };
}
