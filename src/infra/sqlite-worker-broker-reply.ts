import { deserialize, serialize } from "node:v8";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { sleepWithAbort } from "@openclaw/retry";
import { createDeferredCore } from "../shared/deferred.js";
import { notifyListeners } from "../shared/listeners.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { resolveQuarantineStorePath } from "../state/openclaw-state-db.paths.js";
import {
  retainOpenClawStateWorkerErrorPayload,
  hydrateOpenClawStateWorkerError,
  type OpenClawStateWorkerErrorPayload,
} from "../state/openclaw-state-worker-error.js";
import { acquireWithWait } from "./acquire-with-wait.js";
import { StateDatabaseAdmissionPendingError } from "./gateway-state-owner-errors.js";
import {
  acquireStateDatabaseSchemaLease,
  type StateDatabaseSchemaLease,
} from "./gateway-state-owner.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import { installSqliteNativeRuntimeAdmission } from "./node-sqlite.js";
import { resolveIdentityPathViaExistingAncestor } from "./path-existence.js";
import { createPostgresPoolEndpoints, postgresPoolTransferList } from "./postgres-sync/pool.js";
import { readProcessTimeMs } from "./process-clock.js";
import {
  sr01Offer,
  srAnswerOffer,
  srAnswerNotEntered,
  srAnswerCheckTerminal,
  srAnswerSlotLost,
  srAnswerAfterStop,
  type SR01Answers,
} from "./sqlite-append-witness.js";
import {
  captureSqliteDatabaseAdmissions,
  createSqliteDatabaseAdmissionCursor,
  prepareSqliteDatabaseAdmissionAsync,
  retainPreparedSqliteDatabaseAdmissionLocation,
  resolveSqliteDatabaseFilePath,
} from "./sqlite-database-admission.js";
import { retainSqliteWriteAdmissionService } from "./sqlite-transaction.js";
import {
  prepareSqliteWorkerActorContext,
  captureSqliteWorkerCreationPaths,
  publishSqliteWorkerWalCheckpoint,
} from "./sqlite-worker-broker-admission.js";
import type {
  Actor,
  CompletedSqliteWorkerOutcome,
  Job,
  Slot,
  SqliteWorkerReplyOwner,
} from "./sqlite-worker-broker.types.js";
import {
  SQLITE_WORKER_MAX_MESSAGE_BYTES,
  retainSqliteWorkerErrorCode,
  SqliteWorkerAdmissionTimeoutError,
  SqliteWorkerError,
  type SqliteWorkerReply,
  type SqliteWorkerRequest,
} from "./sqlite-worker-contract.js";
import { bindSqliteWorkerDatabaseAdmissionCursor } from "./sqlite-worker-database-admission-relay.js";
import { prepareSqliteWorkerRequest } from "./sqlite-worker-input-admission.js";
import {
  createSqliteWorkerOperationAdmission,
  readSqliteWorkerExecutionAuthority,
  type SqliteWorkerAdmissionFactory,
} from "./sqlite-worker-operation-admission.js";
import type { SqliteWorkerOperationSettlement } from "./sqlite-worker-operation-settlement.js";
import { readSqliteWorkerRequestCustody } from "./sqlite-worker-request-custody.js";
import {
  createSqliteWorkerTransferReceiver,
  type SqliteWorkerTransferFrame,
  type SqliteWorkerTransferHandle,
} from "./sqlite-worker-transfer.js";
import { ownedWorkerBytes } from "./worker-transfer-bytes.js";

const healthyDispatch = new WeakMap<Job, SR01Answers>();

