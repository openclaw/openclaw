import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { throwSqliteLifecycleErrors } from "../../infra/sqlite-lifecycle-errors.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  SqliteWorkerError,
  wrapSqliteWorkerError,
} from "../../infra/sqlite-worker-contract.js";
import { hasSqliteWorkerErrorCode } from "../../infra/sqlite-worker-error.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import {
  prepareSqliteScope,
  resolveSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { runSessionActorCommand } from "./session-actor-scope.js";
import { acquireSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { getSessionInputActor, throwSessionInputActorFailure } from "./session-input-actor.js";
import type { SessionInputLifecycleAdmission } from "./session-input-lifecycle.js";
import { prepareMemoryPendingInputStore } from "./session-pending-input-memory-store.js";
import {
  readPendingInputMutationReceipt,
  type PendingInputCustodyGrant,
  type PendingInputMutation,
  type PendingInputMutationGuard,
  type PendingInputMutationReceipt,
  type PendingInputRead,
} from "./session-pending-input-operations.types.js";
import type { SessionPendingInputRow } from "./session-pending-input.types.js";
import { captureSessionStoreReadTarget } from "./session-store-read-target.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";
import {
  settleSessionWorkerReceipt,
  type SessionWorkerReceiptAdmission,
} from "./session-worker-receipt.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

export class PendingStopReconciliationError extends SqliteWorkerError {
  constructor(
    cause: unknown,
    readonly canRetryAfterVerification: boolean,
    readonly reconcile: (
      assertCurrent: () => void,
      ownsInput?: (row: SessionPendingInputRow) => boolean,
    ) => Promise<void>,
  ) {
    super("The database did not confirm the queued cancellation", "outcome-unknown");
    this.cause = cause;
  }
}

export type PendingInputScope = SessionAccessScope & {
  sessionActor?: import("./session-actor-storage-binding.js").SessionActorStorageBinding;
  agentId: string;
  sessionId: string;
};

export async function preparePendingInputStore(
  scope: PendingInputScope,
  assertCurrent: () => void,
  lifecycleAdmission?: SessionInputLifecycleAdmission,
) {
  using phase = observeDiagnosticsTimelinePhases("persist.stage.store.actor");
  const memoryOwner = captureSessionActorStorageOwner(scope, {
    assertCurrent,
    authorize: assertCurrent,
  });
  if (lifecycleAdmission && memoryOwner) {
    throw new Error("Restart resume requires a durable session.");
  }
  if (memoryOwner) {
    assertCurrent();
    const acquired = await acquireSessionActorStorage(scope, {
      lifetime: { assertCurrent() {}, assertReadable() {} },
      authority: { assertCurrent, authorize: assertCurrent },
    });
    if (!acquired) {
      throw new Error("Pending input session was closed or removed");
    }
    return prepareMemoryPendingInputStore(acquired, assertCurrent, () => acquired.actor.release());
  }
  const captured = {
    ...scope,
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  };
  const inputActor = await getSessionInputActor(scope);
  phase.mark("persist.stage.store.scope");
  if (lifecycleAdmission && !inputActor) {
    throw new Error("Restart resume requires the current input actor.");
  }
  const logical = resolveSqliteScope({ ...captured, storePath: undefined });
  const target = await captureSessionStoreReadTarget(
    captured,
    "Pending input changed its captured database owner",
  );
  const inputSource = inputActor?.target.readSource;
  const resolved = inputSource
    ? resolveSqliteScope(captured, undefined, {
        agentId: inputSource.agentId,
        path: inputSource.path,
        shared: inputSource.agentId !== logical.agentId,
      })
    : await prepareSqliteScope(captured);
  assertCurrent();
  const options = {
    ...toDatabaseOptions(resolved),
    path: resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved)),
  };
  if (
    inputActor &&
    (inputActor.target.readSource?.path !== options.path ||
      inputActor.target.readSource.agentId !== options.agentId)
  ) {
    throw new Error("Input actor changed the pending input's physical target");
  }
  const readTarget = await target.resolve(resolved);
  assertCurrent();
  const identity = readTarget.identity;
  if (!identity.key.startsWith("file:")) {
    throw new Error("Pending input changed its captured database owner");
  }
  const assertSource = readTarget.assertCurrent;
  phase.mark("persist.stage.store.kernel");
  const { mutatePendingInput } = await import("./session-pending-input-operations.kernel.js");
  assertSource();
  let retiring = false;
  let revoked = false;
  let revokeCustody = () => {};
  const pending = new Set<Promise<unknown>>();
  const failures = new Set<unknown>();
  const drain = async () => {
    while (pending.size) {
      await Promise.allSettled(pending);
    }
  };
  const settled = async () => {
    await drain();
    throwSqliteLifecycleErrors([...failures], "Pending input settlement failed");
  };
  const unregister = registerOpenClawAgentDatabaseAsyncResource({
    agentId: options.agentId ?? resolved.agentId,
    path: options.path,
    revoke() {
      revoked = true;
      revokeCustody();
    },
    close: drain,
  });
  const releaseRetiredCustody = () => {
    if (retiring) {
      revokeCustody();
      unregister();
    }
  };
  const assertLifetimeCurrent = () => {
    if (revoked) {
      throw new Error("Pending input database owner has closed");
    }
  };
  const prepareExistingWorker = async () => {
    const assertOwner = () => {
      assertLifetimeCurrent();
      assertExistingDatabaseIdentity(options.path, identity.key, identity.birthtime);
    };
    assertOwner();
    await withSessionEntryWorker(
      options,
      identity.key.slice(5),
      assertOwner,
      async (execution, source) => {
        await execution.runExisting(source, async () => true);
      },
    );
    assertOwner();
  };
  const assertOpen = () => {
    assertLifetimeCurrent();
    assertSource();
  };
  const track = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      (error: unknown) => {
        failures.add(error);
        pending.delete(operation);
      },
    );
    return operation;
  };
  const nativeMutation = (
    input: Extract<PendingInputMutation, { kind: "complete" }>,
    guard: (stage: "transaction" | "commit", facts?: PendingInputCustodyGrant) => void,
  ) => {
    assertOpen();
    return mutatePendingInput(
      input,
      {
        admit: (stage, facts) => {
          assertOpen();
          // SAFETY: The shared kernel supplies this same custody grant for native and worker calls.
          guard(stage, facts as PendingInputCustodyGrant | undefined);
        },
        writeTransaction: (operationLabel, _owner, run) =>
          runOpenClawAgentWriteTransaction(run, options, { operationLabel }),
      },
      () => {},
    );
  };
  const readInput = async (input: PendingInputRead, verify: () => void) => {
    verify();
    const result = await withSessionEntryWorker(
      options,
      identity.key.slice(5),
      verify,
      (execution, source) =>
        execution.runExisting(source, (worker) =>
          worker.execute({ type: "session.pendingInputs.read", input }),
        ),
    );
    if (!result) {
      throw new Error("Pending input lost its existing database");
    }
    return result;
  };
  const store = {
    sessionActor: undefined,
    preparePendingClaim: () => readTarget.preparePendingClaim(prepareExistingWorker),
    assertCurrent: assertOpen,
    assertReadCurrent() {
      assertLifetimeCurrent();
      const operation = readTarget.assertCurrentAsync().then(assertLifetimeCurrent);
      pending.add(operation);
      const untrack = () => pending.delete(operation);
      void operation.then(untrack, untrack);
      return operation;
    },
    async withAdmission<T>(operation: () => Promise<T>, reentrant: boolean): Promise<T> {
      let entered = false;
      const run = () =>
        runOpenClawAgentWriteAdmission(
          options,
          () => {
            entered = true;
            return operation();
          },
          reentrant,
        );
      try {
        return await run();
      } catch (error) {
        if (!entered) {
          unregister();
        }
        throw error;
      }
    },
    sessionKey: resolved.sessionKey,
    databaseAgentId: options.agentId ?? resolved.agentId,
    path: options.path,
    workerDatabasePath: identity?.canonicalPath ?? options.path,
    bindCustody(revoke: () => void) {
      revokeCustody = revoke;
    },
    settled,
    retire(operation: Promise<void>) {
      retiring = true;
      void track(operation);
      void operation.then(unregister, (error: unknown) => {
        if (!hasSqliteWorkerOutcomeUnknown(error)) {
          unregister();
        }
      });
    },
    async release() {
      try {
        await settled();
      } finally {
        unregister();
      }
    },
    read(input: PendingInputRead) {
      return track(
        readInput(input, () => {
          assertOpen();
          assertCurrent();
        }),
      );
    },
    nativeMutation,
    mutate(
      input: PendingInputMutation,
      guard: PendingInputMutationGuard,
      publish?: (
        facts: PendingInputCustodyGrant | undefined,
        assertSourceCurrent: () => void,
      ) => void,
    ): Promise<PendingInputMutationReceipt> {
      return track(
        (async () => {
          const renewal =
            input.kind === "stage"
              ? undefined
              : readTarget.preparePendingSettlement(
                  input.kind === "complete" ||
                    (input.kind === "finish" && input.disposition === "cancelled")
                    ? prepareExistingWorker
                    : undefined,
                );
          const renewed = renewal && (await renewal);
          const assertMutationOpen = renewed
            ? () => {
                assertLifetimeCurrent();
                renewed();
              }
            : assertOpen;
          assertMutationOpen();
          if (inputActor && input.kind === "stage") {
            let committedFacts: PendingInputCustodyGrant | undefined;
            let authorityFailure: unknown;
            const authority = {
              assertCurrent: assertOpen,
              authorize(stage: "transaction" | "commit", _hot: unknown, publication?: unknown) {
                try {
                  if (
                    isRecord(publication) &&
                    publication.kind === "pending-input-settlement-custody"
                  ) {
                    // SAFETY: The actor delegates the same pending-input kernel and grant.
                    committedFacts = publication as PendingInputCustodyGrant;
                    guard(stage, committedFacts, assertOpen);
                  }
                  assertOpen();
                } catch (error) {
                  authorityFailure = error;
                  throw error;
                }
              },
            };
            let expectedState:
              | ReturnType<typeof buildSessionTranscriptTurnExpectedState>
              | undefined;
            let receipt: PendingInputMutationReceipt | undefined;
            const outcome = await runSessionActorCommand(
              inputActor.actor,
              authority,
              async (snapshot) => {
                let hot = snapshot;
                let entry = hot?.entry ?? inputActor.actor.snapshotEntry(authority)?.entry;
                if (!entry) {
                  hot ??= await inputActor.actor.read(authority);
                  entry = hot.entry;
                }
                if (!entry) {
                  throw new Error("Input actor lost its staged session");
                }
                const resume = input.expected.existing ? undefined : lifecycleAdmission;
                expectedState ??=
                  resume?.expectedState ?? buildSessionTranscriptTurnExpectedState(entry);
                return inputActor.actor.acceptInput(
                  {
                    commandId: randomUUID(),
                    phaseId: `accept:${input.runId}`,
                    expected: hot?.version,
                    pending: input,
                    lifecycle: resume?.lifecycle ?? {},
                    expectedState,
                  },
                  authority,
                  {
                    committed(commit) {
                      receipt = commit.value.pendingInputReceipt;
                      if (!receipt) {
                        throw new Error("Input actor omitted its committed custody receipt");
                      }
                      publish?.(committedFacts, assertOpen);
                    },
                  },
                );
              },
            );
            if (outcome.kind !== "committed") {
              throwSessionInputActorFailure(outcome, authorityFailure);
            }
            if (outcome.failure && outcome.failure.origin !== "response") {
              throw Object.assign(new Error(outcome.failure.message), {
                name: outcome.failure.name,
              });
            }
            if (!receipt) {
              throw new Error("Input actor omitted its native completion receipt");
            }
            return receipt;
          }
          const userStop =
            input.kind === "finish" &&
            input.disposition === "cancelled" &&
            input.endCause === "user-stop";
          let cancellation: SessionWorkerReceiptAdmission | undefined;
          let admitted: SessionWorkerReceiptAdmission | undefined;
          let committedFacts: PendingInputCustodyGrant | undefined;
          const checkGrant = (stage: "transaction" | "commit", facts: unknown) => {
            if (
              !isRecord(facts) ||
              !isRecord(facts.publication) ||
              facts.publication.kind !== "pending-input-settlement-custody"
            ) {
              return;
            }
            // SAFETY: The paired kernel sends bounded row facts, never host authority.
            committedFacts = facts.publication as PendingInputCustodyGrant;
            guard(stage, committedFacts, assertMutationOpen);
          };
          return withSessionEntryWorker(
            options,
            identity?.key.slice(5),
            assertMutationOpen,
            async (execution, source) => {
              const mutationSource: typeof source = userStop
                ? {
                    ...source,
                    createAdmission(binding) {
                      const create = source.createAdmission(binding);
                      return (retained) => {
                        const owner = create(retained);
                        cancellation = { admission: owner.admission, retained };
                        return owner;
                      };
                    },
                  }
                : source;
              const result = await execution.runExisting(mutationSource, async (worker) => {
                cancellation = undefined;
                const receipt = await settleSessionWorkerReceipt(
                  () => worker.execute({ type: "session.pendingInputs.mutate", input }),
                  () => admitted,
                  readPendingInputMutationReceipt,
                  "Pending input has no confirmed native completion and commit receipt",
                  "Pending input native commitment is unknown; do not replay",
                );
                if (publish) {
                  assertMutationOpen();
                  publish(committedFacts, assertMutationOpen);
                }
                return receipt;
              });
              if (!result) {
                throw new Error("Pending input lost its existing database");
              }
              return result;
            },
            (admission, retained, facts) => {
              checkGrant("commit", facts);
              if (
                !isRecord(facts) ||
                !isRecord(facts.publication) ||
                !readPendingInputMutationReceipt(facts.publication.receipt)
              ) {
                throw new Error("Pending input commit omitted its exact receipt");
              }
              admitted = { admission, retained };
            },
            undefined,
            undefined,
            undefined,
            (facts) => checkGrant("transaction", facts),
          ).catch(async (error: unknown) => {
            if (
              !userStop ||
              input.legacyOwedOutput ||
              !hasSqliteWorkerErrorCode(error, "outcome-unknown")
            ) {
              throw error;
            }
            const settlement = await cancellation?.retained.settled;
            const retired =
              cancellation &&
              !(error instanceof AggregateError) &&
              settlement?.kind === "unknown" &&
              settlement.nativeStopped &&
              !cancellation.admission.committed &&
              !cancellation.admission.cleanupFailures.length &&
              cancellation.admission.failureSource !== "protocol";
            if (!admitted && retired) {
              throw wrapSqliteWorkerError(
                "Database worker stopped without saving the cancellation",
                "unavailable",
                hasSqliteWorkerOutcomeUnknown(settlement.error) ? undefined : settlement.error,
              );
            }
            const original = committedFacts?.candidate;
            if (
              admitted &&
              (admitted.admission !== cancellation?.admission ||
                committedFacts?.receipt.withdrawnInputId !== input.inputId ||
                !original ||
                original.state !== "queued" ||
                original.consumed_event_id !== null)
            ) {
              throw error;
            }
            const canRetry = Boolean(admitted && retired) && !getDatabaseEngineInput("agent");
            let unresolved = !canRetry;
            throw new PendingStopReconciliationError(
              error,
              canRetry,
              async (assertRecoveryCurrent, ownsInput) => {
                assertRecoveryCurrent();
                const refreshed = await readTarget.preparePendingSettlement(prepareExistingWorker);
                const verify = () => {
                  assertRecoveryCurrent();
                  assertLifetimeCurrent();
                  (refreshed ?? assertMutationOpen)();
                };
                const snapshot = await readInput(
                  {
                    kind: "source",
                    pendingOnly: true,
                    sessionKey: input.sessionKey,
                    sessionId: input.sessionId,
                    idempotencyKey: input.idempotencyKey,
                  },
                  verify,
                );
                verify();
                if (snapshot?.kind !== "source") {
                  throw error;
                }
                if (!snapshot.current) {
                  releaseRetiredCustody();
                  return;
                }
                const row = snapshot.pending;
                if (
                  !row ||
                  (original && row.seq !== original.seq) ||
                  row.input_id !== input.inputId ||
                  row.run_id !== input.runId ||
                  row.request_hash !== input.requestHash ||
                  row.lifecycle_generation !== input.lifecycleGeneration ||
                  row.consumed_event_id !== null ||
                  (row.state !== "queued" &&
                    !(
                      row.state === "cancelled" &&
                      (row.end_cause === "user-stop" || row.end_cause === "delete")
                    ))
                ) {
                  throw error;
                }
                if (row.state === "queued") {
                  if (
                    !original ||
                    unresolved ||
                    getDatabaseEngineInput("agent") ||
                    ownsInput?.(row)
                  ) {
                    throw error;
                  }
                  const retry = await store
                    .mutate(input, (stage, facts, current) => {
                      assertRecoveryCurrent();
                      current();
                      if (
                        facts.candidate?.seq !== original.seq ||
                        facts.candidate.state !== "queued" ||
                        facts.candidate.consumed_event_id !== null
                      ) {
                        throw error;
                      }
                      guard(stage, facts, current);
                    })
                    .catch((failure: unknown) => {
                      unresolved =
                        hasSqliteWorkerOutcomeUnknown(failure) &&
                        !(
                          failure instanceof PendingStopReconciliationError &&
                          failure.canRetryAfterVerification
                        );
                      throw failure;
                    });
                  if (retry.withdrawnInputId !== input.inputId) {
                    throw error;
                  }
                }
                releaseRetiredCustody();
              },
            );
          });
        })(),
      );
    },
  };
  return store;
}
