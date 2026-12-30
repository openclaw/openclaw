import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { MessagePort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import {
  bindSqliteWorkerExecutionAuthority,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerAdmissionRequest,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  isSqliteWorkerStoreAvailable,
  openAgentDatabaseSqliteWorkerStore,
  runSqliteWorkerStoreOperation,
} from "../infra/sqlite-worker-store.js";
import { recordWorkerMessage } from "../infra/worker-message-metrics.js";
import {
  AgentDatabaseExecutionAdmissionClosedError,
  AgentDatabaseSchemaAdmissionChangedError,
} from "./agent-database-admission-error.js";
import { captureAgentDatabasePreparationJournal } from "./agent-database-admission.js";
import { captureAgentDeletionCleanupAdmission } from "./agent-deletion-cleanup-admission.js";
import type { OpenClawAgentDatabaseWorkerLeaseReceipt } from "./openclaw-agent-db-lease.js";
import {
  captureOpenClawAgentDatabaseRegistration,
  settleAgentRegistration,
  type AgentDatabaseRegistration,
} from "./openclaw-agent-db-registry-listing.js";
import {
  captureOpenClawAgentDatabaseAdmissionPublication,
  getOpenClawAgentDatabaseValidationForTransfer,
  hasRevokedOpenClawAgentDatabaseValidation,
  invalidateOpenClawAgentDatabaseValidation,
  retireReplacedAgentValidation,
} from "./openclaw-agent-db-validation-cache.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import { AgentDatabaseExecutionLifetime } from "./openclaw-agent-execution-authority.js";
import {
  closeAgentDatabaseNativeGeneration,
  readAgentDatabaseClosedReceipt,
} from "./openclaw-agent-execution-cleanup.js";
import type {
  AgentDatabaseFileExecutionIdentity,
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseFileExecutionOpen,
  AgentDatabaseExecutionScope,
  AgentDatabaseNativeGeneration,
  AgentDatabaseNativeStore as Store,
  AgentDatabaseOperations,
} from "./openclaw-agent-execution-contract.js";
import {
  createSharedAgentDatabasePreparation,
  receiveAgentDatabaseSharedOwnerReceipt,
} from "./openclaw-agent-execution-preparation.js";
import { agentDatabaseWriteAdmissionState } from "./openclaw-agent-write-admission-state.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

type WriterArgs = [
  agentId: string,
  pathname: string,
  context: OpenClawStateWorkerContext,
  processOwner: ReturnType<typeof captureGatewayStateOwner>,
  logicalLifetime: Int32Array<SharedArrayBuffer>,
  assertLogicalCurrent: () => void,
  assertCleanupOwned: (failedWriter?: AgentDatabaseNativeGeneration) => void,
  originalExpectedIdentity: AgentDatabaseExecutionFileIdentity | undefined,
  acceptFileIdentity: (identity: AgentDatabaseExecutionFileIdentity) => void,
  onTerminal: (reason: Error) => void,
  originalCreatingIdentity?: DatabasePathIdentity,
  creationClaim?: AgentDatabaseFileExecutionOpen["creationClaim"],
  purpose?: "startup" | "shutdown-checkpoint",
  initialIdentity?: DatabasePathIdentity,
  acceptedIdentity?: () => AgentDatabaseExecutionFileIdentity | undefined,
];

export function createAgentDatabaseNativeGeneration(
  ...args: WriterArgs
): AgentDatabaseNativeGeneration {
  if (!getDatabaseEngineInput("agent")) {
    return createWriter(undefined, args);
  }
  const writers = new Map<number, AgentDatabaseNativeGeneration>();
  const assertCleanupOwned = args[6];
  const onTerminal = args[9];
  const hasPeer = (index: number) =>
    [...writers].some(([key, writer]) => key !== index && !writer.failure());
  let creator: AgentDatabaseNativeGeneration | undefined;
  function current(index = currentWriterIndex()) {
    const existing = writers.get(index);
    if (existing) {
      return existing;
    }
    const local: WriterArgs = [...args];
    local[6] = () => assertCleanupOwned(writer);
    local[9] = (error) => {
      if (!hasPeer(index)) {
        onTerminal(error);
      } else if (writers.get(index) === writer) {
        void retireWriter(index).catch(() => {});
      }
    };
    const writer = createWriter(index, local, writers);
    writers.set(index, writer);
    return writer;
  }
  const retiring = new Set<AgentDatabaseNativeGeneration>();
  const retireWriter = async (index = currentWriterIndex()) => {
    const writer = writers.get(index);
    if (!writer) {
      return;
    }
    retiring.add(writer);
    try {
      await writer.close();
      if (writers.get(index) === writer) {
        writers.delete(index);
      }
    } finally {
      retiring.delete(writer);
    }
  };
  const pendingStorePreparation = (): Promise<void> | undefined => {
    for (const writer of writers.values()) {
      if (!retiring.has(writer) && !writer.failure() && writer.isPrepared()) {
        return undefined;
      }
    }
    const pending = [...writers.values()]
      .map((writer) => writer.getPendingPreparation())
      .filter((opening) => opening !== undefined);
    return pending.length ? Promise.race(pending).then(pendingStorePreparation) : undefined;
  };
  return {
    ownsRetiringWriter: (writer) => retiring.has(writer) && [...writers.values()].includes(writer),
    retireWriter,
    existingWriter: (index = currentWriterIndex()) => writers.get(index),
    failure() {
      const index = currentWriterIndex();
      return hasPeer(index) ? undefined : writers.get(index)?.failure();
    },
    isPrepared() {
      const writer = writers.get(currentWriterIndex());
      return writer !== undefined && !writer.failure() && writer.isPrepared();
    },
    getPendingNativeOpen: () =>
      creator?.getPendingNativeOpen() ?? writers.get(currentWriterIndex())?.getPendingNativeOpen(),
    getPendingPreparation: pendingStorePreparation,
    captureClaim(assertBorrowed, previous) {
      if (previous?.postgresWriter === undefined) {
        return current().captureClaim(assertBorrowed);
      }
      previous.assertCurrent();
      const claim = writers.get(previous.postgresWriter)?.captureClaim(assertBorrowed);
      if (!claim || claim.incarnation !== previous.incarnation) {
        throw new Error("Agent database generation changed during read admission");
      }
      return claim;
    },
    async run(source, operation, check, create, signal) {
      const index = currentWriterIndex();
      if (writers.get(index)?.failure()) {
        await retireWriter();
      }
      while (args[12] !== "shutdown-checkpoint" && !args[7] && !args[14]?.()) {
        const pending = creator?.getPendingPreparation();
        if (pending) {
          await racePromiseWithAbortSignal(pending, signal, (aborted) => aborted.reason);
          continue;
        }
        const opening = current(index);
        creator = opening;
        try {
          return await opening.run(source, operation, check, create, signal);
        } finally {
          if (creator === opening) {
            creator = undefined;
          }
        }
      }
      return current(index).run(source, operation, check, create, signal);
    },
    async close(onClose) {
      let incomplete: AgentDatabaseExecutionFileIdentity | undefined;
      const results = await Promise.allSettled(
        [...writers.values()].map((writer) =>
          writer.close((identity) => {
            incomplete ??= identity;
          }),
        ),
      );
      onClose?.(incomplete);
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) {
        throw new AggregateError(errors, "Agent PostgreSQL writer shutdown failed");
      }
    },
  };
}