export async function dispatchSqliteWorkerJob(
  slot: Slot,
  job: Job,
  onRejected: (error: unknown, retire: boolean) => void,
): Promise<void> {
  const actor = [...slot.actors].find((candidate) => candidate.id === job.request.actor);
  const assertCurrentJob = () => {
    if (!readSqliteWorkerRequestCustody(job.custody.descriptor)) {
      throw (
        slot.failed ?? new SqliteWorkerError("SQLite worker job is no longer current", "closed")
      );
    }
  };
  const assertDispatchable = () => {
    if (!job.custody.dispatched) {
      job.signal?.throwIfAborted();
    }
    job.assertCurrent?.();
    assertCurrentJob();
  };
  try {
    job.signal?.throwIfAborted();
    assertCurrentJob();
    const deliveredStateContext = prepareSqliteWorkerActorContext(actor, job);
    const stateAccess = actor?.stateAccess;
    const databasePath = stateAccess?.canonicalPath;
    let assertStateAccess:
      | Awaited<ReturnType<NonNullable<typeof stateAccess>["prepareAccess"]>>
      | undefined;
    if (stateAccess && job.request.type !== "close") {
      const prepareAccess = async () => {
        job.signal?.throwIfAborted();
        assertCurrentJob();
        const assertAccess = await stateAccess.prepareAccess({
          maintenanceScope: job.maintenanceScope,
          schemaLease: job.cleanupAccess,
        });
        job.signal?.throwIfAborted();
        assertCurrentJob();
        assertAccess();
        return assertAccess;
      };
      const isPending = (error: unknown) =>
        error instanceof StateDatabaseAdmissionPendingError && error.databasePath === databasePath;
      try {
        assertStateAccess = await prepareAccess();
      } catch (error) {
        if (!isPending(error)) {
          throw error;
        }
        assertStateAccess = await acquireWithWait({
          acquire: prepareAccess,
          shouldRetry: isPending,
          deadlineMs: performance.now() + OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
          pollIntervalMs: 10,
          sleep: (ms) => sleepWithAbort(ms, job.signal),
        });
      }
    }
    if (job.createAdmission || databasePath) {
      const settlement = createDeferredCore<SqliteWorkerOperationSettlement>();
      job.settleNative = settlement.resolve;
      const retained: ReturnType<SqliteWorkerAdmissionFactory> = job.createAdmission
        ? job.createAdmission({
            settled: settlement.promise,
            nativeStopped: actor?.nativeStopped ?? slot.exit,
          })
        : {
            admission: createSqliteWorkerOperationAdmission(() => {
              throw new SqliteWorkerError(
                "SQLite domain operation requires its own admission",
                "closed",
              );
            }),
            nativeLocations: databasePath ? [databasePath] : [],
          };
      try {
        retained.admission.requestClass = job.observation.requestClass;
        if (retained.databaseIdentity) {
          const existing = job.request.databaseIdentity;
          if (
            existing &&
            (existing.databasePath !== retained.databaseIdentity.databasePath ||
              existing.key !== retained.databaseIdentity.key ||
              existing.birthtime !== retained.databaseIdentity.birthtime)
          ) {
            throw new SqliteWorkerError("SQLite request physical identities differ", "closed");
          }
          job.request.databaseIdentity = retained.databaseIdentity;
        }
        bindSqliteWorkerDatabaseAdmissionCursor(
          retained.admission,
          slot.databaseAdmissionCursor,
          () => (slot.databaseAdmissionCursor = createSqliteDatabaseAdmissionCursor()),
        );
        if (databasePath) {
          const creation = captureSqliteWorkerCreationPaths({
            ...(job.request.type === "open" && !job.request.existingIdentity
              ? { opening: [job.request.databasePath, databasePath] }
              : {}),
            ...(actor?.stateContext
              ? {
                  companions: {
                    primary: actor.databasePath,
                    paths: [
                      ...(actor.stateDatabasePath ? [actor.stateDatabasePath] : []),
                      resolveQuarantineStorePath(actor.stateContext.environment),
                    ],
                  },
                }
              : {}),
          });
          let schemaLease: StateDatabaseSchemaLease | undefined;
          const assertAccess = () => {
            assertCurrentJob();
            job.maintenanceScope?.assertAdmission();
            const captured = {
              maintenanceScope: job.maintenanceScope,
              schemaLease: schemaLease ?? job.cleanupAccess,
            };
            if (assertStateAccess) {
              assertStateAccess(captured);
            } else {
              actor?.stateAccess.assertReadAllowed(captured);
            }
          };
          const coldOpenPath =
            job.request.type === "open" &&
            !job.request.existingIdentity &&
            (await resolveIdentityPathViaExistingAncestor(job.request.databasePath)) ===
              (await resolveIdentityPathViaExistingAncestor(databasePath))
              ? databasePath
              : undefined;
          assertDispatchable();
          retained.admission.bindDatabaseAuthority({
            databasePath,
            databaseIdentity: job.request.databaseIdentity,
            coldOpenPath,
            created:
              coldOpenPath && slot.carrierClass === "shared-state" && actor
                ? (identity) => {
                    if (identity.canonicalPath === actor.identity.canonicalPath) {
                      actor.createdIdentity ??= identity;
                    }
                  }
                : undefined,
            assertRequest: assertDispatchable,
            assertAccess,
            ...(job.request.type === "close" ? {} : creation),
            acquireSchema() {
              assertAccess();
              const acquire = () => acquireStateDatabaseSchemaLease(databasePath);
              const lease = job.maintenanceScope ? job.maintenanceScope.run(acquire) : acquire();
              schemaLease = lease;
              job.maintenanceScope?.own(lease, "shared-resources", () => lease.release());
              return lease;
            },
          });
        }
        for (const location of new Set([
          ...retained.nativeLocations,
          ...(databasePath ? [databasePath] : []),
        ])) {
          const physicalLocation = resolveSqliteDatabaseFilePath(location);
          const expected = job.request.databaseIdentity;
          const identity = expected?.databasePath === physicalLocation ? expected : undefined;
          if (
            retainPreparedSqliteDatabaseAdmissionLocation(physicalLocation, identity ?? "recorded")
          ) {
            continue;
          }
          await prepareSqliteDatabaseAdmissionAsync({
            location: physicalLocation,
            assertCurrent: assertDispatchable,
            expectedIdentity: identity,
          });
          assertDispatchable();
        }
      } catch (error) {
        await retained.admission.finish("not-entered");
        throw error;
      }
      job.operationAdmission = {
        admission: retained.admission,
        releaseService: retainSqliteWriteAdmissionService(
          [
            ...retained.nativeLocations,
            ...(databasePath ? [databasePath] : []),
            ...(actor?.pathReferences.keys() ?? []),
          ],
          () => retained.admission.service(),
        ),
      };
      job.request.executionAuthority = readSqliteWorkerExecutionAuthority(retained.admission);
      job.request.operationAttachment = retained.admission.attachment;
      job.request.operationAdmission = retained.admission.port;
    } else {
      job.request.operationAdmission = undefined;
    }
    const databaseAdmissions = captureSqliteDatabaseAdmissions(slot.databaseAdmissionCursor);
    if (databaseAdmissions.length > 0) {
      job.request.databaseAdmissions = databaseAdmissions;
    }
    job.request.timing = job.observation.timing;
    job.request.requestCustody = job.custody.descriptor;
    const request = prepareSqliteWorkerRequest(job);
    assertDispatchable();
    const selection = request.stateContext?.databaseEngineSelection;
    if (!slot.postgresPoolSent && (request.type === "open" || selection)) {
      request.postgresPool = createPostgresPoolEndpoints(selection);
    }
    assertStateAccess?.();
    job.custody.accept();
    job.detach();
    if (actor && request.type !== "close") {
      actor.openDispatch.openRefused = false;
    }
    job.custody.post();
    if (request.timing) {
      request.timing.posted = readProcessTimeMs();
    }
    const sr01Capture =
      request.type === "execute" || request.type === "execute-start" ? sr01Offer() : undefined;
    const transferList = [
      ...postgresPoolTransferList(request.postgresPool),
      ...(request.operationAdmission ? [request.operationAdmission] : []),
      ...("input" in request ? [request.input.buffer] : []),
      ...new Set(Object.values(request.transferredInput ?? {}).map((value) => value.buffer)),
      ...(request.type === "open" && request.preparation ? [request.preparation.buffer] : []),
    ];
    const sr01Answers =
      request.type === "execute" || request.type === "execute-start"
        ? srAnswerOffer(request.actor, request.id)
        : undefined;
    if (sr01Answers?.credit) healthyDispatch.set(job, sr01Answers);
    try {
      slot.worker.postMessage(
        sr01Capture || sr01Answers
          ? { ...request, ...(sr01Capture && { sr01Capture }), ...(sr01Answers && { sr01Answers }) }
          : request,
        transferList,
      );
    } catch (error) {
      // Synchronous rejection of this native post (not a later timeout or slot failure).
      srAnswerNotEntered(sr01Answers, request.actor, request.id);
      if (sr01Answers?.credit) srAnswerCheckTerminal(sr01Answers, request.actor, request.id);
      throw error;
    }
    if (request.postgresPool) {
      slot.postgresPoolSent = true;
    }
    if (actor && deliveredStateContext) {
      actor.deliveredStateContext = deliveredStateContext;
    }
    if (request.timing) {
      request.timing.postFinished = readProcessTimeMs();
    }
  } catch (error) {
    slot.databaseAdmissionCursor = createSqliteDatabaseAdmissionCursor();
    onRejected(error, job.custody.postAttempted);
  }
}

