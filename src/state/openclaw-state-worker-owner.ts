import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { SQLITE_IDLE_HANDLE_TTL_MS } from "../infra/sqlite-handle-lifecycle.js";
import {
  assertExistingDatabaseIdentity,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import type { SqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import {
  openSharedStateSqliteWorkerStore,
  closeUnclaimedSharedStateSqliteWorkers,
  hasUnclaimedSharedStateSqliteCleanup,
  isSqliteWorkerStoreAvailable,
  getSqliteWorkerActorIdentity,
  retireSqliteWorkerActor,
  runSqliteWorkerStoreOperation,
  SqliteWorkerError,
} from "../infra/sqlite-worker-store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "./openclaw-state-db-async-lifecycle.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  openClawStateDatabaseCache,
  publishOpenClawStateDatabaseWorkerAdmission,
  assertPublishedOpenClawStateDatabaseLifecycle,
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "./openclaw-state-db-cache.js";
import type { OpenClawDatabaseMaintenanceScope } from "./openclaw-state-maintenance-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import type {
  OpenClawStateWorkerCleanupOperations,
  OpenClawStateWorkerOperationOptions as OperationOptions,
} from "./openclaw-state-worker-contract.js";
import { createStateWorkerMemoryPressureSubscription } from "./openclaw-state-worker-memory-pressure.js";
import * as nativeLoss from "./openclaw-state-worker-native-loss.js";
import {
  assertOpenClawStateWorkerActorPath,
  assertOpenClawStateWorkerSchemaContext,
  captureOpenClawStateWorkerOpeningGuard,
  runWithCapturedWorkerContext,
} from "./openclaw-state-worker-operation.js";
import type {
  ActorRetirement,
  Entry,
  IdleTimer,
  Store,
  StoreOperations,
} from "./openclaw-state-worker-store.types.js";

const log = createSubsystemLogger("state/worker");
const SHARED_STATE_WORKER_IDLE_INSPECT_MS = 60_000;

function createSharedStateWorkerOwner() {
  const moduleUrl = resolveRuntimeProcessEntrypointUrl("sharedStateStore");
  const stores = new Set<Entry>();
  const activeEntries = new Set<Entry>();
  const retireWhenReleased = new WeakSet<Entry>();
  const retiring = new Map<Entry, { pending?: Promise<void>; actorSettlement?: Promise<void> }>();
  const retiringActors = new Map<object, ActorRetirement>();
  const refreshPressureSubscription = createStateWorkerMemoryPressureSubscription(
    () => stores.size > 0 || retiring.size > 0 || retiringActors.size > 0 || activeEntries.size > 0,
    retireIdleWorkers,
  );
  const matches = (entry: Entry, identity?: DatabasePathIdentity) =>
    identity === undefined || entry.context.admission.identity.key === identity.key;
  const hasActiveActorOperations = (entry: Entry) =>
    [...activeEntries].some((peer) => (entry.actor ? peer.actor === entry.actor : peer === entry));
  const clearIdleRetirement = (entry: Entry) => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };
  const hasPendingCleanup = (entry: Entry) =>
    entry.cleanup?.pending ??
    (!entry.context.maintenanceScope &&
      hasUnclaimedSharedStateSqliteCleanup(entry.context.admission.databasePath));
  const retire = (entry: Entry) => {
    clearIdleRetirement(entry);
    stores.delete(entry);
    let attempt = retiring.get(entry);
    if (!attempt) {
      attempt = {};
      retiring.set(entry, attempt);
    }
    refreshPressureSubscription();
    if (attempt.pending) {
      return attempt.pending;
    }
    if (entry.actor && retiringActors.has(entry.actor)) {
      return retireActor(entry.actor, entry.context.admission.identity);
    }
    const pending = (
      entry.store
        ? entry.store.close()
        : entry.opening.then(
            (store) => store?.close(),
            () =>
              entry.cleanup
                ? entry.cleanup.close()
                : entry.context.maintenanceScope
                  ? undefined
                  : closeUnclaimedSharedStateSqliteWorkers(entry.context.admission.databasePath),
          )
    ).catch(async (error: unknown) => {
      if (!attempt.actorSettlement) {
        throw error;
      }
      // Adoption transfers cleanup settlement, not the operation's original failure.
      await attempt.actorSettlement;
    });
    attempt.pending = pending;
    const settled = () => {
      attempt.pending = undefined;
      if (!hasPendingCleanup(entry)) {
        retiring.delete(entry);
      }
      refreshPressureSubscription();
    };
    void pending.then(settled, settled);
    return pending;
  };
  const scheduleIdleRetirement = (entry: Entry) => {
    if (
      entry.activeOperations !== 0 ||
      entry.idleTimer ||
      entry.context.maintenanceScope ||
      !entry.store ||
      !stores.has(entry)
    ) {
      return;
    }
    const store = entry.store;
    const deadline = performance.now() + SQLITE_IDLE_HANDLE_TTL_MS;
    const arm = (delay: number, inspect: boolean) => {
      const isCurrentIdle = () =>
        entry.idleTimer === timer && entry.activeOperations === 0 && stores.has(entry);
      const settle = async () => {
        if (!isCurrentIdle()) {
          return;
        }
        let healthy = false;
        if (inspect) {
          try {
            // This idle generation owns retirement while foreground callbacks may remain active.
            healthy =
              (await runWithCapturedWorkerContext(entry.context, () =>
                runSqliteWorkerStoreOperation(
                  store,
                  (scope) => scope.execute({ type: "database.inspectIdle", input: undefined }),
                  entry.context,
                  () => {
                    entry.context.admission.assertCurrent();
                    if (!isCurrentIdle()) {
                      throw new Error("Shared-state worker resumed before idle inspection");
                    }
                  },
                ),
              )) === "healthy" && isSqliteWorkerStoreAvailable(store);
            entry.context.admission.assertCurrent();
          } catch {
            // Unavailable inspection cannot justify retaining a potentially pinned native reader.
            healthy = false;
          }
        }
        if (!isCurrentIdle()) {
          return;
        }
        entry.idleTimer = undefined;
        const remaining = deadline - performance.now();
        if (healthy && remaining > 0) {
          // Inspection is maintenance, not activity: retain the original real-operation deadline.
          arm(remaining, false);
        } else {
          await retire(entry);
        }
      };
      const timer: IdleTimer = runInDetachedAsyncContext(() =>
        setTimeout(() => {
          void settle().catch((error: unknown) => {
            log.warn("Idle shared-state worker retirement failed", {
              path: entry.context.admission.databasePath,
              error,
            });
          });
        }, delay),
      );
      entry.idleTimer = timer;
      timer.unref?.();
    };
    arm(SHARED_STATE_WORKER_IDLE_INSPECT_MS, true);
  };
  const retireAfterFailure = async (
    entry: Entry,
    error: unknown,
    stage: "admission" | "binding",
  ): Promise<never> => {
    if (stores.has(entry) && entry.activeOperations !== 0) {
      // Losing one caller’s admission must not close a client retained by its peers.
      retireWhenReleased.add(entry);
      throw error;
    }
    try {
      await retire(entry);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Shared-state worker ${stage} and cleanup failed`,
        { cause: cleanupError },
      );
    }
    throw error;
  };
  const retainOperation = (store: Store, onNativeLost?: () => void) => {
    const entry = [...stores].find((candidate) => candidate.store === store);
    if (!entry) {
      throw new Error("Shared-state worker operation lost its actor owner");
    }
    clearIdleRetirement(entry);
    entry.activeOperations += 1;
    activeEntries.add(entry);
    const releaseNativeLost = nativeLoss.retainListener(entry, onNativeLost);
    let released = false;
    return () => {
      if (released) {
        return undefined;
      }
      released = true;
      releaseNativeLost?.();
      entry.activeOperations -= 1;
      if (entry.activeOperations === 0) {
        activeEntries.delete(entry);
      }
      refreshPressureSubscription();
      if (!stores.has(entry)) {
        return undefined;
      }
      const unavailable = !isSqliteWorkerStoreAvailable(store);
      if (
        unavailable
          ? !hasActiveActorOperations(entry)
          : entry.activeOperations === 0 && retireWhenReleased.has(entry)
      ) {
        // Cross-scope co-users may await callbacks; only final release joins actor closure.
        const pending =
          unavailable && entry.actor
            ? retireActor(entry.actor, entry.context.admission.identity)
            : retire(entry);
        void pending.catch((error: unknown) => {
          log.warn("Shared-state worker retirement failed", {
            path: entry.context.admission.databasePath,
            error,
          });
        });
        return pending;
      }
      scheduleIdleRetirement(entry);
      return undefined;
    };
  };
  const retainActorSettlement = (attempt: ActorRetirement, pending: Promise<void>) => {
    for (const entry of attempt.entries) {
      const closing = retiring.get(entry);
      if (closing) {
        // Keep this join after the completed actor leaves the registry.
        closing.actorSettlement = pending;
      }
    }
    return pending;
  };
  const retireActor = (actor: object, identity: DatabasePathIdentity): Promise<void> => {
    let attempt = retiringActors.get(actor);
    if (!attempt) {
      attempt = { identity, entries: new Set() };
      retiringActors.set(actor, attempt);
    }
    for (const entry of [...stores, ...retiring.keys()]) {
      if (entry.actor === actor) {
        attempt.entries.add(entry);
        clearIdleRetirement(entry);
        stores.delete(entry);
      }
    }
    refreshPressureSubscription();
    if (attempt.pending) {
      return retainActorSettlement(attempt, attempt.pending);
    }
    const current = attempt;
    const complete = () => {
      for (const entry of current.entries) {
        clearIdleRetirement(entry);
        stores.delete(entry);
        retiring.delete(entry);
      }
      retiringActors.delete(actor);
      refreshPressureSubscription();
    };
    const pending = retireSqliteWorkerActor(actor).then(complete, (error: unknown) => {
      current.pending = undefined;
      // Completed broker custody includes cleanup, even if its old operation failed.
      if (
        current.entries.size > 0 &&
        [...current.entries].every((entry) => entry.cleanup?.pending === false)
      ) {
        complete();
        return;
      }
      throw error;
    });
    current.pending = pending;
    return retainActorSettlement(current, pending);
  };
  const joinActorRetirement = async (attempt: ActorRetirement): Promise<void> => {
    if (!attempt.pending) {
      throw new Error("Shared-state actor cleanup is pending; close the database before reopening");
    }
    await attempt.pending;
  };
  const inspectInvalidEntry = (entry: Entry) => {
    const actor = entry.actor;
    let kind: "actor" | "client" = "actor";
    try {
      if (entry.bound && actor) {
        assertOpenClawStateWorkerActorPath(actor);
        if (entry.store && isSqliteWorkerStoreAvailable(entry.store)) {
          kind = "client";
        }
      }
      entry.databaseAdmission.assertCurrent();
    } catch (error) {
      if (!isStateDatabaseReadAdmissionInvalidatedError(error)) {
        throw error;
      }
      // An intact path's invalidation affects the actor's whole physical generation.
      if (
        kind === "client" &&
        openClawStateDatabaseCache.getKnownOpenClawStateDatabaseIdentity(
          entry.context.admission.databasePath,
        )?.key === actor?.key
      ) {
        kind = "actor";
      }
      return { kind, error };
    }
    return undefined;
  };
  const retireInvalidEntry = (entry: Entry): { pending: Promise<void> | undefined } | undefined => {
    const invalid = inspectInvalidEntry(entry);
    if (!invalid) {
      return undefined;
    }
    if (invalid.kind === "actor") {
      if (hasActiveActorOperations(entry)) {
        throw invalid.error;
      }
      return {
        pending: entry.opening.then(
          () => {
            if (hasActiveActorOperations(entry)) {
              throw invalid.error;
            }
            return entry.actor
              ? retireActor(entry.actor, entry.context.admission.identity)
              : retire(entry);
          },
          () => retire(entry),
        ),
      };
    }
    if (!stores.has(entry)) {
      return undefined;
    }
    const closing = retire(entry);
    // The retirement owner joins this client after its callback can finish using healthy peers.
    return { pending: entry.activeOperations === 0 ? closing : undefined };
  };
  async function close(identity?: DatabasePathIdentity): Promise<void> {
    for (const entry of stores.values()) {
      if (matches(entry, identity)) {
        nativeLoss.createNotifier(entry.nativeLostListeners)();
        void retire(entry);
      }
    }
    const settled = await Promise.allSettled([
      ...[...retiring.keys()].filter((entry) => matches(entry, identity)).map(retire),
      ...[...retiringActors]
        .filter(([, attempt]) => !identity || attempt.identity.key === identity.key)
        .map(([actor, attempt]) => retireActor(actor, attempt.identity)),
    ]);
    const errors = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    refreshPressureSubscription();
    if (errors.length) {
      throw new AggregateError(errors, "Failed to close shared-state SQLite workers");
    }
  }
  registerOpenClawStateDatabaseAsyncResource({ phase: "after-resources", close });
  registerOpenClawStateDatabaseLifecycleListener((event) => {
    if (event.kind !== "opened") {
      // Synchronous eviction cannot await; later opens and canonical drains join retirement.
      if (!event.identity) {
        return;
      }
      void close(event.identity).catch((error: unknown) => {
        log.warn("Shared-state worker retirement failed", { path: event.path, error });
      });
    }
  });
  function retireIdleWorkers() {
    for (const entry of stores) {
      if (
        entry.idleTimer &&
        entry.store &&
        !entry.context.maintenanceScope &&
        !hasActiveActorOperations(entry)
      ) {
        void runInDetachedAsyncContext(() => retire(entry)).catch((error: unknown) => {
          log.warn("Idle shared-state worker retirement failed", {
            path: entry.context.admission.databasePath,
            error,
          });
        });
      }
    }
  }
  return {
    close,
    retainOperation,
    // Source and bundled callers must share the owner's backend URL.
    async openCleanup(
      databasePath: string,
      context: SqliteWorkerStateContext,
      assertOwned: () => void,
      identity: DatabasePathIdentity,
      maintenanceScope?: OpenClawDatabaseMaintenanceScope,
    ) {
      const expectedIdentity = { ...identity };
      assertOwned();
      if (!expectedIdentity.key.startsWith("file:")) {
        return undefined;
      }
      const assertCurrent = () => {
        assertOwned();
        assertExistingDatabaseIdentity(
          databasePath,
          expectedIdentity.key,
          expectedIdentity.birthtime,
        );
        for (const entry of activeEntries) {
          if (
            matches(entry, expectedIdentity) &&
            entry.store &&
            !isSqliteWorkerStoreAvailable(entry.store)
          ) {
            // A retained callback may itself need cleanup before it can settle.
            throw new SqliteWorkerError(
              "Shared-state cleanup is waiting for accepted operations to settle",
              "unavailable",
            );
          }
        }
      };
      assertCurrent();
      for (const attempt of retiringActors.values()) {
        if (attempt.identity.key === expectedIdentity.key) {
          assertCurrent();
          await joinActorRetirement(attempt);
          assertCurrent();
        }
      }
      for (const entry of new Set([...stores, ...retiring.keys()])) {
        if (
          (stores.has(entry) || retiring.has(entry)) &&
          matches(entry, expectedIdentity) &&
          entry.store &&
          !isSqliteWorkerStoreAvailable(entry.store)
        ) {
          assertCurrent();
          await (entry.actor ? retireActor(entry.actor, expectedIdentity) : retire(entry));
          assertCurrent();
        }
      }
      return openSharedStateSqliteWorkerStore<OpenClawStateWorkerCleanupOperations>(
        { ...captureRuntimeWorkerSource(moduleUrl), databasePath, existingOnly: true },
        context,
        assertCurrent,
        {
          cleanupAccess: maintenanceScope && {
            assertDatabaseAccess: maintenanceScope.assertCleanupDatabaseAccess,
          },
        },
      );
    },
    async open(
      context: OpenClawStateWorkerContext,
      options: Omit<OperationOptions, "createAdmission"> = {},
    ): Promise<Store | undefined> {
      const { existingOnly = false, assertCurrent, preparation, signal } = options;
      const { admission, gatewayServiceInstallation: installation } = context;
      const wait = <T>(pending: Promise<T>) => racePromiseWithAbortSignal(pending, signal);
      const source = captureRuntimeWorkerSource(moduleUrl);
      const assertAdmission = () => {
        signal?.throwIfAborted();
        admission.assertCurrent();
        assertCurrent?.();
      };
      assertAdmission();
      assertOpenClawStateWorkerSchemaContext(context);
      let entry: Entry | undefined;
      let ownsOpening = false;
      for (;;) {
        for (const prior of new Set([...stores, ...retiring.keys()])) {
          if (!matches(prior, admission.identity)) {
            continue;
          }
          const retirement = retireInvalidEntry(prior);
          if (retirement) {
            if (retirement.pending) {
              await wait(retirement.pending);
            }
            return this.open(context, options);
          }
          if (
            stores.has(prior) &&
            (prior.context.existingSchemaPath !== context.existingSchemaPath ||
              !isDeepStrictEqual(prior.context.gatewayServiceInstallation, installation) ||
              prior.source.moduleUrl.href !== source.moduleUrl.href)
          ) {
            // A nested caller must not join closure of the actor retaining its outer operation.
            if (hasActiveActorOperations(prior)) {
              throw new Error("Worker policy changed during active use; close its leases first");
            }
            // Cleanup clients can retain this actor after its regular client closes.
            await wait(prior.actor ? retireActor(prior.actor, admission.identity) : retire(prior));
            assertAdmission();
          }
        }
        for (const attempt of retiringActors.values()) {
          if (attempt.identity.key === admission.identity.key) {
            await wait(joinActorRetirement(attempt));
            assertAdmission();
          }
        }
        for (const [retiringEntry, attempt] of retiring) {
          if (
            matches(retiringEntry, admission.identity) &&
            retiringEntry.context.maintenanceScope === context.maintenanceScope
          ) {
            if (inspectInvalidEntry(retiringEntry)?.kind === "client") {
              continue;
            }
            if (!attempt.pending) {
              // Another retained owner may have completed the failed admission's cleanup.
              if (!hasPendingCleanup(retiringEntry)) {
                retiring.delete(retiringEntry);
                refreshPressureSubscription();
                continue;
              }
              throw new Error(
                "Shared-state SQLite cleanup is pending; close the database before reopening",
              );
            }
            try {
              await wait(attempt.pending);
            } catch (error) {
              if (retiring.get(retiringEntry) === attempt) {
                throw error;
              }
            }
            assertAdmission();
          }
        }
        assertAdmission();
        entry = [...stores].find(
          (candidate) =>
            matches(candidate, admission.identity) &&
            candidate.context.maintenanceScope === context.maintenanceScope &&
            candidate.context.existingSchemaPath === context.existingSchemaPath &&
            isDeepStrictEqual(candidate.context.gatewayServiceInstallation, installation),
        );
        if (
          !entry ||
          entry.store ||
          (entry.openingAdmission.assertCurrent === assertCurrent &&
            entry.openingAdmission.signal === signal)
        ) {
          break;
        }
        let rejected: { error: unknown } | undefined;
        try {
          await wait(entry.opening);
        } catch (error) {
          rejected = { error };
        }
        assertAdmission();
        if (
          rejected &&
          (!entry.openingAdmission.refusal ||
            !Object.is(rejected.error, entry.openingAdmission.refusal.error))
        ) {
          throw rejected.error;
        }
      }
      if (!entry) {
        ownsOpening = true;
        assertAdmission();
        // The reusable generation outlives the caller's lexical schema scope.
        const databaseAdmission = captureOpenClawStateDatabaseReadAdmission(admission.databasePath);
        assertAdmission();
        const openingGuard = captureOpenClawStateWorkerOpeningGuard(context, assertCurrent, signal);
        const nativeLostListeners = new Set<() => void>();
        const open = () =>
          openingGuard.run(() =>
            openSharedStateSqliteWorkerStore<StoreOperations>(
              {
                ...source,
                databasePath: admission.databasePath,
                existingOnly,
              },
              context,
              openingGuard.assertCurrent,
              {
                maintenanceScope: context.maintenanceScope,
                preparation,
                signal,
                retainCleanup: (cleanup) => {
                  admitted.cleanup = cleanup;
                },
                // Bind only the listener set so the broker does not retain the opening caller.
                onNativeLost: nativeLoss.createNotifier(nativeLostListeners),
              },
            ),
          );
        const admitted: Entry = {
          source,
          context,
          databaseAdmission,
          openingAdmission: openingGuard.admission,
          existingOnly,
          nativeLostListeners,
          activeOperations: 0,
          // Draining maintenance callbacks retain live admission through native open settlement.
          opening: context.maintenanceScope ? open() : runInDetachedAsyncContext(open),
        };
        entry = admitted;
        admitted.opening = admitted.opening.then((store) => {
          if (store) {
            admitted.store = store;
            admitted.actor = getSqliteWorkerActorIdentity(store);
          } else {
            stores.delete(admitted);
            refreshPressureSubscription();
          }
          admitted.openingAdmission.assertCurrent = undefined;
          return store;
        });
        stores.add(entry);
        refreshPressureSubscription();
        context.maintenanceScope?.own(entry, "shared-resources", () => retire(admitted));
        void entry.opening.catch(() => {
          stores.delete(admitted);
          admitted.openingAdmission.assertCurrent = undefined;
          if (hasPendingCleanup(admitted) && !retiring.has(admitted)) {
            retiring.set(admitted, {});
          }
          refreshPressureSubscription();
        });
      }
      // Other callers may leave this wait; the opening owner still joins its native settlement.
      const store = await (ownsOpening ? entry.opening : wait(entry.opening));
      try {
        admission.assertCurrent();
      } catch (error) {
        return retireAfterFailure(entry, error, "admission");
      }
      assertCurrent?.();
      if (!store) {
        return !existingOnly && entry.existingOnly
          ? this.open(context, { ...options, existingOnly: false })
          : undefined;
      }
      if (!stores.has(entry)) {
        return this.open(context, options);
      }
      clearIdleRetirement(entry);
      const actorRetirement = entry.actor ? retiringActors.get(entry.actor) : undefined;
      if (entry.actor && actorRetirement) {
        actorRetirement.entries.add(entry);
        stores.delete(entry);
        refreshPressureSubscription();
        await wait(joinActorRetirement(actorRetirement));
        return this.open(context, options);
      }
      if (!isSqliteWorkerStoreAvailable(store) && !hasActiveActorOperations(entry)) {
        await wait(entry.actor ? retireActor(entry.actor, admission.identity) : retire(entry));
        return this.open(context, options);
      }
      try {
        if (!entry.bound) {
          publishOpenClawStateDatabaseWorkerAdmission(entry.context.admission);
          entry.bound = true;
        }
      } catch (error) {
        return retireAfterFailure(entry, error, "binding");
      }
      const retirement = retireInvalidEntry(entry);
      if (retirement) {
        if (retirement.pending) {
          await wait(retirement.pending);
        }
        return this.open(context, options);
      }
      stores.delete(entry);
      stores.add(entry);
      return store;
    },
  };
}

export function getOpenClawStateWorkerOwner() {
  // Only the creating cache generation may register this owner or drive its publications.
  assertPublishedOpenClawStateDatabaseLifecycle();
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sharedStateWorkerOwner"),
    createSharedStateWorkerOwner,
  );
}