function currentWriterIndex() {
  const held = agentDatabaseWriteAdmissionState.writer.getStore();
  return held?.active ? held.index : 0;
}

function createWriter(
  postgresWriter: number | undefined,
  [
    agentId,
    pathname,
    context,
    processOwner,
    logicalLifetime,
    assertLogicalCurrent,
    assertCleanupOwned,
    originalExpectedIdentity,
    acceptFileIdentity,
    onTerminal,
    originalCreatingIdentity,
    creationClaim,
    purpose,
    initialIdentity,
    acceptedIdentity,
  ]: WriterArgs,
  postgresStore?: object,
): AgentDatabaseNativeGeneration {
  const accepted = postgresWriter === undefined ? undefined : acceptedIdentity?.();
  const expectedIdentity = originalExpectedIdentity ?? accepted;
  const creatingIdentity = accepted ? undefined : originalCreatingIdentity;
  const inPreparation = AsyncLocalStorage.snapshot();
  const startupPreparation = purpose === "startup";
  const validationSource = { agentId, path: pathname, canonicalPath: pathname };
  const startupSignal = startupPreparation ? resolveSqliteInspectionSignal() : undefined;
  const startupCancellation = startupSignal
    ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    : undefined;
  const cancelStartup = () => {
    if (startupCancellation) {
      Atomics.store(startupCancellation, 0, 1);
      Atomics.notify(startupCancellation, 0);
    }
  };
  const startupAbort = startupSignal && addAbortListener(startupSignal, cancelStartup);
  const input: AgentDatabaseFileExecutionOpen = {
    leaseId: randomUUID(),
    ...(postgresWriter === undefined ? {} : { postgresWriter }),
    agentId,
    databasePath: pathname,
    stateDatabasePath: context.admission.databasePath,
    environment: context.environment,
    ...(expectedIdentity ? { expectedIdentity } : {}),
    ...(purpose === "shutdown-checkpoint" ? { shutdownCheckpoint: true } : {}),
    ...(creatingIdentity ? { creatingIdentity } : {}),
    ...(creationClaim ? { creationClaim } : {}),
  };
  const lifetime = new AgentDatabaseExecutionLifetime();
  let opening: Promise<Store | undefined> | undefined;
  let openedStore: Store | undefined;
  let openingFailure: "open-refused" | "native" | undefined;
  let closedOpeningRefusal: Error | undefined;
  let openingAdmission:
    | {
        admission: ReturnType<SqliteWorkerAdmissionFactory>["admission"];
        settled: Parameters<SqliteWorkerAdmissionFactory>[0]["settled"];
      }
    | undefined;
  let closing: Promise<void> | undefined;
  let nativeIdentity: AgentDatabaseFileExecutionIdentity | undefined;
  let nativeStopped: Promise<void> | undefined;
  let readCloseReceipt: (() => Parameters<typeof readAgentDatabaseClosedReceipt>[0]) | undefined;
  let readOpenRefused: (() => boolean) | undefined;
  let lease: OpenClawAgentDatabaseWorkerLeaseReceipt | undefined;
  let preparationPublished = false;
  let nativeLossReason: Error | undefined;
  const sharedPreparation = createSharedAgentDatabasePreparation(() => assertCurrent());

  const onNativeStopped: NonNullable<
    Parameters<typeof openAgentDatabaseSqliteWorkerStore>[1]["onNativeStopped"]
  > = (stopped, readReceipt, readRefused) => {
    nativeStopped = stopped;
    readCloseReceipt = readReceipt;
    readOpenRefused = readRefused;
  };

  const onNativeLost = (reason: Error) => {
    nativeLossReason ??= reason;
    lifetime.retire();
    if (lease) {
      invalidateOpenClawAgentDatabaseValidation(validationSource, "execution retirement");
    }
    if (preparationPublished) {
      onTerminal(reason);
    }
  };
  const assertCurrent = () => {
    assertLogicalCurrent();
    if (openedStore && !isSqliteWorkerStoreAvailable(openedStore)) {
      throw (
        nativeLossReason ??
        new SqliteWorkerError("Database unavailable. Check history, then retry.", "unavailable")
      );
    }
    if (!lifetime.open) {
      throw new Error("Agent native generation is retiring");
    }
  };
  const admission =
    (
      source: AgentDatabaseRequestExecutionSource,
      registration?: AgentDatabaseRegistration,
      assertCallerCurrent?: (identity?: AgentDatabaseExecutionFileIdentity) => void,
    ): SqliteWorkerAdmissionFactory =>
    (operation) => {
      let receiveValidation = registration
        ? captureOpenClawAgentDatabaseAdmissionPublication(validationSource)
        : undefined;
      if (registration) {
        registration.nativeSettlement = operation.settled;
      }
      const assertPreparationJournal = captureAgentDatabasePreparationJournal(agentId, {
        env: context.environment,
      });
      const nativeLocations = [
        pathname,
        ...(nativeIdentity ? [nativeIdentity.nativeLocation] : []),
        context.admission.databasePath,
        context.admission.identity.canonicalPath,
      ];
      const assertSourceCurrent = (identity?: AgentDatabaseFileExecutionIdentity) => {
        source.assertCurrent();
        assertCurrent();
        assertCallerCurrent?.(identity);
      };
      const cleanup = captureAgentDeletionCleanupAdmission(
        { agentId, path: pathname, env: context.environment },
        operation,
        assertSourceCurrent,
      );
      const observeNative = (request: SqliteWorkerAdmissionRequest): void => {
        const facts = request.facts;
        if (
          request.stage === "prepare" &&
          isRecord(facts) &&
          facts.kind === "agent-registration-committed"
        ) {
          const received = facts.registration;
          if (!registration || !lease || !isRecord(received)) {
            throw new Error("Agent registration commit differs from its admitted native owner");
          }
          registration.recordCommitted({
            agentId: input.agentId,
            agentPath: pathname,
            stateDatabasePath: lease.sharedStatePath,
            stateDatabaseIdentity: lease.sharedStateIdentity,
          });
        }
      };
      const authorizeNative = (
        request: SqliteWorkerAdmissionRequest,
      ): AgentDatabaseFileExecutionIdentity | undefined => {
        const facts = request.facts;
        if (cleanup?.authorize(request)) {
          return undefined;
        }
        assertCurrent();
        cleanup?.assertCurrent();
        if (!nativeIdentity || creatingIdentity) {
          assertCallerCurrent?.();
        }
        if (
          request.stage === "prepare" &&
          isRecord(facts) &&
          facts.kind === "agent-registration-start"
        ) {
          assertSourceCurrent();
          if (!registration || !lease) {
            throw new Error("Agent registration start differs from its admitted native owner");
          }
          registration.begin();
          return undefined;
        }
        if (request.stage === "prepare" && isRecord(facts) && facts.kind === "shared-owner") {
          if (!(facts.validationPort instanceof MessagePort)) {
            throw new Error("Agent worker lost its validation handoff port");
          }
          try {
            assertSourceCurrent();
            lease = receiveAgentDatabaseSharedOwnerReceipt(
              facts,
              context.admission,
              input.leaseId,
              validationSource,
            );
            receiveValidation = captureOpenClawAgentDatabaseAdmissionPublication(validationSource);
            const preparation = {
              integrityRevoked: hasRevokedOpenClawAgentDatabaseValidation(validationSource),
              validation: getOpenClawAgentDatabaseValidationForTransfer(validationSource),
            };
            facts.validationPort.postMessage(preparation, []);
            recordWorkerMessage("admission", "to_worker");
          } finally {
            facts.validationPort.close();
          }
          return undefined;
        }
        if (
          request.stage === "prepare" &&
          isRecord(facts) &&
          (facts.kind === "agent-open-resume" || facts.kind === "agent-validation-start")
        ) {
          assertSourceCurrent();
          if (!lease) {
            throw new Error("Agent open notice differs from its captured native lease");
          }
          if (facts.kind === "agent-validation-start") {
            receiveValidation = captureOpenClawAgentDatabaseAdmissionPublication(validationSource);
          }
          return undefined;
        }
        if (request.stage !== "open") {
          const received = isRecord(facts) ? facts.identity : undefined;
          if (
            !isRecord(received) ||
            received.kind !== "file" ||
            typeof received.physicalIdentity !== "string" ||
            typeof received.birthtime !== "string" ||
            typeof received.incarnation !== "string" ||
            typeof received.nativeLocation !== "string" ||
            (nativeIdentity && !isDeepStrictEqual(received, nativeIdentity))
          ) {
            throw new Error("Agent database operation belongs to another native owner");
          }
          const receivedIdentity: AgentDatabaseFileExecutionIdentity =
            nativeIdentity ??
            Object.freeze({
              kind: "file",
              physicalIdentity: received.physicalIdentity,
              birthtime: received.birthtime,
              incarnation: received.incarnation,
              nativeLocation: received.nativeLocation,
            });
          if (
            expectedIdentity &&
            (receivedIdentity.physicalIdentity !== expectedIdentity.physicalIdentity ||
              (expectedIdentity.birthtime !== undefined &&
                receivedIdentity.birthtime !== expectedIdentity.birthtime))
          ) {
            throw new Error("Agent database operation differs from its expected physical file");
          }
          acceptFileIdentity({
            kind: "file",
            physicalIdentity: receivedIdentity.physicalIdentity,
            birthtime: receivedIdentity.birthtime,
            nativeLocation: receivedIdentity.nativeLocation,
          });
          assertPreparationJournal?.(
            isRecord(facts) ? facts.agentDeletionJournalPresent : undefined,
          );
          nativeIdentity ??= receivedIdentity;
          return nativeIdentity;
        }
        return undefined;
      };
      const captured = source.createAdmission({
        attachment: {
          kind: "agent-execution",
          readCustody: source.readCustody,
          workspaceEvidence: source.workspaceEvidence,
          startupJournal: assertPreparationJournal !== undefined,
          ...(startupCancellation ? { startupCancellation } : {}),
          ...(cleanup ? { deletion: cleanup.guard } : {}),
        },
        nativeLocations,
        assertCurrent,
        authorize(request) {
          if (
            request.stage === "prepare" &&
            isRecord(request.facts) &&
            request.facts.kind === "agent-registration-committed"
          ) {
            return;
          }
          const identity = authorizeNative(request);
          if (request.stage === "open" && registration) {
            assertSourceCurrent();
            const creating =
              !nativeIdentity &&
              !expectedIdentity &&
              isRecord(request.facts) &&
              request.facts.creating === true;
            if (creating) {
              if (!lease && getOpenClawAgentDatabaseValidationForTransfer(validationSource)) {
                invalidateOpenClawAgentDatabaseValidation(
                  validationSource,
                  "a missing database file",
                );
              }
              registration.begin();
            }
          }
          if (
            request.stage === "prepare" &&
            identity &&
            receiveValidation &&
            isRecord(request.facts) &&
            request.facts.validation !== undefined
          ) {
            assertSourceCurrent(identity);
            receiveValidation(identity.physicalIdentity, request.facts.validation);
            receiveValidation = undefined;
          }
          assertSourceCurrent(identity);
        },
      })(operation);
      if (preparationPublished && nativeIdentity && !creatingIdentity && !registration) {
        bindSqliteWorkerExecutionAuthority(captured.admission, {
          logical: logicalLifetime,
          native: lifetime.state,
          physicalIdentity: nativeIdentity.physicalIdentity,
          incarnation: nativeIdentity.incarnation,
          ...(nativeIdentity.birthtime !== undefined
            ? { birthtime: nativeIdentity.birthtime }
            : {}),
        });
      }
      if (postgresWriter !== undefined) {
        captured.admission.onPostgresWait =
          agentDatabaseWriteAdmissionState.writer.getStore()?.onPostgresWait;
      }
      captured.admission.observeRequests(observeNative);
      return captured;
    };
  const captureOpeningAdmission: typeof admission =
    (...args) =>
    (operation) => {
      const captured = admission(...args)(operation);
      openingAdmission = { admission: captured.admission, settled: operation.settled };
      return captured;
    };
  const captureRegistration = (source: AgentDatabaseRequestExecutionSource) => {
    const file = nativeIdentity ?? expectedIdentity;
    return captureOpenClawAgentDatabaseRegistration({
      agentId,
      agentPath: pathname,
      capturedIdentity: file
        ? {
            key: `file:${file.physicalIdentity}`,
            canonicalPath: file.nativeLocation,
            birthtime: file.birthtime,
          }
        : (creatingIdentity ?? initialIdentity),
      admission: context.admission,
      assertPublicationCurrent: context.assertPublicationCurrent,
      onRegistryChange: source.onRegistryChange,
    });
  };
  const open = (
    source: AgentDatabaseRequestExecutionSource,
    assertCallerCurrent?: (identity?: AgentDatabaseExecutionFileIdentity) => void,
    createIfMissing = false,
    signal?: AbortSignal,
  ): Promise<Store | undefined> => {
    assertCurrent();
    source.assertCurrent();
    assertCallerCurrent?.();
    if (!opening) {
      const finishPreparation = sharedPreparation.retain();
      const finishNativeOpen = sharedPreparation.beginNativeOpen();
      opening = (async () => {
        retireReplacedAgentValidation(agentId, pathname, expectedIdentity);
        const preparingShared = expectedIdentity !== undefined;
        const registration =
          createIfMissing || preparingShared
            ? captureRegistration(preparingShared ? sharedPreparation.source : source)
            : undefined;
        const openStore = async () => {
          const assertOpening = () => {
            assertCurrent();
            source.assertCurrent();
            assertCallerCurrent?.();
            signal?.throwIfAborted();
          };
          openedStore = await openAgentDatabaseSqliteWorkerStore<AgentDatabaseOperations>(
            {
              moduleUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.agentDatabaseExecution),
              databasePath: pathname,
              input,
              existingOnly: preparingShared || !createIfMissing,
            },
            {
              startupPreparation,
              postgresWriter,
              postgresStore,
              stateContext: context,
              stateDatabasePath: context.admission.databasePath,
              assertCurrent: preparingShared ? assertCurrent : assertOpening,
              signal: preparingShared ? undefined : signal,
              createAdmission: captureOpeningAdmission(
                preparingShared ? sharedPreparation.source : source,
                registration,
                preparingShared ? undefined : assertCallerCurrent,
              ),
              onNativeStopped,
              onNativeLost,
            },
          );
          const store = openedStore;
          finishNativeOpen();
          if (store && preparingShared && !nativeIdentity) {
            await inPreparation(() =>
              runSqliteWorkerStoreOperation(
                store,
                (scope) => scope.execute({ type: "database.prepareWrite", input: undefined }),
                undefined,
                assertCurrent,
                captureOpeningAdmission(sharedPreparation.source, registration),
              ),
            );
          }
          return openedStore;
        };
        const store = registration
          ? await settleAgentRegistration(registration, openStore)
          : await openStore();
        if (!store) {
          return undefined;
        }
        try {
          assertCurrent();
          preparationPublished ||= nativeIdentity !== undefined;
          return store;
        } catch (error) {
          try {
            await store.close();
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Agent open and cleanup failed", {
              cause: cleanupError,
            });
          }
          if (error instanceof AgentDatabaseExecutionAdmissionClosedError) {
            closedOpeningRefusal = error;
          }
          throw error;
        }
      })()
        .catch(async (error: unknown) => {
          openingFailure =
            error instanceof AgentDatabaseSchemaAdmissionChangedError ||
            (closedOpeningRefusal !== undefined && error === closedOpeningRefusal)
              ? "open-refused"
              : "native";
          if (openingAdmission) {
            const { admission: captured, settled } = openingAdmission;
            const outcome = await settled;
            if (
              captured.failure !== undefined &&
              captured.failureSource !== "protocol" &&
              error === captured.failure &&
              outcome.kind !== "unknown" &&
              !captured.committed &&
              captured.cleanupFailures.length === 0
            ) {
              openingFailure = "open-refused";
            }
          }
          if (lease) {
            try {
              await openClawStateDatabaseCache.reconcileFailedWorkerAdmission(context.admission);
            } catch {}
          }
          throw error;
        })
        .finally(() => {
          openingAdmission = undefined;
          closedOpeningRefusal = undefined;
          finishNativeOpen();
          finishPreparation();
        });
    }
    const attempt = opening;
    return attempt.then((store) => {
      if (!store && opening === attempt) {
        opening = undefined;
      }
      if (!store && createIfMissing && !expectedIdentity) {
        return open(source, assertCallerCurrent, true, signal);
      }
      return store;
    });
  };
  async function run<T>(
    source: AgentDatabaseRequestExecutionSource,
    operation: (scope: AgentDatabaseExecutionScope) => Promise<T>,
    assertCallerCurrent?: (identity?: AgentDatabaseExecutionFileIdentity) => void,
    createIfMissing = false,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const assertOperationCurrent = () => {
      assertCurrent();
      source.assertCurrent();
      assertCallerCurrent?.();
      signal?.throwIfAborted();
    };
    const finishPreparation = preparationPublished ? undefined : sharedPreparation.retain();
    const publication = finishPreparation
      ? sharedPreparation.follow(source, assertOperationCurrent)
      : undefined;
    let preparedStore: Store;
    try {
      const store = preparationPublished
        ? openedStore
        : await racePromiseWithAbortSignal(
            open(source, assertCallerCurrent, createIfMissing, signal),
            signal,
            (aborted) => aborted.reason,
          );
      publication?.assertPublished();
      assertOperationCurrent();
      if (!store) {
        if (createIfMissing && expectedIdentity) {
          throw new Error("Captured agent database file disappeared before writable preparation");
        }
        return undefined;
      }
      const schema = createIfMissing
        ? getOpenClawAgentDatabaseValidationForTransfer(validationSource)?.schema
        : undefined;
      if (
        !nativeIdentity ||
        (createIfMissing &&
          preparationPublished &&
          (!schema || Atomics.load(new Int32Array(schema.valid), 0) !== 1))
      ) {
        const registration = captureRegistration(source);
        await settleAgentRegistration(registration, async () => {
          await runSqliteWorkerStoreOperation(
            store,
            (scope) =>
              scope.execute({ type: "database.prepareWrite", input: undefined }, { signal }),
            undefined,
            assertOperationCurrent,
            admission(source, registration, assertCallerCurrent),
          );
          assertCurrent();
          source.assertCurrent();
        });
        preparationPublished = true;
      }
      preparedStore = store;
    } finally {
      publication?.release();
      finishPreparation?.();
    }
    return runSqliteWorkerStoreOperation(
      preparedStore,
      operation,
      undefined,
      assertOperationCurrent,
      admission(source, undefined, assertCallerCurrent),
    );
  }
  return {
    failure: () =>
      openingFailure ??
      (openedStore && !isSqliteWorkerStoreAvailable(openedStore)
        ? preparationPublished
          ? "lost"
          : "native"
        : undefined),
    isPrepared() {
      assertCurrent();
      return preparationPublished;
    },
    getPendingNativeOpen: sharedPreparation.getPendingNativeOpen,
    getPendingPreparation: sharedPreparation.getPendingPreparation,
    captureClaim(assertBorrowed) {
      assertCurrent();
      const captured = nativeIdentity;
      if (!captured) {
        throw new Error("Agent database generation has not been admitted");
      }
      return {
        identity: captured.physicalIdentity,
        incarnation: captured.incarnation,
        ...(postgresWriter === undefined ? {} : { postgresWriter }),
        authority: {
          logical: logicalLifetime,
          native: lifetime.state,
          physicalIdentity: captured.physicalIdentity,
          incarnation: captured.incarnation,
          birthtime: captured.birthtime,
        },
        assertCurrent() {
          assertBorrowed();
          assertCurrent();
        },
      };
    },
    run,
    close(onClose) {
      lifetime.retire();
      cancelStartup();
      startupAbort?.[Symbol.dispose]();
      closing ??= closeAgentDatabaseNativeGeneration({
        pathname,
        context,
        processOwner,
        opening,
        readOpenedStore: () => openedStore,
        assertCleanupOwned,
        readRetirement: () => ({
          stopped: nativeStopped,
          lease,
          readOpenRefused,
          closed: readAgentDatabaseClosedReceipt(readCloseReceipt?.(), nativeIdentity, lease),
        }),
      })
        .then((incomplete) => onClose?.(incomplete))
        .catch((error: unknown) => {
          onClose?.();
          closing = undefined;
          throw error;
        });
      return closing;
    },
  };
}