function decodeSqliteWorkerReplyError(
  error: Extract<SqliteWorkerReply, { ok: false }>["error"],
): Error {
  if (error.name === "SqliteWorkerAdmissionTimeoutError" && error.code === "admission-timeout") {
    return new SqliteWorkerAdmissionTimeoutError();
  }
  if (error.name === "SqliteWorkerError" && error.code === "outcome-unknown") {
    return new SqliteWorkerError(error.message, "outcome-unknown");
  }
  const failure = Object.assign(new Error(error.message), {
    name: error.name,
    ...(error.code === undefined ? {} : { code: error.code }),
  });
  if (error.sharedState) {
    retainOpenClawStateWorkerErrorPayload(failure, error.sharedState);
    return hydrateOpenClawStateWorkerError(failure, { includeOrdinary: true });
  }
  return failure;
}

function decodeSqliteWorkerCleanupError(payload: OpenClawStateWorkerErrorPayload): Error {
  const failure = new Error("SQLite worker native cleanup failed");
  retainOpenClawStateWorkerErrorPayload(failure, payload);
  return hydrateOpenClawStateWorkerError(failure, { includeOrdinary: true });
}

export function receiveSqliteWorkerReply(
  slot: Pick<Slot, "current" | "failed"> & {
    actors: ReadonlySet<Pick<Actor, "id" | "identity" | "closeReceipt" | "openDispatch">>;
    worker: Pick<Slot["worker"], "postMessage">;
  },
  reply: SqliteWorkerReply,
  owner: SqliteWorkerReplyOwner,
): void {
  const job = slot.current;
  if (!job || reply.id !== job.request.id) {
    owner.fail(new Error("SQLite worker returned an unexpected response"));
    return;
  }
  const finishReply = (
    error?: unknown,
    value?: unknown,
    settlement?: SqliteWorkerOperationSettlement,
    afterFinish?: () => void,
  ) => {
    const offer = healthyDispatch.get(job);
    // Intermediate transfer frames do not finish the logical job. The exact terminal
    // reply verifies the ticket's retirement; the reply itself never supplies a decrement.
    if (offer && srAnswerCheckTerminal(offer, job.request.actor, job.request.id))
      healthyDispatch.delete(job);
    const pending = owner.finish(job, error, value, settlement);
    const release = () => {
      if (slot.current === job) {
        slot.current = undefined;
      }
      afterFinish?.();
      owner.dispatch();
    };
    if (pending) {
      void pending.then(release, (failure: unknown) => owner.fail(failure));
    } else {
      release();
    }
  };
  if (reply.transactionCount !== undefined) {
    job.observation.recordTransactions?.(reply.transactionCount);
  }
  if (job.observation.timing && reply.timing) {
    Object.assign(job.observation.timing, reply.timing, { replyReceived: readProcessTimeMs() });
    job.observation.lockHolderOperation ??= reply.lockHolderOperation;
  }
  publishSqliteWorkerWalCheckpoint(job, slot.actors, reply.walCheckpoint);
  if (!reply.ok) {
    const admission = job.operationAdmission?.admission;
    if (reply.cleanupFailure && job.custody.dispatched && !reply.retire) {
      const failure =
        admission?.failureSource === "domain" && !reply.admissionRefused
          ? undefined
          : admission?.failure;
      const original = failure ?? decodeSqliteWorkerReplyError(reply.error);
      owner.fail(decodeSqliteWorkerCleanupError(reply.cleanupFailure), undefined, undefined, {
        error: original,
      });
      return;
    }
    if (reply.openNotEntered && job.request.type === "open" && job.dispatchState) {
      job.dispatchState.openNotEntered = true;
    }
    const error = decodeSqliteWorkerReplyError(reply.error);
    const openRefused = reply.openOutcome === "refused-before-agent-open";
    if (!reply.retire && (openRefused || (job.request.type === "open" && reply.openNotEntered))) {
      const refusal = admission?.failure ?? error;
      finishReply(
        refusal,
        undefined,
        reply.openNotEntered ? { kind: "not-entered", error: refusal } : { kind: "completed" },
        () => {
          if (openRefused) {
            const actor = [...slot.actors].find((candidate) => candidate.id === job.request.actor);
            if (actor) {
              actor.openDispatch.openRefused = !admission?.cleanupFailures.length;
            }
          }
        },
      );
      return;
    }
    if (job.request.type !== "execute" || reply.retire) {
      const refusedFactory = job.request.type === "open" && openRefused;
      const failure =
        refusedFactory || reply.admissionRefused
          ? toErrorObject(admission?.failure ?? error, error.message)
          : error;
      owner.fail(
        failure,
        job.request.type !== "execute" || reply.admissionRefused ? failure : undefined,
        refusedFactory ? "refused-before-agent-open" : undefined,
      );
      return;
    }
    finishReply(admission?.failure ?? error);
    return;
  }
  let value: unknown;
  try {
    const continuation = runWithMainThreadTask(
      "worker:sqlite",
      (): Extract<SqliteWorkerRequest, { type: "result-next" | "execute-frame" }> | undefined => {
        if (reply.input === "next") {
          const transfer = job.inputTransfer;
          if (!transfer || reply.transfer) {
            throw new Error("SQLite worker requested unexpected command input");
          }
          const frame = transfer.producer.next(transfer.id);
          const input = ownedWorkerBytes(serialize(frame));
          if (input.byteLength > SQLITE_WORKER_MAX_MESSAGE_BYTES) {
            throw new Error("SQLite worker input frame exceeds the transport byte limit");
          }
          if (frame.done) {
            transfer.producer.end(transfer.id);
            job.inputTransfer = undefined;
          }
          return { type: "execute-frame", id: job.request.id, actor: job.request.actor, input };
        }
        if (job.inputTransfer) {
          throw new Error("SQLite worker completed before receiving its command input");
        }
        if (reply.transfer === "start") {
          // SAFETY: The matching worker emits this private handle; framing validates its records.
          const handle = deserialize(reply.value) as SqliteWorkerTransferHandle;
          if (
            job.request.type !== "execute" ||
            job.transfer ||
            handle.kinds.length !== 1 ||
            handle.kinds[0] !== "result"
          ) {
            throw new Error("SQLite worker returned an unexpected result transfer");
          }
          const transfer: NonNullable<Job["transfer"]> = {
            id: handle.id,
            value: undefined,
            receiver: createSqliteWorkerTransferReceiver(handle, (record) => {
              transfer.value = record.value;
            }),
          };
          job.transfer = transfer;
        } else if (reply.transfer === "frame") {
          const transfer = job.transfer;
          if (!transfer) {
            throw new Error("SQLite worker returned an unexpected result frame");
          }
          // SAFETY: The matching worker emits frames; the shared receiver validates their sequence and bounds.
          const frame = deserialize(reply.value) as SqliteWorkerTransferFrame;
          const counts = transfer.receiver.accept(frame);
          if (counts) {
            if (counts.length !== 1 || counts[0]?.[1] !== 1) {
              throw new Error("SQLite worker returned an incomplete result transfer");
            }
            value = transfer.value;
            job.transfer = undefined;
          }
        } else {
          if (job.transfer) {
            throw new Error("SQLite worker ended its result transfer without completion");
          }
          value = deserialize(reply.value);
        }
        if (job.transfer) {
          return {
            type: "result-next",
            id: job.request.id,
            actor: job.request.actor,
            transferId: job.transfer.id,
          };
        }
        return undefined;
      },
      "reply-decode",
    );
    if (continuation) {
      slot.worker.postMessage(
        continuation,
        continuation.type === "execute-frame" ? [continuation.input.buffer] : [],
      );
      return;
    }
  } catch (error) {
    owner.fail(error);
    return;
  }
  if (reply.cleanupFailure) {
    const admission = job.operationAdmission?.admission;
    const failure = admission?.failureSource === "domain" ? undefined : admission?.failure;
    owner.fail(
      decodeSqliteWorkerCleanupError(reply.cleanupFailure),
      undefined,
      undefined,
      failure === undefined ? { value } : { error: failure },
    );
    return;
  }
  if (reply.nativeRuntimeAdmission !== undefined) {
    installSqliteNativeRuntimeAdmission(reply.nativeRuntimeAdmission);
  }
  if (job.request.type === "close") {
    if (reply.closeReceipt) {
      const actor = [...slot.actors].find((candidate) => candidate.id === job.request.actor);
      if (actor) {
        actor.closeReceipt = reply.closeReceipt;
      }
    }
    finishReply(undefined, value);
  } else {
    const admission = job.operationAdmission?.admission;
    finishReply(admission?.failureSource === "domain" ? undefined : admission?.failure, value);
  }
}

