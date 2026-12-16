import path from "node:path";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { captureGatewayStateOwnerAsync } from "../infra/gateway-state-owner.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { resolveAgentDatabaseIdleHandleTtlMs } from "../infra/sqlite-handle-lifecycle.js";
import {
  isSqliteWorkerError,
  retainSqliteWorkerErrorCode,
} from "../infra/sqlite-worker-contract.js";
import {
  readDatabasePathIdentity,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGatewayShutdownCleanupSignal } from "../process/gateway-work-admission.js";
import { assertAgentSessionWriteAdmission } from "../sessions/session-agent-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import * as creationClaims from "./agent-creation-claim.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "./agent-database-admission-error.js";
import {
  captureAgentDatabaseAdmission,
  retainAgentDatabaseStartupWorker,
} from "./agent-database-admission.js";
import {
  assertAgentDeletionCleanupAliases,
  assertAgentDeletionExecutionCleanupAccess,
  getAgentDeletionDatabaseCleanup,
  registerAgentDeletionExecutionCleanup,
} from "./agent-deletion-cleanup.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { agentDatabaseLifecycle } from "./openclaw-agent-db-lifecycle.js";
import {
  closeDrainedAgentCheckpointWorker,
  drainAgentDatabaseResources,
  discardAgentShutdownCheckpoint,
  hasOpenClawAgentDatabaseAsyncResources,
  trackAgentShutdownCheckpoint,
  registerOpenClawAgentDatabaseAsyncResource,
} from "./openclaw-agent-db-resources.js";
import { isSameOpenClawAgentDatabasePath } from "./openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import { AgentDatabaseExecutionLifetime } from "./openclaw-agent-execution-authority.js";
import type {
  AgentDatabaseExecutionState,
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseExecutionScope,
  AgentDatabaseFileExecutionOwner,
  AgentDatabaseNativeGeneration,
  OpenClawAgentDatabaseExecution,
} from "./openclaw-agent-execution-contract.js";
import { createAgentDatabaseNativeGeneration } from "./openclaw-agent-execution-native.js";
import { captureAgentDatabasePreparedIntegrity } from "./openclaw-agent-execution-preparation.js";
import {
  type AgentDatabaseExecutionPreparedTarget,
  captureBorrowedAgentDatabaseFile,
  captureNativeAgentDatabaseExecutionIdentity,
  supportsAgentDatabaseExecutionScope,
  toAgentExecutionConstraints,
} from "./openclaw-agent-execution-scope.js";
import { createAgentDatabaseAcceptedWork } from "./openclaw-agent-execution-work.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";
import {
  observeOpenClawDatabaseMaintenanceResource,
  runOutsideOpenClawDatabaseMaintenanceScope,
} from "./openclaw-state-db-async-lifecycle.js";
import { registerOpenClawStateDatabaseAsyncResource } from "./openclaw-state-db-cache.js";
import {
  LEASE_CONTENTION_RETRY_MS,
  LEASE_CONTENTION_RETRY_TIMEOUT_MS,
} from "./openclaw-state-lease-heartbeat-shared.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";

const log = createSubsystemLogger("state/agent-db");
const MAX_IDLE_EXECUTORS = 4;

