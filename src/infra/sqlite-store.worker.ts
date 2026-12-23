import { isPromise } from "node:util/types";
import { deserialize, serialize } from "node:v8";
import { parentPort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { scheduleOpenClawCompileCacheFlush } from "../../node-compile-cache.mjs";
import { routeLogsToStderr, setConsoleTimestampPrefix } from "../logging/console.js";
import { flushLogger } from "../logging/logger.js";
import { drainProcessOutput } from "../process/output-drain.js";
import {
  encodeOpenClawStateWorkerError,
  type OpenClawStateWorkerErrorPayload,
} from "../state/openclaw-state-worker-error.js";
import {
  getDatabaseEngineSelection,
  installDatabaseEngineSelection,
} from "./database-engine/context.js";
import { captureSqliteNativeRuntimeAdmission } from "./node-sqlite.js";
import { bindPostgresPool, postgresPoolWorkerFailure } from "./postgres-sync/pool-state.js";
import { readProcessTimeMs } from "./process-clock.js";
import {
  isSharedWorkerHostIsolate,
  type HostedWorkerEndpoint,
} from "./shared-worker-host-endpoint.js";
import {
  sr01Enter,
  sr01WriterEndpoint,
  srAnswerEnter,
  srAnswerNotEntered,
  srAnswerActive,
} from "./sqlite-append-witness.js";
import {
  installSqliteDatabaseAdmissions,
  withSqliteDatabaseAdmissionExchange,
} from "./sqlite-database-admission.js";
import { currentSqliteOperationTiming, withSqliteReaderOwner } from "./sqlite-reader-lifecycle.js";
import { SQLITE_WORKER_SOURCE_FENCE } from "./sqlite-source-fence-contract.js";
import { runSqliteSourceFence } from "./sqlite-source-fence.js";
import { sqliteWalCheckpointOverlapMs } from "./sqlite-wal-checkpoint.js";
import {
  assertSqliteWorkerBackend,
  loadSqliteWorkerBackendModule as loadBackendModule,
} from "./sqlite-worker-backend-loader.js";
import {
  SQLITE_WORKER_MAX_RESULT_BYTES,
  SQLITE_WORKER_PREPARE_COMMAND,
  SQLITE_WORKER_PREPARE_ADMITTED,
  SQLITE_WORKER_OPERATION_CLEANUP,
  SQLITE_WORKER_CLOSE_RECEIPT,
  SQLITE_WORKER_WAL_CHECKPOINT,
  SqliteWorkerError,
  SqliteWorkerOpenRefusedError,
  type SqliteWorkerCloseReceipt,
  type SqliteWorkerPreparedBackend,
  type SqliteWorkerCommand,
  type SqliteWorkerOperations,
  type SqliteWorkerReply,
  type SqliteWorkerRequest,
  type SqliteWorkerWalCheckpoint,
} from "./sqlite-worker-contract.js";
import { exchangeSqliteDatabaseAdmissions } from "./sqlite-worker-database-admission-relay.js";
import { assertExistingDatabaseIdentity } from "./sqlite-worker-identity.js";
import {
  withSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmissionAsync,
  requestSqliteWorkerOperationAdmission,
} from "./sqlite-worker-operation-admission.js";
import {
  settleSqliteWorkerOperationContext,
  type SqliteWorkerOperationContext,
} from "./sqlite-worker-operation-settlement.js";
import {
  runWithSqliteWorkerStateContext,
  type SqliteWorkerStateContext,
} from "./sqlite-worker-state-context.js";
import {
  createSqliteWorkerTransferOwner,
  createSqliteWorkerTransferReceiver,
  type SqliteWorkerTransferFrame,
} from "./sqlite-worker-transfer.js";
import { assertSqliteWorkerDatabaseIdentity } from "./sqlite-writer-admission-client.js";
import { cancelWorkerIdleGc, scheduleWorkerIdleGc } from "./worker-idle-gc.js";
import { serveWorkerMemorySamples } from "./worker-memory.js";
import { ownedWorkerBytes } from "./worker-transfer-bytes.js";

export function startHostedWorker(endpoint?: HostedWorkerEndpoint): void {
  const hostPort = endpoint?.port ?? parentPort;
  if (!hostPort) {
    throw new Error("SQLite store worker requires its host port");
  }
  const port = hostPort;
  let sr01 = sr01WriterEndpoint(endpoint !== undefined);
  if (endpoint) {
    endpoint.close = () => port.close();
  } else {
    serveWorkerMemorySamples(port);
  }
  routeLogsToStderr();
  setConsoleTimestampPrefix(true);
  type PreparedPostgresBridge = ReturnType<
    typeof import("./database-engine/bridge-prestart.js").prepareAdmittedPostgresBridge
  >;
  const actors = new Map<
    number,
    { backend: SqliteWorkerPreparedBackend<SqliteWorkerOperations>; bridge: PreparedPostgresBridge }
  >();
  const transfers = createSqliteWorkerTransferOwner();
  let pendingResult:
    | {
        requestId: number;
        actor: number;
        transferId: number;
        timing: SqliteWorkerRequest["timing"];
      }
    | undefined;
  type StagedInput = {
    requestId: number;
    actor: number;
    receiver: ReturnType<typeof createSqliteWorkerTransferReceiver>;
    command: unknown;
    timing: SqliteWorkerRequest["timing"];
    transferredInput?: SqliteWorkerRequest["transferredInput"];
    sr01Answers?: SqliteWorkerRequest["sr01Answers"];
  };
  let pendingInput: StagedInput | undefined;
  const stateContexts = new Map<number, SqliteWorkerStateContext>();
  let nativeCleanupFailure: OpenClawStateWorkerErrorPayload | undefined;
  let operationAdmission: { actor: number; context: SqliteWorkerOperationContext } | undefined;
  let nativeRuntimeAdmissionSent = false;

  function runWithActorFacts<T>(actor: number, operation: () => T): T {
    const context = stateContexts.get(actor);
    const run = () => (context ? runWithSqliteWorkerStateContext(context, operation) : operation());
    const bridge = actors.get(actor)?.bridge;
    return bridge ? bridge.run(run) : run();
  }

  function runInActorContext<T>(actor: number, operation: () => T): T {
    return runWithActorFacts(actor, () =>
      operationAdmission?.actor === actor
        ? withSqliteWorkerOperationAdmission(operationAdmission.context, operation)
        : operation(),
    );
  }

  async function runInActorContextAsync<T>(
    actor: number,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    return runWithActorFacts(actor, () =>
      operationAdmission?.actor === actor
        ? withSqliteWorkerOperationAdmissionAsync(operationAdmission.context, operation)
        : operation(),
    );
  }

  async function closeInActorContext(
    actor: number,
    close: () => void | Promise<void>,
  ): Promise<void> {
    const admission = operationAdmission?.actor === actor ? operationAdmission.context : undefined;
    let active = true;
    try {
      await runWithActorFacts(actor, () =>
        admission
          ? withSqliteDatabaseAdmissionExchange((facts, location, create, observedLocation) => {
              if (!active) {
                throw new SqliteWorkerError("SQLite close facts outlived native cleanup", "closed");
              }
              return exchangeSqliteDatabaseAdmissions(
                admission.port,
                facts,
                location,
                create,
                observedLocation,
              );
            }, close)
          : close(),
      );
    } finally {
      active = false;
    }
  }

  function assertSynchronousResult(value: unknown, phase: string, beforeReject?: () => void): void {
    if (isPromise(value) || (isRecord(value) && typeof value.then === "function")) {
      beforeReject?.();
      if (isPromise(value)) {
        void value.catch(() => {});
      }
      throw new Error(`SQLite worker ${phase} must remain synchronous`);
    }
  }

  async function receive(request: SqliteWorkerRequest): Promise<void> {
    if ((request.type === "execute" || request.type === "execute-start") && request.sr01Capture) {
      sr01 = sr01WriterEndpoint(endpoint !== undefined, request.sr01Capture, sr01);
    }
    const stagedAtReceive = pendingInput;
    const continuation =
      request.type === "execute-frame"
        ? pendingInput
        : request.type === "result-next" && pendingResult?.transferId === request.transferId
          ? pendingResult
          : undefined;
    const timing =
      request.timing ??
      (continuation?.requestId === request.id && continuation.actor === request.actor
        ? continuation.timing
        : undefined);
    if (timing && timing.received === undefined) {
      timing.received = readProcessTimeMs();
      if (timing.posted !== undefined) {
        const overlap = sqliteWalCheckpointOverlapMs(timing.posted, timing.received);
        if (overlap !== undefined) {
          timing.walCheckpointOverlapMs = overlap;
        }
      }
    }
    const transactions = currentSqliteOperationTiming()?.transactions;
    let loadedModules = false;
    let reply: SqliteWorkerReply;
    let walCheckpoint: SqliteWorkerWalCheckpoint | undefined;
    let executed = pendingResult !== undefined;
    let retire = false;
    let completeResult = false;
    let inputNext = false;
    let openNotEntered = false;
    let commandAdmissionRefused = false;
    try {
      if (request.postgresPool) {
        bindPostgresPool(request.postgresPool);
      }
      if (request.databaseAdmissions) {
        installSqliteDatabaseAdmissions(request.databaseAdmissions, "parent");
      }
      let value: unknown;
      let closeReceipt: SqliteWorkerCloseReceipt | undefined;
      if (request.type !== "result-next" && request.type !== "execute-frame") {
        if (request.operationAdmission) {
          if (operationAdmission) {
            throw new Error("SQLite operation admission still belongs to the preceding operation");
          }
          operationAdmission = {
            actor: request.actor,
            context: {
              port: request.operationAdmission,
              databaseAdmissionDeadlineAtMs: request.databaseAdmissionDeadlineAtMs,
              attachment: request.operationAttachment,
              requestCustody: request.requestCustody,
              executionAuthority: request.executionAuthority,
              databaseIdentity: request.databaseIdentity,
            },
          };
        }
        if (request.stateContext) {
          if (request.stateContext.databaseEngineSelection) {
            installDatabaseEngineSelection(request.stateContext.databaseEngineSelection);
          }
          const retained = stateContexts.get(request.actor);
          if (retained) {
            if (Object.hasOwn(request.stateContext, "stateIntegrity")) {
              request.stateContext.stateIntegrity ??= retained.stateIntegrity;
            }
            if (Object.hasOwn(request.stateContext, "scheduledMaintenanceSuspension")) {
              request.stateContext.scheduledMaintenanceSuspension ??=
                retained.scheduledMaintenanceSuspension;
            }
          }
          stateContexts.set(request.actor, request.stateContext);
        }
      }
      const executeCommand = async (
        command: unknown,
        transferredInput = request.transferredInput,
        answerOffer?: SqliteWorkerRequest["sr01Answers"],
      ) => {
        if (timing) {
          timing.inputReady = readProcessTimeMs();
        }
        const actor = actors.get(request.actor);
        if (!actor) {
          throw new Error("SQLite worker actor is closed");
        }
        const { backend } = actor;
        // SAFETY: The broker serialized a command from this actor's typed store contract.
        const typedCommand = command as SqliteWorkerCommand<SqliteWorkerOperations>;
        if (transferredInput) {
          if (!isRecord(typedCommand.input)) {
            throw new Error("Transferred SQLite input requires an object command input");
          }
          Object.assign(typedCommand.input, transferredInput);
        }
        return withSqliteReaderOwner(
          { operation: typedCommand.type, ownerKind: "worker", actorId: request.actor },
          async () => {
            const assertSettled = () => {
              const settlement: unknown = runInActorContext(request.actor, () => ({
                settlement: backend.assertSettled?.(),
              })).settlement;
              assertSynchronousResult(settlement, "settlement checks");
              return backend.assertSettled !== undefined;
            };
            const settleCommand = (failure?: { error: unknown }) => {
              let verified: boolean;
              try {
                verified = assertSettled();
              } catch (error) {
                if (operationAdmission) {
                  settleSqliteWorkerOperationContext(operationAdmission.context, "unknown");
                }
                retire = true;
                if (failure && failure.error !== error) {
                  throw new AggregateError(
                    [failure.error, error],
                    `${String(failure.error)}; SQLite worker settlement failed: ${String(error)}`,
                    { cause: error },
                  );
                }
                throw error;
              }
              try {
                if (verified && backend[SQLITE_WORKER_OPERATION_CLEANUP]) {
                  const cleanup: unknown = runInActorContext(request.actor, () => ({
                    cleanup: backend[SQLITE_WORKER_OPERATION_CLEANUP]?.(typedCommand),
                  })).cleanup;
                  assertSynchronousResult(cleanup, "operation cleanup");
                  assertSettled();
                }
                if (verified) {
                  walCheckpoint = runInActorContext(request.actor, () =>
                    backend[SQLITE_WORKER_WAL_CHECKPOINT]?.(typedCommand),
                  );
                }
              } catch (error) {
                const cleanupError = error instanceof Error ? error : new Error(String(error));
                nativeCleanupFailure =
                  encodeOpenClawStateWorkerError(cleanupError, { includeOrdinary: true }) ??
                  encodeOpenClawStateWorkerError(
                    new Error("SQLite worker operation cleanup failed"),
                    {
                      includeOrdinary: true,
                    },
                  );
              } finally {
                if (operationAdmission) {
                  settleSqliteWorkerOperationContext(
                    operationAdmission.context,
                    verified ? "completed" : "unknown",
                  );
                }
              }
            };
            const loading = backend[SQLITE_WORKER_PREPARE_COMMAND]?.(
              typedCommand.type,
              typedCommand,
            );
            if (loading) {
              await loading;
              loadedModules = true;
            }
            try {
              const preparation = runWithActorFacts(request.actor, () =>
                backend.prepare?.(typedCommand),
              );
              if (preparation !== undefined) {
                await preparation;
              }
              if (backend[SQLITE_WORKER_PREPARE_ADMITTED]) {
                if (operationAdmission) {
                  assertSqliteWorkerDatabaseIdentity(operationAdmission.context);
                }
                const admitted = runInActorContext(request.actor, () => ({
                  preparation: backend[SQLITE_WORKER_PREPARE_ADMITTED]?.(typedCommand),
                })).preparation;
                if (admitted !== undefined) {
                  await admitted;
                }
              }
              const execute = () => {
                if (operationAdmission) {
                  assertSqliteWorkerDatabaseIdentity(operationAdmission.context);
                }
                if (timing) {
                  timing.executeStarted = readProcessTimeMs();
                }
                const result = runInActorContext(request.actor, () => {
                  const leave =
                    sr01 &&
                    sr01Enter(
                      sr01,
                      typedCommand,
                      request.actor,
                      request.id,
                      operationAdmission?.actor === request.actor
                        ? operationAdmission.context
                        : undefined,
                    );
                  const leaveAnswer =
                    answerOffer || srAnswerActive()
                      ? srAnswerEnter(answerOffer, sr01, typedCommand, request.actor, request.id)
                      : undefined;
                  let returned = false,
                    outcome: unknown;
                  try {
                    const result = backend.execute(typedCommand);
                    returned = true;
                    outcome = result;
                    return { result };
                  } finally {
                    leaveAnswer?.(returned, outcome);
                    leave?.();
                  }
                }).result;
                if (timing) {
                  timing.executeFinished = readProcessTimeMs();
                }
                return result;
              };
              const fence = runInActorContext(request.actor, () =>
                backend[SQLITE_WORKER_SOURCE_FENCE]?.(typedCommand),
              );
              value = fence
                ? await runSqliteSourceFence(
                    fence,
                    (operation) => runInActorContext(request.actor, operation),
                    execute,
                  )
                : execute();
            } catch (error) {
              const admissionRefused =
                operationAdmission?.actor === request.actor &&
                operationAdmission.context.refusal !== undefined &&
                operationAdmission.context.refusal === error;
              settleCommand({ error });
              commandAdmissionRefused = admissionRefused;
              throw error;
            }
            executed = true;
            completeResult = true;
            assertSynchronousResult(value, "operations", () => {
              retire = true;
              if (operationAdmission) {
                settleSqliteWorkerOperationContext(operationAdmission.context, "unknown");
              }
            });
            settleCommand();
          },
        );
      };
      if (request.type === "result-next") {
        if (
          pendingResult?.requestId !== request.id ||
          pendingResult.actor !== request.actor ||
          pendingResult.transferId !== request.transferId
        ) {
          throw new Error("SQLite worker result transfer is no longer current");
        }
        executed = true;
        const frame = transfers.next(request.transferId);
        if (frame.done) {
          transfers.end(request.transferId);
          pendingResult = undefined;
        }
        value = frame;
      } else if (pendingResult) {
        throw new Error("SQLite worker result transfer has not finished");
      } else if (request.type === "execute-start") {
        retire = true;
        if (
          pendingInput ||
          !actors.has(request.actor) ||
          request.transfer.kinds.length !== 1 ||
          request.transfer.kinds[0] !== "command"
        ) {
          throw new Error("SQLite worker received unexpected command staging");
        }
        const input: StagedInput = {
          requestId: request.id,
          actor: request.actor,
          timing,
          command: undefined,
          transferredInput: request.transferredInput,
          ...(request.sr01Answers && { sr01Answers: request.sr01Answers }),
          receiver: createSqliteWorkerTransferReceiver(request.transfer, (record) => {
            input.command = record.value;
          }),
        };
        pendingInput = input;
        inputNext = true;
        retire = false;
      } else if (request.type === "execute-frame") {
        retire = true;
        const input = pendingInput;
        if (!input || input.requestId !== request.id || input.actor !== request.actor) {
          throw new Error("SQLite worker command staging is no longer current");
        }
        // SAFETY: The matching host emits frames; the shared receiver validates sequence and bounds.
        const frame = deserialize(request.input) as SqliteWorkerTransferFrame;
        const counts = input.receiver.accept(frame);
        if (counts) {
          if (counts.length !== 1 || counts[0]?.[1] !== 1) {
            throw new Error("SQLite worker received an incomplete command");
          }
          pendingInput = undefined;
          retire = false;
          await executeCommand(input.command, input.transferredInput, input.sr01Answers);
        } else {
          inputNext = true;
          retire = false;
        }
      } else if (pendingInput) {
        retire = true;
        throw new Error("SQLite worker command staging has not finished");
      } else if (request.type === "open") {
        if (actors.has(request.actor)) {
          throw new Error("SQLite worker actor is already open");
        }
        if (request.existingIdentity) {
          assertExistingDatabaseIdentity(request.databasePath, request.existingIdentity);
        }
        const selection = getDatabaseEngineSelection();
        const bridge = selection?.postgres
          ? (await import("./database-engine/bridge-prestart.js")).prepareAdmittedPostgresBridge(
              request.databasePath,
              selection,
            )
          : undefined;
        let retained = false;
        try {
          if (timing) {
            timing.backendLoadStarted = readProcessTimeMs();
          }
          const module = await loadBackendModule(request.moduleUrl, request.sourceLoaderUrl);
          if (timing) {
            timing.backendLoadFinished = readProcessTimeMs();
          }
          loadedModules = true;
          const factoryName = request.existingIdentity
            ? "openExistingSqliteWorkerBackend"
            : "createSqliteWorkerBackend";
          if (!isRecord(module) || typeof module[factoryName] !== "function") {
            throw new Error(`SQLite worker module must export ${factoryName}`);
          }
          const factory = module[factoryName];
          if (request.existingIdentity) {
            assertExistingDatabaseIdentity(request.databasePath, request.existingIdentity);
          }
          const backend: unknown = await runInActorContextAsync(request.actor, () => {
            const input = deserialize(request.input);
            if (request.openAdmission) {
              try {
                if (timing) {
                  timing.openGrantStarted = readProcessTimeMs();
                }
                requestSqliteWorkerOperationAdmission({
                  stage: "open",
                  facts: request.openAdmission === "input" ? input : undefined,
                });
                if (timing) {
                  timing.openGrantFinished = readProcessTimeMs();
                }
              } catch (error) {
                openNotEntered = true;
                throw error;
              }
            }
            const open = () => {
              if (operationAdmission) {
                assertSqliteWorkerDatabaseIdentity(operationAdmission.context);
              }
              if (timing) {
                timing.factoryStarted = readProcessTimeMs();
              }
              return factory(input, {
                databasePath: request.databasePath,
                ...(request.preparation ? { preparation: deserialize(request.preparation) } : {}),
                ...(request.existingIdentity ? { existingIdentity: request.existingIdentity } : {}),
              });
            };
            return bridge ? bridge.run(open) : open();
          });
          if (timing) {
            timing.factoryFinished = readProcessTimeMs();
          }
          assertSqliteWorkerBackend(backend);
          actors.set(request.actor, {
            backend,
            bridge,
          });
          retained = true;
        } finally {
          if (!retained) {
            await bridge?.[Symbol.asyncDispose]();
          }
        }
      } else if (request.type === "close") {
        const actor = actors.get(request.actor);
        if (!actor) {
          throw new Error("SQLite worker actor is closed");
        }
        const { backend, bridge } = actor;
        try {
          await closeInActorContext(request.actor, () => backend.close());
          closeReceipt = runInActorContext(request.actor, () =>
            backend[SQLITE_WORKER_CLOSE_RECEIPT]?.(),
          );
        } catch (error) {
          retire = true;
          throw error;
        } finally {
          await bridge?.[Symbol.asyncDispose]();
        }
        actors.delete(request.actor);
        stateContexts.delete(request.actor);
      } else {
        await executeCommand(
          deserialize(request.input),
          request.transferredInput,
          request.sr01Answers,
        );
      }
      const poolFailure = postgresPoolWorkerFailure();
      if (poolFailure) {
        throw poolFailure;
      }
      const serialized = serialize(value);
      if (timing && !inputNext && request.type !== "result-next") {
        timing.serialized = readProcessTimeMs();
      }
      if (serialized.byteLength > SQLITE_WORKER_MAX_RESULT_BYTES) {
        if (!completeResult) {
          throw new Error("SQLite worker frame exceeds the transport byte limit");
        }
        const handle = transfers.start([{ kind: "result", serialized }].values(), {
          kinds: ["result"],
        });
        pendingResult = {
          requestId: request.id,
          actor: request.actor,
          transferId: handle.id,
          timing,
        };
        reply = { id: request.id, ok: true, value: serialize(handle), transfer: "start" };
      } else {
        reply = {
          id: request.id,
          ok: true,
          value: serialized,
          ...(closeReceipt ? { closeReceipt } : {}),
          ...(request.type === "result-next" ? { transfer: "frame" } : {}),
          ...(inputNext ? { input: "next" } : {}),
        };
      }
    } catch (error) {
      const refusedBeforeAgentOpen = error instanceof SqliteWorkerOpenRefusedError;
      if (openNotEntered || (request.type === "open" && refusedBeforeAgentOpen)) {
        stateContexts.delete(request.actor);
      }
      // At this cut these inputs are being discarded. A final frame may already
      // have detached its input before decoding/preparation failed.
      if (request.type === "execute" || request.type === "execute-start") {
        srAnswerNotEntered(request.sr01Answers, request.actor, request.id);
      }
      if (stagedAtReceive) {
        srAnswerNotEntered(
          stagedAtReceive.sr01Answers,
          stagedAtReceive.actor,
          stagedAtReceive.requestId,
        );
      }
      transfers.cancel();
      pendingResult = undefined;
      pendingInput = undefined;
      const originalError = refusedBeforeAgentOpen ? error.originalError : error;
      const admissionRefused =
        commandAdmissionRefused ||
        (operationAdmission?.actor === request.actor &&
          operationAdmission.context.refusal !== undefined &&
          operationAdmission.context.refusal === originalError);
      const failure =
        originalError instanceof Error ? originalError : new Error(String(originalError));
      const code = executed ? "outcome-unknown" : "code" in failure ? failure.code : undefined;
      const errorContext =
        request.stateContext ??
        (request.type === "execute-frame" ? stateContexts.get(request.actor) : undefined);
      const sharedState = !executed
        ? encodeOpenClawStateWorkerError(failure, { includeOrdinary: Boolean(errorContext) })
        : undefined;
      retire ||= Boolean(postgresPoolWorkerFailure());
      reply = {
        id: request.id,
        ok: false,
        ...(retire || (nativeCleanupFailure && executed) ? { retire: true } : {}),
        ...(refusedBeforeAgentOpen ? { openOutcome: "refused-before-agent-open" } : {}),
        ...(openNotEntered ? { openNotEntered: true } : {}),
        ...(admissionRefused ? { admissionRefused: true } : {}),
        error: {
          name: executed ? "SqliteWorkerError" : failure.name,
          message: failure.message,
          ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
          ...(sharedState ? { sharedState } : {}),
        },
      };
    }
    if (walCheckpoint) {
      reply.walCheckpoint = walCheckpoint;
    }
    if (!reply.ok || (!pendingInput && !pendingResult)) {
      operationAdmission?.context.port.close();
      operationAdmission = undefined;
    }
    if (request.type === "close" && reply.ok && actors.size === 0) {
      await flushLogger();
      await new Promise<void>((resolve) => {
        drainProcessOutput(resolve);
      });
    }
    const complete = !reply.ok || (!pendingInput && !pendingResult);
    if (complete && nativeCleanupFailure) {
      reply.cleanupFailure = nativeCleanupFailure;
      nativeCleanupFailure = undefined;
    }
    if (timing) {
      timing.replied = readProcessTimeMs();
      if (transactions?.count) {
        timing.admissionWaitMs = transactions.admissionWaitMs;
        timing.lockWaitMs = transactions.lockWaitMs;
        timing.commitMs = transactions.commitMs;
        timing.nativeCommitMs = transactions.nativeCommitMs;
        if (transactions.lockHolderOperation) {
          reply.lockHolderOperation = transactions.lockHolderOperation;
        }
      }
      const walCheckpointMs =
        timing.received === undefined
          ? undefined
          : sqliteWalCheckpointOverlapMs(timing.received, timing.replied);
      if (walCheckpointMs !== undefined) {
        timing.walCheckpointMs = walCheckpointMs;
      }
      reply.timing = timing;
    }
    reply.transactionCount = transactions?.count ?? 0;
    if (reply.ok) {
      if (complete && !reply.cleanupFailure && !nativeRuntimeAdmissionSent) {
        const admission = captureSqliteNativeRuntimeAdmission();
        if (admission) {
          reply.nativeRuntimeAdmission = admission;
          nativeRuntimeAdmissionSent = true;
        }
      }
      const bytes = ownedWorkerBytes(reply.value);
      port.postMessage({ ...reply, value: bytes }, [bytes.buffer]);
    } else {
      port.postMessage(reply, []);
    }
    if (loadedModules) {
      scheduleOpenClawCompileCacheFlush();
    }
    if (complete) {
      scheduleWorkerIdleGc();
    }
  }

  port.on("message", (request: SqliteWorkerRequest) => {
    cancelWorkerIdleGc();
    const run = () =>
      withSqliteReaderOwner(
        { operation: request.type, ownerKind: "worker", actorId: request.actor },
        () => receive(request),
      );
    void (endpoint?.trackActiveWork ? endpoint.trackActiveWork(run) : run());
  });
}

if (!isSharedWorkerHostIsolate()) {
  startHostedWorker();
}