export function withSqliteWorkerCleanupFailure(failure: Error, cleanupError: unknown): Error {
  if (cleanupError === undefined) {
    return failure;
  }
  const combined = new AggregateError(
    [failure, cleanupError],
    "SQLite worker failure and cleanup failed",
    { cause: failure },
  );
  return retainSqliteWorkerErrorCode(combined, failure);
}

export function failSqliteWorkerSlot(
  slot: Pick<Slot, "failed" | "current" | "queue" | "custody"> & {
    actors: ReadonlySet<Pick<Actor, "backendClosed" | "nativeLostObservers">>;
  },
  reason: unknown,
  owner: {
    currentError?: Error;
    openOutcome?: "refused-before-agent-open";
    completed?: CompletedSqliteWorkerOutcome;
    waiters?: Iterable<(error?: unknown) => void>;
    retire: () => Promise<void>;
    finish: typeof settleSqliteWorkerJob;
  },
): void {
  if (slot.failed) {
    return;
  }
  const error = toErrorObject(reason, "SQLite worker failed");
  slot.custody.retire();
  slot.failed = new SqliteWorkerError(error.message, "unavailable");
  slot.failed.cause = error;
  for (const actor of slot.actors) {
    if (!actor.backendClosed) {
      notifyListeners(actor.nativeLostObservers ?? [], slot.failed);
    }
  }
  for (const resume of owner.waiters ?? []) {
    resume(slot.failed);
  }
  const current = slot.current;
  const offer = current && healthyDispatch.get(current);
  if (offer) srAnswerSlotLost(offer);
  current?.custody.retire();
  slot.current = undefined;
  if (current) {
    current.inputTransfer?.producer.cancel();
    current.inputTransfer = undefined;
    current.transfer = undefined;
  }
  const { currentError, completed, openOutcome, retire, finish } = owner;
  const queuedError = slot.failed;
  const queued = slot.queue.splice(0);
  const retirement = retire();
  const finishFailed = (retired: boolean, cleanupError?: unknown) => {
    if (current && offer) {
      if (retired) srAnswerAfterStop(offer, current.request.actor, current.request.id);
      healthyDispatch.delete(current);
    }
    if (current && completed) {
      process.emitWarning(
        new Error("SQLite worker operation completed before native cleanup failed", {
          cause: withSqliteWorkerCleanupFailure(error, cleanupError),
        }),
      );
      void finish(
        current,
        "error" in completed ? completed.error : undefined,
        "value" in completed ? completed.value : undefined,
        retired ? { kind: "completed" } : { kind: "unknown", error: cleanupError ?? error },
      );
    } else if (current) {
      const failure =
        currentError ??
        new SqliteWorkerError(
          `SQLite worker stopped before its result was received: ${error.message}`,
          current.request.type === "execute" && current.custody.dispatched
            ? "outcome-unknown"
            : "unavailable",
        );
      if (!currentError) {
        failure.cause = error;
      }
      void finish(
        current,
        withSqliteWorkerCleanupFailure(failure, cleanupError),
        undefined,
        current.custody.dispatched
          ? retired && openOutcome === "refused-before-agent-open"
            ? { kind: "completed" }
            : {
                kind: "unknown",
                error: currentError ?? error,
                ...(retired ? { nativeStopped: true as const } : {}),
              }
          : { kind: "not-entered", error },
      );
    }
    for (const job of queued) {
      void finish(job, withSqliteWorkerCleanupFailure(queuedError, cleanupError));
    }
  };
  void retirement.then(
    () => finishFailed(!current?.operationAdmission?.admission.cleanupFailures.length),
    (cleanupError: unknown) => finishFailed(false, cleanupError),
  );
}