/** Private existing-file execution. The root close fence never publishes this worker to borrowers. */
async function finishDrainedAgentCheckpoint(
  agentId: string,
  env: NodeJS.ProcessEnv,
  shared: DatabasePathIdentity,
  identity: AgentDatabaseExecutionFileIdentity,
) {
  const pathname = identity.nativeLocation;
  const options = { agentId, path: pathname, env };
  const shutdown = getGatewayShutdownCleanupSignal();
  const assertAdmitted = captureAgentDatabaseAdmission(agentId, options);
  const lifetime = new AgentDatabaseExecutionLifetime();
  const context = captureOpenClawStateWorkerContext({ env });
  const [current, state] = await Promise.all([
    readDatabasePathIdentity(pathname),
    readDatabasePathIdentity(context.admission.databasePath),
  ]);
  if (
    current.canonicalPath !== pathname ||
    current.key !== `file:${identity.physicalIdentity}` ||
    current.birthtime !== identity.birthtime ||
    state.canonicalPath !== shared.canonicalPath ||
    state.key !== shared.key ||
    state.birthtime !== shared.birthtime ||
    context.admission.identity.key !== shared.key
  ) {
    return; // The receipt describes the retired file, not its replacement.
  }
  const assertCurrent = () => {
    if (
      !lifetime.open ||
      shutdown !== getGatewayShutdownCleanupSignal() ||
      !shutdown.aborted ||
      !supportsAgentDatabaseExecutionScope(options)
    ) {
      throw new AgentDatabaseExecutionAdmissionClosedError(
        "Agent shutdown checkpoint admission closed",
      );
    }
    context.admission.assertCurrent();
    assertAdmitted();
  };
  assertCurrent();
  assertAgentSessionWriteAdmission(options);
  creationClaims.assertAgentCreationClaimAliases(options);
  assertAgentDeletionCleanupAliases(options, isSameOpenClawAgentDatabasePath);
  const processOwner = await captureGatewayStateOwnerAsync(context.admission);
  await runOpenClawAgentWorkerWrite(options, async () => {
    assertCurrent();
    const native = createAgentDatabaseNativeGeneration(
      agentId,
      pathname,
      context,
      processOwner,
      lifetime.state,
      assertCurrent,
      () => {
        if (lifetime.open) {
          throw new Error("Shutdown checkpoint has not entered native cleanup");
        }
      },
      identity,
      () => {},
      () => {},
      undefined,
      undefined,
      "shutdown-checkpoint",
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => {
      lifetime.retire();
      return closeDrainedAgentCheckpointWorker(agentId, pathname, () => native.close());
    });
    // Opening admits the existing writable file. The ordinary native close owns TRUNCATE,
    // verification, seal publication and the new lease's settlement.
    await native.run(
      createSessionWorkerExecutionSource(assertCurrent, "Shutdown checkpoint expired"),
      async () => undefined,
    );
  });
}

