import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { createDeferredCore } from "../shared/deferred.js";
import { captureSqliteWorkerClosePolicy } from "./bun-sqlite-library.js";
import { captureStateDatabaseAccess } from "./gateway-state-owner.js";
import { runtimeNeedsTypeScriptLoader } from "./runtime-worker-url.js";
import {
  SQLITE_WORKER_ADMISSION_TIMEOUT_MS as ADMISSION_TIMEOUT_MS,
  assertSqliteWorkerActorReusable,
  createSqliteWorkerAdmissionWarning,
  captureSqliteWorkerOpen,
  captureSqliteWorkerAdmissionPaths,
  findUnclaimedSharedStateActors,
  findReusableSqliteWorkerClient,
  closeUnclaimedSharedStateActors,
  prepareSqliteWorkerDatabaseAdmission,
  reclaimSqliteWorkerClient,
  reserveSqliteWorkerClient,
  resolveOpenedSqliteWorkerIdentity,
  resolveSqliteWorkerModuleUrl,
  retainSqliteWorkerAdmissionCleanup,
  retainSqliteWorkerAdmissionPathReferences,
  suspendSqliteWorkerScheduledMaintenance,
  validateSqliteWorkerDatabaseLocator,
  waitForSqliteOpen,
} from "./sqlite-worker-broker-admission.js";
import { createSqliteWorkerLifecycle } from "./sqlite-worker-broker-lifecycle.js";
import {
  settleSqliteWorkerJob,
  dispatchSqliteWorkerJob,
  failSqliteWorkerSlot,
} from "./sqlite-worker-broker-reply.js";
import type {
  Actor,
  CompletedSqliteWorkerOutcome,
  EnqueueOptions,
  Job,
  PreparedSqliteWorkerOpen,
  RequestBody,
  Slot,
  SqliteWorkerReplyOwner,
  SqliteWorkerStoreOptions,
  StoreClient,
  SqliteWorkerClientBinding,
  SqliteWorkerOpenCustody,
  SqliteWorkerInputPreparation,
  SqliteWorkerInputRetention,
} from "./sqlite-worker-broker.types.js";
import {
  createSqliteWorkerClient,
  runSqliteWorkerClientOperation,
} from "./sqlite-worker-client.js";
import {
  SQLITE_WORKER_MAX_MESSAGE_BYTES,
  SqliteWorkerError,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "./sqlite-worker-contract.js";
import { readSqliteDatabaseAdmissionDeadline } from "./sqlite-worker-database-admission-relay.js";
import { isSqliteWorkerError, OptionalSessionPeerCapacityError } from "./sqlite-worker-error.js";
import { SqliteWorkerInputAdmission } from "./sqlite-worker-input-admission.js";
import type { SqliteWorkerAdmissionFactory } from "./sqlite-worker-operation-admission.js";
import type { SqliteWorkerOperationSettlement } from "./sqlite-worker-operation-settlement.js";
import {
  sqliteWorkerRequestBytes,
  type SqliteWorkerStateContext,
} from "./sqlite-worker-state-context.js";
import { resolveSqliteBrokerWorkerCount } from "./worker-pool-sizing.js";
import { trackWorkerRequest, type WorkerRequestObservation } from "./worker-request-diagnostics.js";

const MAX_STORES = 64;
const MAX_QUEUED_COMMAND_BYTES = 64 * 1024 * 1024;
export const SQLITE_WORKER_MAX_REQUESTS_PER_WORKER = 128;
const SQLITE_WORKER_MAX_QUEUED_BYTES = 256 * 1024 * 1024;

function captureSqliteWorkerRetirementReaders(
  actor: Actor,
): [() => Actor["closeReceipt"], () => boolean] {
  return [() => actor.closeReceipt, () => actor.openDispatch.openRefused === true];
}

export class SqliteWorkerBroker {
  private readonly explicitSqliteCloseReleasesNativeResources = captureSqliteWorkerClosePolicy();
  private readonly maxWorkers = resolveSqliteBrokerWorkerCount();
  private readonly waiters = new Map<Slot, Set<(error?: unknown) => void>>();
  private readonly resuming = new Set<Slot>();
  private readonly warnAdmission = createSqliteWorkerAdmissionWarning();
  private readonly actors = new Map<string, Actor>();
  private readonly slots = new Set<Slot>();
  private readonly clients = new Set<object>();
  private readonly stores = new Map<object, StoreClient>();
  private readonly operations = new Set<Promise<void>>();
  private readonly lifecycle = createSqliteWorkerLifecycle({
    explicitSqliteCloseReleasesNativeResources: this.explicitSqliteCloseReleasesNativeResources,
    actors: this.actors,
    slots: this.slots,
    stores: this.stores,
    enqueueClose: (actor, maintenanceScope) =>
      this.enqueue(actor.slot, { type: "close", actor: actor.id }, 0, { maintenanceScope }),
    fail: (slot, error) => this.fail(slot, error),
  });
  private nextActor = 0;
  private nextRequest = 0;
  private readonly requests = new WeakMap<Slot, number>();
  private bytes = 0;
  private readonly inputAdmission = new SqliteWorkerInputAdmission({
    queuedBytes: () => this.bytes,
    isClosing: () => this.draining !== undefined,
    maxQueuedBytes: SQLITE_WORKER_MAX_QUEUED_BYTES,
    maxQueuedInputBytes: MAX_QUEUED_COMMAND_BYTES,
    maxMessageBytes: SQLITE_WORKER_MAX_MESSAGE_BYTES,
    maxPendingOpens: MAX_STORES,
  });
  private draining?: Promise<void>;

  reserveInputPreparation(
    inputBytes: number,
    retention: SqliteWorkerInputRetention = "stream",
  ): SqliteWorkerInputPreparation {
    return this.inputAdmission.reserveInputPreparation(inputBytes, retention);
  }

  open<Operations extends SqliteWorkerOperations>(
    options: SqliteWorkerStoreOptions,
    stateContext?: SqliteWorkerStateContext,
    assertCurrent?: () => void,
    custody: SqliteWorkerOpenCustody = {},
  ): Promise<SqliteWorkerStore<Operations> | undefined> {
    try {
      validateSqliteWorkerDatabaseLocator(options.databasePath);
    } catch (error) {
      return Promise.reject(toErrorObject(error, "SQLite worker database locator is invalid"));
    }
    if (this.draining) {
      return Promise.reject(new SqliteWorkerError("SQLite worker host is closing", "closed"));
    }
    if (custody.sessionPeerOf && this.clients.size >= MAX_STORES) {
      return Promise.reject(
        OptionalSessionPeerCapacityError.beforeOpenDispatch(
          "Optional writer has no free store client before open dispatch",
        ),
      );
    }
    const client = {};
    let reserved: boolean;
    let snapshot: PreparedSqliteWorkerOpen;
    try {
      reserved = reserveSqliteWorkerClient(this.clients, this.stores.values(), MAX_STORES, client);
      snapshot = captureSqliteWorkerOpen(options, stateContext, assertCurrent, custody);
      const generation = options.runtimeGeneration;
      generation?.retain(this, async () => {
        await this.inputAdmission.joinOpens();
        return await this.lifecycle.settleGeneration(generation);
      });
    } catch (error) {
      this.clients.delete(client);
      return Promise.reject(toErrorObject(error, "SQLite worker input could not be serialized"));
    }
    const reusable =
      reserved && !custody.sessionPeerOf
        ? findReusableSqliteWorkerClient(this.stores.values(), snapshot.databasePath)
        : undefined;
    let preparation: Awaited<ReturnType<typeof prepareSqliteWorkerDatabaseAdmission>> | undefined;
    return this.inputAdmission
      .open(
        sqliteWorkerRequestBytes(snapshot.input, snapshot.stateContext, snapshot.preparation),
        snapshot.databasePath,
        async () => {
          if (!reserved) {
            await reclaimSqliteWorkerClient(
              snapshot,
              this.stores.values(),
              () =>
                reserveSqliteWorkerClient(this.clients, this.stores.values(), MAX_STORES, client),
              () => this.draining !== undefined,
            );
          }
          return this.openAdmitted<Operations>(snapshot, client, undefined, preparation);
        },
        snapshot.signal,
        reusable ? () => this.openAdmitted<Operations>(snapshot, client, reusable) : undefined,
        snapshot.carrierClass,
        async () => {
          preparation = await prepareSqliteWorkerDatabaseAdmission(snapshot);
          return { readIdentities: new Map([[snapshot.databasePath, preparation.identity]]) };
        },
        custody.sessionPeerOf
          ? () =>
              OptionalSessionPeerCapacityError.beforeOpenDispatch(
                "Optional writer has no open input capacity before dispatch",
              )
          : undefined,
      )
      .catch((error: unknown) => {
        this.clients.delete(client);
        throw error;
      });
  }

  private async openAdmitted<Operations extends SqliteWorkerOperations>(
    options: PreparedSqliteWorkerOpen,
    client: object,
    reusable?: StoreClient,
    preparation?: Awaited<ReturnType<typeof prepareSqliteWorkerDatabaseAdmission>>,
  ): Promise<SqliteWorkerStore<Operations> | undefined> {
    const { maintenanceScope, cleanupAccess } = options;
    const databaseIdentity = options.expectedIdentity
      ? {
          databasePath: options.databasePath,
          key: options.expectedIdentity,
          birthtime: options.expectedBirthtime,
        }
      : undefined;
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    const { databasePath, inputHash, identity, key } = preparation?.identity.key.startsWith("file:")
      ? preparation
      : await prepareSqliteWorkerDatabaseAdmission(options);
    options.assertCurrent?.();
    const parent = options.sessionPeerOf && this.stores.get(options.sessionPeerOf);
    const assertParent = () => {
      if (
        options.sessionPeerOf &&
        (!parent ||
          parent.sealed ||
          !parent.isAvailable() ||
          !options.existingOnly ||
          parent.actor.sessionPeerKey ||
          this.actors.get(key) !== parent.actor ||
          parent.actor.identity.key !== identity.key ||
          parent.actor.identity.birthtime !== identity.birthtime ||
          !parent.actor.pathReferences.has(databasePath))
      ) {
        throw new SqliteWorkerError("Session writer peer lost its primary store", "closed");
      }
    };
    assertParent();
    const mapKey = parent ? `session-peer:${options.carrierClass}:${parent.actor.id}:${key}` : key;
    if (reusable && this.actors.get(key) !== reusable.actor) {
      return undefined;
    }
    const stateAccess = await captureStateDatabaseAccess(
      options.stateDatabasePath ?? identity.canonicalPath,
    );
    const assertStateAccess = await stateAccess.prepareAccess({
      maintenanceScope: options.maintenanceScope,
      schemaLease: options.cleanupAccess,
    });
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    assertStateAccess();
    const input = options.input;
    const admittedPaths = captureSqliteWorkerAdmissionPaths(
      databasePath,
      identity,
      this.actors.values(),
    );
    if (options.existingOnly && !key.startsWith("file:")) {
      this.clients.delete(client);
      return undefined;
    }
    const { modulePath, moduleUrl } = await resolveSqliteWorkerModuleUrl(options.moduleUrl);
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    let actor = this.actors.get(mapKey);
    if (reusable && (actor !== reusable.actor || reusable.sealed || !reusable.isAvailable())) {
      return undefined;
    }
    if (actor?.slot.failed) {
      await waitForSqliteOpen(this.lifecycle.retireActor(actor), options.signal);
      return this.openAdmitted(options, client);
    }
    let localByteRefusal: Error | undefined;
    let resumeScheduledMaintenance: (() => void) | undefined;
    if (actor?.retirementRequested || actor?.cleanupState === "pending") {
      const pending = actor.retirementRequested ? actor.retirement : actor.closing;
      if (pending) {
        await waitForSqliteOpen(pending, options.signal);
        return this.openAdmitted(options, client);
      }
      throw new SqliteWorkerError(
        actor.retirementRequested
          ? "SQLite actor retirement must finish before reopening"
          : "SQLite worker cleanup is pending; retry close before reopening",
        "closed",
      );
    }
    if (actor) {
      assertSqliteWorkerActorReusable(actor, moduleUrl, inputHash, options.stateContext);
      if (options.onNativeLost) {
        (actor.nativeLostObservers ??= new Set()).add(options.onNativeLost);
      }
      actor.references += 1;
      resumeScheduledMaintenance = suspendSqliteWorkerScheduledMaintenance(actor, maintenanceScope);
    } else {
      let slot: Slot;
      try {
        slot = await this.lifecycle.acquireSlot(
          options,
          { maxWorkers: this.maxWorkers, maxStores: MAX_STORES },
          (replySlot) => this.createReplyOwner(replySlot),
          parent?.actor.slot,
        );
      } catch (error) {
        if (!parent || !isSqliteWorkerError(error, "overloaded")) {
          throw error;
        }
        options.signal?.throwIfAborted();
        options.assertCurrent?.();
        assertStateAccess();
        assertParent();
        throw OptionalSessionPeerCapacityError.beforeOpenDispatch(
          "Optional writer has no capacity before open dispatch",
          { cause: error },
        );
      }
      try {
        options.assertCurrent?.();
        options.signal?.throwIfAborted();
        assertParent();
        if (this.actors.has(mapKey)) {
          throw new SqliteWorkerError(
            "SQLite database owner was admitted while acquiring a worker; retry open",
            "overloaded",
          );
        }
      } catch (error) {
        return this.lifecycle.rejectSlotAdmission(slot, error);
      }
      const nativeStopped = createDeferredCore();
      actor = {
        ...(options.onNativeLost ? { nativeLostObservers: new Set([options.onNativeLost]) } : {}),
        runtimeGeneration: options.runtimeGeneration,
        nativeStopped: nativeStopped.promise,
        markNativeStopped: nativeStopped.resolve,
        id: ++this.nextActor,
        sessionPeerKey: parent ? mapKey : undefined,
        key,
        identity,
        pathReferences: new Map([...admittedPaths].map((pathname) => [pathname, 1])),
        moduleUrl,
        inputHash,
        slot,
        references: 1,
        opened: Promise.resolve(),
        openDispatch: { custody: slot.custody.createRequest() },
        initialized: false,
        backendClosed: false,
        databasePath,
        stateAccess,
        stateContext: options.stateContext,
        stateDatabasePath: options.stateDatabasePath,
      };
      this.actors.set(mapKey, actor);
      resumeScheduledMaintenance = suspendSqliteWorkerScheduledMaintenance(actor, maintenanceScope);
      slot.actors.add(actor);
      slot.pendingOpens -= 1;
      const opening = actor;
      opening.opened = this.enqueue(
        slot,
        {
          type: "open",
          actor: actor.id,
          databaseIdentity,
          moduleUrl,
          databasePath,
          ...(options.createAdmission
            ? { openAdmission: "input" as const }
            : options.createOpenAdmission
              ? { openAdmission: "identity" as const }
              : {}),
          ...(options.existingOnly ? { existingIdentity: key } : {}),
          input,
          ...(options.preparation ? { preparation: options.preparation } : {}),
          ...(runtimeNeedsTypeScriptLoader(modulePath)
            ? { sourceLoaderUrl: import.meta.resolve("tsx/esm/api") }
            : {}),
        },
        sqliteWorkerRequestBytes(input, options.stateContext, options.preparation),
        {
          dispatchState: opening.openDispatch,
          onOpenByteRefusal: parent
            ? (reason) => {
                localByteRefusal = reason;
              }
            : undefined,
          signal: options.signal,
          assertCurrent: options.assertCurrent,
          maintenanceScope: options.maintenanceScope,
          cleanupAccess: options.cleanupAccess,
          createAdmission: options.createAdmission ?? options.createOpenAdmission,
        },
      ).then(async () => {
        opening.initialized = true;
        const physical = await resolveOpenedSqliteWorkerIdentity(
          databasePath,
          opening.createdIdentity ?? identity,
          (id) => {
            const existing = this.actors.get(id);
            return parent
              ? existing !== parent.actor || this.actors.get(mapKey) !== opening
              : existing !== undefined && existing !== opening;
          },
        );
        opening.identity = opening.createdIdentity ?? physical;
        assertParent();
        if (physical.key !== key) {
          this.actors.delete(key);
          opening.key = physical.key;
          this.actors.set(physical.key, opening);
        }
      });
    }
    const owned = actor;
    try {
      retainSqliteWorkerAdmissionCleanup(
        owned,
        options.retainCleanup,
        this.lifecycle.closeActor.bind(this.lifecycle, owned, maintenanceScope),
      );
      if (options.onNativeStopped) {
        const [readCloseReceipt, readOpenRefused] = captureSqliteWorkerRetirementReaders(owned);
        options.onNativeStopped(owned.nativeStopped, readCloseReceipt, readOpenRefused);
      }
      await actor.opened;
      options.assertCurrent?.();
      if (actor.retirementRequested) {
        throw new SqliteWorkerError("SQLite actor retired during client admission", "closed");
      }
      if (actor.slot.failed) {
        throw actor.slot.failed;
      }
    } catch (error) {
      resumeScheduledMaintenance?.();
      const rejection = this.lifecycle.rejectActorAdmission(actor, error, options.maintenanceScope);
      if (!parent || !localByteRefusal || error !== localByteRefusal) {
        return rejection;
      }
      try {
        return await rejection;
      } catch (settled) {
        if (
          settled !== localByteRefusal ||
          actor.openDispatch.custody.postAttempted ||
          actor.initialized ||
          !this.lifecycle.unpostedSlotSettled(actor.slot) ||
          actor.cleanupState !== "complete" ||
          !actor.backendClosed ||
          actor.references !== 0 ||
          actor.slot.actors.has(actor) ||
          this.actors.get(mapKey) === actor
        ) {
          throw settled;
        }
        await actor.nativeStopped;
        options.signal?.throwIfAborted();
        options.assertCurrent?.();
        assertStateAccess();
        assertParent();
        throw OptionalSessionPeerCapacityError.afterJoinedUnpostedOpen(
          localByteRefusal,
          actor.nativeStopped,
        );
      }
    }
    return this.bindClient<Operations>(owned, client, {
      releasePaths: retainSqliteWorkerAdmissionPathReferences(owned, admittedPaths),
      databaseIdentity,
      maintenanceScope,
      cleanupAccess,
      resumeScheduledMaintenance,
      retireIdle: options.retireIdle,
    });
  }

  private bindClient<Operations extends SqliteWorkerOperations>(
    owned: Actor,
    client: object,
    binding: SqliteWorkerClientBinding,
  ): SqliteWorkerStore<Operations> {
    const releaseClient = this.lifecycle.bindClientRelease({
      actor: owned,
      client,
      clientReservations: this.clients,
      releasePaths: binding.releasePaths,
      maintenanceScope: binding.maintenanceScope,
      resumeScheduledMaintenance: binding.resumeScheduledMaintenance,
      readDraining: () => this.draining,
    });
    const { store, client: storeClient } = createSqliteWorkerClient<Operations>({
      actor: owned,
      isDraining: () => this.draining !== undefined,
      isAvailable: () => !owned.slot.failed && !owned.cleanupState && !owned.retirementRequested,
      retireIdle: binding.retireIdle,
      databaseIdentity: binding.databaseIdentity,
      cleanupAccess: binding.cleanupAccess,
      dispatch: (request, bytes, options) => this.enqueue(owned.slot, request, bytes, options),
      release: (reclaiming): Promise<void> => releaseClient(store, reclaiming),
    });
    this.stores.set(store, storeClient);
    return store;
  }

  runOperation<Operations extends SqliteWorkerOperations, T>(
    store: SqliteWorkerStore<Operations>,
    operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => T | Promise<T>,
    stateContext?: SqliteWorkerStateContext,
    assertCurrent?: (commandType: PropertyKey) => void,
    createAdmission?: SqliteWorkerAdmissionFactory,
  ): Promise<T> {
    return runSqliteWorkerClientOperation(
      this.draining ? undefined : this.stores.get(store),
      operation,
      stateContext,
      (pending) => {
        this.operations.add(pending);
        return () => this.operations.delete(pending);
      },
      assertCurrent,
      createAdmission,
    );
  }

  canOpenSessionPeer(store: object, stop = false): boolean {
    const primary = this.stores.get(store);
    if (
      this.draining ||
      !primary?.isAvailable() ||
      primary.sealed ||
      this.clients.size >= MAX_STORES
    ) {
      return false;
    }
    if (!this.explicitSqliteCloseReleasesNativeResources) {
      return this.slots.size < MAX_STORES;
    }
    const pool = [...this.slots].filter(
      (slot) => slot.carrierClass === (stop ? "postgres-stop" : "postgres-session"),
    );
    return (
      pool.length === 0 ||
      pool.some(
        (slot) =>
          slot !== primary.actor.slot &&
          !slot.current &&
          !slot.pendingOpens &&
          !slot.custody.retired &&
          !slot.failed &&
          slot.runtimeGeneration === primary.actor.slot.runtimeGeneration,
      )
    );
  }

  isAvailable(store: object): boolean {
    return this.stores.get(store)?.isAvailable() ?? false;
  }

  retireActor(identity: object): Promise<void> {
    return this.lifecycle.retireActor(identity);
  }

  getActorIdentity(
    store: object,
  ): Readonly<Pick<Actor, "key" | "databasePath" | "identity" | "createdIdentity">> {
    const client = this.stores.get(store);
    if (!client || client.sealed || !client.actor.stateContext) {
      throw new SqliteWorkerError("SQLite shared actor binding is unavailable", "closed");
    }
    return client.actor;
  }

  hasUnclaimedSharedStateCleanup(databasePath: string): boolean {
    return findUnclaimedSharedStateActors(this.actors.values(), databasePath).length > 0;
  }

  async closeUnclaimedSharedState(databasePath: string): Promise<void> {
    await this.inputAdmission.joinOpens();
    await closeUnclaimedSharedStateActors(this.actors.values(), databasePath, (actor) =>
      this.lifecycle.closeActor(actor),
    );
  }

  private createReplyOwner(slot: Slot): SqliteWorkerReplyOwner {
    return {
      fail: (reason, currentError, openOutcome, completed) =>
        this.fail(slot, reason, currentError, openOutcome, completed),
      finish: (job, error, value, settlement) => this.finish(slot, job, error, value, settlement),
      dispatch: () => this.dispatch(slot),
    };
  }

  private enqueue(
    slot: Slot,
    body: RequestBody,
    bytes: number,
    options: EnqueueOptions,
    admitted = false,
    observation = trackWorkerRequest("sqlite_writer", options.requestClass ?? body.type),
  ): Promise<unknown> {
    const {
      signal,
      dispatchState,
      scope,
      assertCurrent,
      createAdmission,
      maintenanceScope,
      cleanupAccess,
    } = options;
    const reject = (error: Error) => {
      observation.completed();
      return Promise.reject(error);
    };
    if (this.draining && body.type !== "close" && !scope?.active) {
      return reject(new SqliteWorkerError("SQLite worker host is closing", "closed"));
    }
    if (slot.failed) {
      return reject(slot.failed);
    }
    const activeInput = body.type === "execute" && bytes > MAX_QUEUED_COMMAND_BYTES;
    const reservedBytes = activeInput ? SQLITE_WORKER_MAX_MESSAGE_BYTES : bytes;
    if (
      body.type !== "close" &&
      ((body.type !== "execute" && bytes > SQLITE_WORKER_MAX_MESSAGE_BYTES) ||
        (activeInput && (slot.current || slot.queue.length > 0 || slot.pendingOpens > 0)) ||
        this.bytes + this.inputAdmission.retainedBytes + reservedBytes >
          SQLITE_WORKER_MAX_QUEUED_BYTES)
    ) {
      const error = new SqliteWorkerError("SQLite worker queue capacity reached", "overloaded");
      if (body.type === "open") {
        options.onOpenByteRefusal?.(error);
      }
      return reject(error);
    }
    if (
      body.type !== "close" &&
      ((this.requests.get(slot) ?? 0) >= SQLITE_WORKER_MAX_REQUESTS_PER_WORKER ||
        (!admitted && this.waiters.has(slot)))
    ) {
      if (activeInput || this.draining) {
        return reject(new SqliteWorkerError("SQLite worker queue capacity reached", "overloaded"));
      }
      return this.waitForCapacity(slot, body, bytes, options, observation);
    }
    const result = createDeferredCore<unknown>();
    const job: Job = {
      custody: dispatchState?.custody ?? slot.custody.createRequest(),
      observation,
      signal,
      maintenanceScope,
      cleanupAccess,
      createAdmission,
      assertCurrent,
      dispatchState,
      request: {
        ...body,
        id: ++this.nextRequest,
        databaseAdmissionDeadlineAtMs: readSqliteDatabaseAdmissionDeadline(),
      },
      bytes: reservedBytes,
      result: result.promise,
      resolve: result.resolve,
      reject: result.reject,
      detach: () => signal?.removeEventListener("abort", abort),
    };
    const abort = () => {
      job.custody.cancel();
      const index = slot.queue.indexOf(job);
      if (index >= 0) {
        slot.queue.splice(index, 1);
        void this.finish(
          slot,
          job,
          signal?.reason ?? new Error("SQLite worker operation canceled"),
        );
      }
    };
    this.requests.set(slot, (this.requests.get(slot) ?? 0) + 1);
    this.bytes += reservedBytes;
    if (activeInput) {
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        void this.finish(slot, job, signal.reason ?? new Error("SQLite worker operation canceled"));
      } else {
        this.dispatchJob(slot, job);
      }
      return result.promise;
    }
    slot.queue.push(job);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
    this.dispatch(slot);
    return result.promise;
  }

  private waitForCapacity(
    slot: Slot,
    body: RequestBody,
    bytes: number,
    options: EnqueueOptions,
    observation: WorkerRequestObservation,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const signal = options.signal;
      const waiters = this.waiters.get(slot) ?? new Set<(error?: unknown) => void>();
      const resume = (error?: unknown) => {
        if (!waiters.delete(resume)) {
          return;
        }
        if (!waiters.size) {
          this.waiters.delete(slot);
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        releaseInput();
        let failure = error;
        if (failure === undefined && Date.now() - started >= ADMISSION_TIMEOUT_MS) {
          this.warnAdmission(this.waiters.get(slot)?.size ?? 0, Date.now() - started);
          failure = new SqliteWorkerError("SQLite worker queue capacity reached", "overloaded");
        }
        if (failure !== undefined) {
          observation.completed();
          reject(toErrorObject(failure, "SQLite worker admission failed"));
        } else {
          resolve(this.enqueue(slot, body, bytes, options, true, observation));
        }
      };
      const abort = () => resume(signal?.reason ?? new Error("SQLite worker operation canceled"));
      const timer = setTimeout(() => {
        this.warnAdmission(this.waiters.get(slot)?.size ?? 0, Date.now() - started);
        resume(new SqliteWorkerError("SQLite worker queue capacity reached", "overloaded"));
      }, ADMISSION_TIMEOUT_MS);
      const releaseInput = this.inputAdmission.retain(bytes);
      waiters.add(resume);
      this.waiters.set(slot, waiters);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
      } else if (waiters.size >= SQLITE_WORKER_MAX_REQUESTS_PER_WORKER) {
        this.warnAdmission(waiters.size, 0);
      }
    });
  }

  private dispatch(slot: Slot): void {
    if (slot.current || slot.failed) {
      return;
    }
    const job = slot.queue.shift();
    if (!job) {
      slot.worker.unref();
      return;
    }
    this.dispatchJob(slot, job);
  }

  private dispatchJob(slot: Slot, job: Job): void {
    job.custody.activate();
    slot.current = job;
    slot.worker.ref();
    job.observation.started(slot.worker.threadId, slot.worker.performance);
    void dispatchSqliteWorkerJob(slot, job, (error, retire) => {
      if (slot.current !== job) {
        return;
      }
      if (retire) {
        this.fail(slot, error, toErrorObject(error, "SQLite worker transfer failed"));
      } else {
        const pending = this.finish(slot, job, error);
        const release = () => {
          if (slot.current === job) {
            slot.current = undefined;
          }
          this.dispatch(slot);
        };
        if (pending) {
          void pending.then(release, (failure: unknown) => this.fail(slot, failure));
        } else {
          release();
        }
      }
    });
  }

  private finish(
    slot: Slot,
    job: Job,
    error?: unknown,
    value?: unknown,
    settlement?: SqliteWorkerOperationSettlement,
  ): void | Promise<void> {
    if (job.finishing) {
      const settled = () => {};
      return job.result.then(settled, settled);
    }
    job.finishing = true;
    return settleSqliteWorkerJob(job, error, value, settlement, () => {
      job.observation.completed();
      this.requests.set(slot, (this.requests.get(slot) ?? 0) - 1);
      this.bytes -= job.bytes;
      if (!this.resuming.has(slot)) {
        this.resuming.add(slot);
        while ((this.requests.get(slot) ?? 0) < SQLITE_WORKER_MAX_REQUESTS_PER_WORKER) {
          const resume = this.waiters.get(slot)?.values().next().value;
          if (!resume) {
            break;
          }
          resume();
        }
        this.resuming.delete(slot);
      }
    });
  }

  private fail(
    slot: Slot,
    reason: unknown,
    currentError?: Error,
    openOutcome?: "refused-before-agent-open",
    completed?: CompletedSqliteWorkerOutcome,
  ): void {
    failSqliteWorkerSlot(slot, reason, {
      currentError,
      openOutcome,
      completed,
      waiters: this.waiters.get(slot),
      retire: () => this.lifecycle.retireFailedSlot(slot),
      finish: (job, failure, value, settlement) =>
        this.finish(slot, job, failure, value, settlement),
    });
  }

  close(beforeSharedStateClose?: () => Promise<void>): Promise<void> {
    if (beforeSharedStateClose) {
      this.lifecycle.sealClients(this.waiters.values(), true);
      return beforeSharedStateClose().then(() => this.close());
    }
    this.draining ??= this.lifecycle
      .closeHost({
        inputAdmission: this.inputAdmission,
        operations: this.operations,
        waiters: this.waiters.values(),
      })
      .then(() => this.clients.clear())
      .finally(() => {
        this.draining = undefined;
      });
    return this.draining;
  }
}