export function settleSqliteWorkerJob(
  job: Job,
  error?: unknown,
  value?: unknown,
  settlement?: SqliteWorkerOperationSettlement,
  releaseAccounting?: () => void,
): void | Promise<void> {
  job.custody.retire();
  const outcome: SqliteWorkerOperationSettlement =
    settlement ?? (job.custody.dispatched ? { kind: "completed" } : { kind: "not-entered", error });
  const pending = job.operationAdmission?.admission.finish(
    outcome.kind === "not-entered" ? "not-entered" : undefined,
  );
  const complete = (settlementError: unknown = error) => {
    job.settleNative?.(outcome);
    job.operationAdmission?.releaseService();
    const admission = job.operationAdmission?.admission;
    let failure =
      settlementError ?? (admission?.failureSource === "domain" ? undefined : admission?.failure);
    const admissionCleanupFailures = job.operationAdmission?.admission.cleanupFailures ?? [];
    if (admissionCleanupFailures.length > 0) {
      if (job.dispatchState) {
        job.dispatchState.openRefused = false;
      }
      const cleanupError = new AggregateError(
        admissionCleanupFailures,
        "SQLite worker admission cleanup failed",
      );
      if (failure === undefined && job.request.type === "execute") {
        process.emitWarning(cleanupError);
      } else {
        failure =
          failure === undefined
            ? cleanupError
            : withSqliteWorkerCleanupFailure(
                toErrorObject(failure, "SQLite worker failed"),
                cleanupError,
              );
      }
    }
    job.inputTransfer?.producer.cancel();
    job.inputTransfer = undefined;
    job.transfer = undefined;
    job.detach();
    if (failure !== undefined) {
      job.reject(failure);
    } else {
      job.resolve(value);
    }
    releaseAccounting?.();
  };
  if (pending) {
    return pending.then(complete, (failure: unknown) =>
      complete(
        error === undefined
          ? failure
          : withSqliteWorkerCleanupFailure(toErrorObject(error, "SQLite worker failed"), failure),
      ),
    );
  }
  complete();
}