export function createAgentDatabaseExecution(
  options: OpenClawAgentDatabaseOptions,
  prepared: AgentDatabaseExecutionPreparedTarget,
  executionState: AgentDatabaseExecutionState,
): OpenClawAgentDatabaseExecution {
  const executions = executionState.owners;
  const { agentId, pathname, identity, initialIdentity, expectedCreationIdentity } = prepared;
  const context = captureOpenClawStateWorkerContext({ env: options.env });
  const executionOptions = { agentId, path: pathname, env: context.environment };
  const observePreparedIntegrity = captureAgentDatabasePreparedIntegrity(executionOptions);
  const deletionCleanup = getAgentDeletionDatabaseCleanup(executionOptions);
  const cleanupOwner = deletionCleanup?.ownsDatabase ? deletionCleanup : undefined;
  const creationClaim = creationClaims.captureAgentCreationClaim(options);
  const aliases = new Map<string, () => void>();
  const assertAgentAdmitted = captureAgentDatabaseAdmission(agentId, { env: context.environment });
  const lifetime = new AgentDatabaseExecutionLifetime();
  let borrowers = 0;
  const acceptedWork = createAgentDatabaseAcceptedWork();
  let creationIdentity = expectedCreationIdentity;
  let creationBorrowers = 0;
  let generation: AgentDatabaseNativeGeneration | undefined;
  let fileIdentity: AgentDatabaseExecutionFileIdentity | undefined;
  let nativeClosing: Promise<void> | undefined;
  let cleanupFailure: { error: unknown } | undefined;
  let closing: Promise<void> | undefined;
  let unregisterShared: (() => void) | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const acceptFileIdentity = (received: AgentDatabaseExecutionFileIdentity) => {
    if (
      fileIdentity &&
      (fileIdentity.physicalIdentity !== received.physicalIdentity ||
        fileIdentity.birthtime !== received.birthtime)
    ) {
      throw new Error("Agent database execution belongs to another physical file");
    }
    fileIdentity ??= Object.freeze({ ...received });
  };

  const clearIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const reportCleanupFailure = (error: unknown) => {
    // Diagnostic failures cannot turn a committed command into a replayable failure.
    try {
      log.warn(`Agent database cleanup failed: ${formatErrorMessage(error)}`);
    } catch {
      // The resource owner still retains the cleanup failure.
    }
  };
  const finishRetirement = () => {
    lifetime.retire();
    if (executions.get(pathname) !== owner) {
      return;
    }
    unregisterAgent();
    unregisterShared?.();
  };

  const assertCurrent = () => {
    if (
      !lifetime.open ||
      executions.get(pathname) !== owner ||
      !supportsAgentDatabaseExecutionScope(executionOptions)
    ) {
      throw new AgentDatabaseExecutionAdmissionClosedError(
        "Agent database execution admission is closed",
      );
    }
    assertAgentDeletionExecutionCleanupAccess(owner, executionOptions);
    context.admission.assertCurrent();
    (cleanupOwner?.assertCurrentHost ?? assertAgentAdmitted)();
    creationClaim?.assertCurrent();
  };
  const closeNative = (
    expected?: AgentDatabaseNativeGeneration,
    shutdownRelease = false,
  ): Promise<void> => {
    if (expected && generation !== expected) {
      return Promise.resolve();
    }
    clearIdleTimer();
    const captured = generation;
    if (nativeClosing || !captured) {
      return nativeClosing ?? Promise.resolve();
    }
    const onClose = shutdownRelease
      ? trackAgentShutdownCheckpoint(
          agentId,
          identity.canonicalPath,
          [...aliases.keys()],
          finishDrainedAgentCheckpoint.bind(
            undefined,
            agentId,
            context.environment,
            context.admission.identity,
          ),
        )
      : undefined;
    const result = captured
      .close(onClose)
      .then(
        () => {
          if (generation === captured) {
            generation = undefined;
            cleanupFailure = undefined;
            executionState.idle.delete(owner);
          }
        },
        (error: unknown) => {
          materializeErrorStack(error);
          cleanupFailure = { error };
          throw error;
        },
      )
      .finally(() => {
        if (nativeClosing === result) {
          nativeClosing = undefined;
        }
      });
    nativeClosing = result;
    return result;
  };
  // Persistent generation callbacks must not capture a request's source or operation frame.
  function createGeneration(
    processOwner: Awaited<ReturnType<typeof captureGatewayStateOwnerAsync>>,
    expectedIdentity?: AgentDatabaseExecutionFileIdentity,
    creatingTarget?: DatabasePathIdentity,
  ): AgentDatabaseNativeGeneration {
    discardAgentShutdownCheckpoint({ path: identity.canonicalPath });
    const created = createAgentDatabaseNativeGeneration(
      agentId,
      identity.canonicalPath,
      context,
      processOwner,
      lifetime.state,
      assertCurrent,
      () => {
        if (executions.get(pathname) !== owner || generation !== created || !nativeClosing) {
          throw new Error("Agent cleanup no longer owns its original execution reference");
        }
      },
      expectedIdentity ?? fileIdentity ?? toAgentExecutionConstraints(identity).expectedIdentity,
      acceptFileIdentity,
      acceptedWork.reportTerminal,
      fileIdentity ? undefined : (creationIdentity ?? creatingTarget),
      creationClaim?.witness,
      retainAgentDatabaseStartupWorker(agentId, { env: context.environment }, () =>
        closeNative(created),
      )
        ? "startup"
        : undefined,
      observePreparedIntegrity,
      identity,
    );
    return created;
  }
  async function run<T>(
    source: AgentDatabaseRequestExecutionSource,
    operation: (scope: AgentDatabaseExecutionScope) => Promise<T>,
    assertCallerCurrent: (identity?: AgentDatabaseExecutionFileIdentity) => void,
    expectedIdentity?: AgentDatabaseExecutionFileIdentity,
    retireNativeOnFailure = false,
    createIfMissing = false,
    creatingTarget?: DatabasePathIdentity,
    signal?: AbortSignal,
    contentionDeadline?: number,
  ): Promise<T | undefined> {
    const pending = agentDatabaseLifecycle.pending.get(pathname);
    if (pending) {
      if (creatingTarget && !fileIdentity) {
        throw new Error("Agent creation cannot adopt another pending opener");
      }
      if (pending.agentId !== agentId) {
        throw new Error(`Agent database ${pathname} is opening for ${pending.agentId}`);
      }
      await pending.promise;
      pending.controller.signal.throwIfAborted();
      assertCallerCurrent();
    }
    const nativeOpen = generation?.getPendingNativeOpen();
    if (nativeOpen) {
      await racePromiseWithAbortSignal(nativeOpen, signal, (aborted) => aborted.reason);
      assertCallerCurrent();
    }
    if (nativeClosing) {
      await nativeClosing;
      assertCallerCurrent();
    }
    // Retire a failed or refused native generation before admitting replacement work.
    if (cleanupFailure || generation?.failure()) {
      await closeNative();
      assertCurrent();
      source.assertCurrent();
      assertCallerCurrent();
      signal?.throwIfAborted();
    }
    if (!generation) {
      const processOwner = await captureGatewayStateOwnerAsync(context.admission);
      assertCurrent();
      source.assertCurrent();
      assertCallerCurrent();
      signal?.throwIfAborted();
      generation ??= createGeneration(processOwner, expectedIdentity, creatingTarget);
    }
    const current = generation;
    let entered = false;
    try {
      const result = await current.run(
        source,
        (scope) => {
          entered = true;
          return operation(scope);
        },
        assertCallerCurrent,
        createIfMissing,
        signal,
      );
      // A peer's intentional native close can finish while this admitted operation settles.
      // Completed absent reads have no native file to retain for the next creator.
      if (
        generation === current &&
        !nativeClosing &&
        (current.failure() || (!fileIdentity && !current.getPendingPreparation()))
      ) {
        await closeNative(current).catch(reportCleanupFailure);
      }
      return result;
    } catch (error) {
      const nativeFailure = current.failure();
      const contended = !entered && isSqliteLockError(error);
      if (generation === current && (nativeFailure || retireNativeOnFailure)) {
        try {
          if (nativeFailure === "native" && !contended && !nativeClosing) {
            acceptedWork.reportTerminal(error);
            await owner.close();
          } else {
            // A lost carrier invalidates native claims, not other chats' logical borrowers.
            // The failed operation stays failed; only later work can open a fresh generation.
            await closeNative(current);
          }
        } catch (cleanupError) {
          reportCleanupFailure(cleanupError);
          const primary = error instanceof Error ? error : new Error(String(error));
          const cause = new AggregateError(
            [error, cleanupError],
            "Agent operation and cleanup failed",
            {
              cause: error,
            },
          );
          const failure = Object.assign(new Error(primary.message, { cause }), {
            name: primary.name,
          });
          // Cleanup failures preserve the primary presentation without granting a retry.
          throw isSqliteWorkerError(error, "outcome-unknown")
            ? retainSqliteWorkerErrorCode(failure, error)
            : failure;
        }
      }
      if (contended) {
        const deadline =
          contentionDeadline ?? performance.now() + LEASE_CONTENTION_RETRY_TIMEOUT_MS;
        if (contentionDeadline === undefined) {
          log.warn(
            "Agent database execution admission delayed by SQLite lock contention; retrying before execution.",
          );
        }
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          await sleepWithAbort(Math.min(LEASE_CONTENTION_RETRY_MS, remaining), signal);
          assertCurrent();
          source.assertCurrent();
          assertCallerCurrent();
          if (performance.now() >= deadline) {
            throw error;
          }
          return run(
            source,
            operation,
            assertCallerCurrent,
            expectedIdentity,
            retireNativeOnFailure,
            createIfMissing,
            creatingTarget,
            signal,
            deadline,
          );
        }
      }
      throw error;
    }
  }
  // Captures retain logical custody while asynchronously observing physical identity.
  const releaseBorrower = async (creatingTarget?: DatabasePathIdentity) => {
    if (
      creatingTarget &&
      --creationBorrowers === 0 &&
      !fileIdentity &&
      !nativeClosing &&
      !cleanupFailure
    ) {
      // Source refusal can leave an unaccepted generation allocated before native open.
      await closeNative(generation).catch(reportCleanupFailure);
      if (!creationBorrowers && !generation && !nativeClosing && !cleanupFailure) {
        creationIdentity = undefined;
      }
    }

    borrowers -= 1;
    if (borrowers !== 0 || !lifetime.open || cleanupFailure || cleanupOwner) {
      return;
    }
    const cleanupSignal = getGatewayShutdownCleanupSignal();
    // An absent read has no admitted file to keep warm and must release creation.
    const canRetain = () => generation && fileIdentity && !nativeClosing && !cleanupSignal.aborted;
    try {
      for (const idle of executionState.idle) {
        if (!canRetain() || executionState.idle.size < MAX_IDLE_EXECUTORS) {
          break;
        }
        if (borrowers !== 0 || !lifetime.open || executionState.idle.has(owner)) {
          return;
        }
        await idle.closeIdle();
      }
    } catch (error) {
      reportCleanupFailure(error);
    }
    if (borrowers !== 0 || !lifetime.open || executionState.idle.has(owner)) {
      return;
    }
    if (canRetain() && executionState.idle.size < MAX_IDLE_EXECUTORS) {
      executionState.idle.add(owner);
      const timer = runInDetachedAsyncContext(() =>
        setTimeout(() => {
          if (idleTimer !== timer || !executionState.idle.has(owner)) {
            return;
          }
          void owner.closeIdle().catch(reportCleanupFailure);
        }, resolveAgentDatabaseIdleHandleTtlMs()),
      );
      idleTimer = timer;
      timer.unref();
      return;
    }
    // The completed command stays acknowledged; the resource owner retains cleanup.
    await closeIdle(cleanupSignal.aborted).catch(reportCleanupFailure);
  };
  async function closeIdle(shutdownRelease = false) {
    if (
      getGatewayShutdownCleanupSignal().aborted &&
      (executionState.idle.has(owner) ||
        [...aliases.keys()].some((alias) =>
          hasOpenClawAgentDatabaseAsyncResources({ path: alias }, { beforeIdleWriter: true }),
        ))
    ) {
      return;
    }
    await closeNative(undefined, shutdownRelease);
    // A reborrow may have retained the owner or started its next native generation.
    if (borrowers === 0 && !generation) {
      finishRetirement();
    }
  }
  const retainBorrower = (creatingTarget?: DatabasePathIdentity) => {
    assertCurrent();
    borrowers += 1;
    clearIdleTimer();
    if (!nativeClosing && !cleanupFailure) {
      executionState.idle.delete(owner);
    }
    if (creatingTarget) {
      creationIdentity ??= creatingTarget;
      creationBorrowers += 1;
    }
    return () => releaseBorrower(creatingTarget);
  };
  const owner: AgentDatabaseFileExecutionOwner = {
    kind: "file",
    agentId,
    get sharedDatabaseKey() {
      return context.admission.identity.key;
    },
    get fileIdentity() {
      assertCurrent();
      return fileIdentity;
    },
    get creationIdentity() {
      return creationIdentity;
    },
    getPendingPreparation: () => generation?.getPendingPreparation(),
    retain: () => retainBorrower(creationIdentity),
    getOpeningIdentity() {
      return generation?.getPendingNativeOpen() &&
        identity.key.startsWith("file:") &&
        identity.birthtime !== undefined
        ? identity
        : undefined;
    },
    borrow(borrowedPath, expected, creating, requestedPath, observedIdentity) {
      const cleanup = getAgentDeletionDatabaseCleanup({ ...executionOptions, path: borrowedPath });
      const expectedIdentity = expected ? Object.freeze({ ...expected }) : undefined;
      const creatingTarget = creating ? Object.freeze({ ...creating }) : undefined;
      const fileReference = captureBorrowedAgentDatabaseFile({
        borrowedPath,
        identity,
        creatingTarget,
        expectedIdentity,
        observedIdentity,
        fileIdentity: () => fileIdentity,
      });
      const assertReferenceCurrent = (nativeIdentity?: AgentDatabaseExecutionFileIdentity) => {
        assertCurrent();
        fileReference.assertCurrent(nativeIdentity);
      };
      assertReferenceCurrent();
      if (creatingTarget && !creationIdentity && !fileIdentity && generation) {
        throw new Error("Agent creation cannot capture another pending native opener");
      }
      retainAlias(borrowedPath);
      if (requestedPath !== undefined) {
        retainAlias(path.resolve(requestedPath));
      }
      observeOpenClawDatabaseMaintenanceResource(aliases.get(pathname));
      const releaseReference = retainBorrower(creatingTarget);
      const assertCreationReference = (create: boolean) => {
        if (creatingTarget && !fileIdentity && !create) {
          throw new Error("Originally observed agent target requires creating admission first");
        }
        if (creationBorrowers && !fileIdentity && (!create || !creatingTarget)) {
          throw new Error(
            "Originally observed agent target requires its captured creating reference",
          );
        }
      };
      const borrowerLifetime = new AgentDatabaseExecutionLifetime();
      let release: Promise<void> | undefined;
      const borrower = Symbol("agent database borrower");

      const assertBorrowed = () => {
        if (!borrowerLifetime.open) {
          throw new Error("Agent database execution reference is released");
        }
        cleanup?.assertCurrentHost();
        assertReferenceCurrent();
      };
      const captureGenerationClaim = () => {
        assertBorrowed();
        if (!generation) {
          throw new Error("Agent database execution has no admitted generation");
        }
        return generation.captureClaim(assertBorrowed);
      };
      const borrowed: OpenClawAgentDatabaseExecution = {
        agentId,
        path: borrowedPath,
        onTerminal: acceptedWork.onTerminal,
        get fileIdentity() {
          assertBorrowed();
          return fileIdentity;
        },
        async adoptNativeDatabase(database) {
          const adoption = (async () => {
            const native = captureNativeAgentDatabaseExecutionIdentity(
              database,
              agentId,
              identity.canonicalPath,
              assertBorrowed,
            );
            // A refused prepare can retain an unopened generation with the old absence witness.
            if (generation && !fileIdentity) {
              await closeNative(generation);
              native.assertCurrent();
            }
            assertReferenceCurrent(native.fileIdentity);
            acceptFileIdentity(native.fileIdentity);
          })();
          acceptedWork.pending.set(adoption, { borrower });
          try {
            await adoption;
          } finally {
            acceptedWork.pending.delete(adoption);
          }
        },
        assertCurrent: assertBorrowed,
        captureGenerationClaim,
        capturePreparedGenerationClaim() {
          if (
            agentDatabaseLifecycle.pending.has(pathname) ||
            nativeClosing ||
            cleanupFailure ||
            generation?.failure() ||
            !generation?.isPrepared()
          ) {
            assertBorrowed();
            return undefined;
          }
          return captureGenerationClaim();
        },
        async prepare(source, signal) {
          const before = fileReference.prepare(false);
          if (before) {
            await before;
          }
          assertBorrowed();
          assertCreationReference(true);
          const result = run(
            fileReference.bindSource(source),
            async () => undefined,
            (nativeIdentity) => {
              assertReferenceCurrent(nativeIdentity);
              assertCreationReference(true);
            },
            expectedIdentity,
            false,
            true,
            creatingTarget,
            signal,
          );
          acceptedWork.pending.set(result, { borrower });
          void result.finally(() => acceptedWork.pending.delete(result)).catch(() => undefined);
          await result;
          const after = fileReference.prepare(true);
          if (after) {
            await after;
            assertBorrowed();
          }
        },
        async runExisting(source, operation, runOptions) {
          const capturedGeneration = borrowerLifetime.open ? generation : undefined;
          const completion = createDeferredCore();
          acceptedWork.pending.set(completion.promise, { borrower });
          try {
            assertBorrowed();
            assertCreationReference(false);
            const execute = () =>
              run(
                fileReference.bindSource(source),
                (scope) => {
                  fileReference.admit();
                  return operation(scope);
                },
                (nativeIdentity) => {
                  assertReferenceCurrent(nativeIdentity);
                  assertCreationReference(false);
                },
                expectedIdentity,
                runOptions?.retireNativeOnFailure,
              );
            if (runOptions?.withAdmission) {
              const queuedReadAbort = new AbortController();
              acceptedWork.pending.set(completion.promise, { borrower, queuedReadAbort });
              return await runOptions.withAdmission(execute, queuedReadAbort.signal);
            }
            return await execute();
          } catch (error) {
            let retireNative = runOptions?.retireNativeOnFailure === true;
            if (capturedGeneration && generation === capturedGeneration && fileIdentity) {
              // A caller refusal preserves co-users; loss of our own physical file cannot.
              retireNative ||= !(await fileReference.isPhysicalFileCurrent());
            }
            if (retireNative && capturedGeneration) {
              try {
                await closeNative(capturedGeneration);
              } catch (cleanupError) {
                throw retainSqliteWorkerErrorCode(
                  new AggregateError(
                    [error, cleanupError],
                    "Agent execution refusal and native cleanup failed",
                    { cause: error },
                  ),
                  error,
                );
              }
            }
            throw error;
          } finally {
            acceptedWork.pending.delete(completion.promise);
            completion.resolve();
          }
        },
        release() {
          borrowerLifetime.retire();
          acceptedWork.cancelReadAdmissions(borrower);
          return (release ??= acceptedWork.settleBorrower(borrower).then(releaseReference));
        },
      };
      cleanup?.registerClose(() => borrowed.release());
      return borrowed;
    },
    closeIdle,
    async retireForCleanup() {
      if (!cleanupOwner) {
        // Accepted writes keep their original owner through publication and settlement.
        while (acceptedWork.pending.size > 0) {
          await Promise.allSettled(acceptedWork.pending.keys());
        }
        await owner.close();
      }
    },
    close() {
      lifetime.close();
      acceptedWork.cancelReadAdmissions();
      closing ??= (async () => {
        await closeNative();
        finishRetirement();
      })().catch((error: unknown) => {
        closing = undefined;
        // Failed cleanup retains its lease; explicit revocation still prevents new work.
        lifetime.reopen();
        throw error;
      });
      return closing;
    },
  };
  const revoke = () => {
    lifetime.revoke();
    acceptedWork.cancelReadAdmissions();
    clearIdleTimer();
    acceptedWork.reportTerminal(
      new AgentDatabaseExecutionAdmissionClosedError("Agent database execution admission revoked"),
    );
  };
  const unregisterAgent = () => {
    for (const [alias, unregister] of aliases) {
      if (executions.get(alias) === owner) {
        executions.delete(alias);
      }
      unregister();
    }
    aliases.clear();
  };
  const retainAlias = (alias: string) => {
    if (aliases.has(alias)) {
      return;
    }
    // Cleanup keeps captured locators even if a symlink is later removed or retargeted.
    const register = () =>
      registerOpenClawAgentDatabaseAsyncResource(
        {
          agentId,
          path: alias,
          revoke,
          close: () => acceptedWork.closeAccepted(() => owner.close()),
          retireAfterResources: true,
        },
        options,
      );
    // One claim owns the executor; later aliases only select that owner for cleanup.
    const unregister =
      aliases.size === 0 ? register() : runOutsideOpenClawDatabaseMaintenanceScope(register);
    aliases.set(alias, unregister);
    executions.set(alias, owner);
  };
  try {
    retainAlias(pathname);
    retainAlias(identity.canonicalPath);
    registerAgentDeletionExecutionCleanup(owner, executionOptions, () =>
      drainAgentDatabaseResources({ path: pathname, agentId }, async () => {}, cleanupOwner),
    );
    // Config changes do not drain captured executors; unused stores expire normally.
    // Callers resolve new routing, while accepted work keeps its original physical store.
    unregisterShared = registerOpenClawStateDatabaseAsyncResource({
      admission: context.admission,
      close: async () => {
        acceptedWork.reportTerminal(
          new AgentDatabaseExecutionAdmissionClosedError("Agent database state admission closed"),
        );
        await acceptedWork.closeAccepted(() => owner.close());
      },
    });
    return owner.borrow(
      pathname,
      initialIdentity,
      expectedCreationIdentity,
      prepared.requestedPath,
      prepared.observedIdentity,
    );
  } catch (error) {
    lifetime.retire();
    unregisterAgent();
    unregisterShared?.();
    throw error;
  }
}
