import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { MessagePort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import type { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { OptionalSessionPeerCapacityError } from "../infra/sqlite-worker-error.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import {
  bindSqliteWorkerExecutionAuthority,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerAdmissionRequest,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  canOpenPostgresSessionPeer,
  isSqliteWorkerStoreAvailable,
  openAgentDatabaseSqliteWorkerStore,
  runSqliteWorkerStoreOperation,
} from "../infra/sqlite-worker-store.js";
import { recordWorkerMessage } from "../infra/worker-message-metrics.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  AgentDatabaseExecutionAdmissionClosedError,
  AgentDatabaseSchemaAdmissionChangedError,
} from "./agent-database-admission-error.js";
import { captureAgentDatabasePreparationJournal } from "./agent-database-admission.js";
import { captureAgentDeletionCleanupAdmission } from "./agent-deletion-cleanup-admission.js";
import type { StoppedPreparingPeer } from "./openclaw-agent-db-lease-rows.js";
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
import type {
  AgentDatabaseRequestExecutionSource,
  PostgresSessionLane,
} from "./openclaw-agent-execution-admission-contract.js";
import { AgentDatabaseExecutionLifetime } from "./openclaw-agent-execution-authority.js";
import {
  cleanupRetiredAgentDatabaseLease,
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
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

type PeerSlot = {
  generation?: AgentDatabaseNativeGeneration;
  request?: SessionPeerRequest;
  claims: number;
  lost?: true;
  reclaiming?: Promise<void>;
};

type SessionPeerRequest = {
  stop: boolean;
  store: Store;
  declined?: OptionalSessionPeerCapacityError;
  preparingPrimary(peerLeaseId: string): StoppedPreparingPeer;
  retireIdle: () => Promise<void> | undefined;
};

export function createAgentDatabaseNativeGeneration(
  agentId: string,
  pathname: string,
  context: OpenClawStateWorkerContext,
  processOwner: ReturnType<typeof captureGatewayStateOwner>,
  logicalLifetime: Int32Array<SharedArrayBuffer>,
  assertLogicalCurrent: () => void,
  assertCleanupOwned: () => void,
  expectedIdentity: AgentDatabaseExecutionFileIdentity | undefined,
  acceptFileIdentity: (identity: AgentDatabaseExecutionFileIdentity) => void,
  onTerminal: (reason: Error) => void,
  creatingIdentity?: DatabasePathIdentity,
  creationClaim?: AgentDatabaseFileExecutionOpen["creationClaim"],
  purpose?: "startup" | "shutdown-checkpoint",
  initialIdentity?: DatabasePathIdentity,
  peerParent?: SessionPeerRequest,
): AgentDatabaseNativeGeneration {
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
  const session: PeerSlot = { claims: 0 };
  const cancellation: PeerSlot = { claims: 0 };
  let primaryTail: Promise<void> | undefined;
  const primaryTurns = new WeakMap<
    PostgresSessionLane,
    { before?: Promise<void>; release(): void }
  >();
  const holdPrimary = (lane: PostgresSessionLane) => {
    const held = primaryTurns.get(lane);
    if (held) {
      return held;
    }
    const before = primaryTail;
    const released = createDeferredCore();
    const until = before ? before.then(() => released.promise) : released.promise;
    primaryTail = until;
    const turn = { before, release: released.resolve };
    primaryTurns.set(lane, turn);
    void until.then(() => {
      if (primaryTail === until) {
        primaryTail = undefined;
      }
    });
    return turn;
  };
  let reclaimedIncomplete: AgentDatabaseExecutionFileIdentity | undefined;
  const pendingTurns = new Set<Promise<unknown>>();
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
    if (lease && !peerParent) {
      invalidateOpenClawAgentDatabaseValidation(validationSource, "execution retirement");
    }
    if (peerParent || preparationPublished) {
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
              sessionPeerOf: peerParent?.store,
              stopPeer: peerParent?.stop,
              retireIdle: peerParent?.retireIdle,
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
          if (
            peerParent &&
            error instanceof OptionalSessionPeerCapacityError &&
            !openedStore &&
            !nativeIdentity &&
            !lease &&
            OptionalSessionPeerCapacityError.matchesStopped(error, nativeStopped)
          ) {
            peerParent.declined = error;
            throw error;
          }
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
            if (peerParent && !preparationPublished && nativeLossReason && nativeStopped) {
              const receipt = lease;
              try {
                await nativeStopped;
                const stoppedPeer = peerParent.preparingPrimary(receipt.leaseId);
                await cleanupRetiredAgentDatabaseLease({
                  context,
                  stopped: nativeStopped,
                  lease: receipt,
                  readOpenRefused,
                  stoppedPeer,
                  assertOwned: () => {
                    peerParent.preparingPrimary(receipt.leaseId);
                  },
                });
                lease = undefined;
              } catch (cleanupError) {
                invalidateOpenClawAgentDatabaseValidation(validationSource, "execution cleanup");
                throw new AggregateError(
                  [error, cleanupError],
                  "Optional peer preparation and cleanup failed",
                  { cause: cleanupError },
                );
              }
            }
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
    // A generation opened against an absent path cannot lend that creation
    // authority to a peer. On a later turn its published file is an existing
    // target: the peer opens only that exact physical identity via the primary.
    const publishedCreatedFile =
      creatingIdentity?.key.startsWith("path:") &&
      preparationPublished &&
      nativeIdentity?.nativeLocation === creatingIdentity.canonicalPath;
    const lane = source.sessionWrite?.lane;
    lane?.assertCurrent();
    let primary = lane && primaryTurns.get(lane);
    const waitForPrimary = async (before: Promise<void>) => {
      await racePromiseWithAbortSignal(before, signal, (aborted) => aborted.reason);
      lane?.assertCurrent();
      assertOperationCurrent();
    };
    if (primary?.before) {
      await waitForPrimary(primary.before);
    }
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
    lane?.assertCurrent();
    const stop = lane?.index === 2;
    const slot = stop ? cancellation : session;
    if (
      !peerParent &&
      !slot.lost &&
      !slot.reclaiming &&
      !(stop && primary) &&
      source.sessionWrite &&
      (createIfMissing || (stop && source.sessionWrite.kind === "terminal-cancellation")) &&
      nativeIdentity &&
      !purpose &&
      (!creatingIdentity || publishedCreatedFile) &&
      !creationClaim &&
      (slot.generation || stop || canOpenPostgresSessionPeer(preparedStore, stop))
    ) {
      if (!slot.generation) {
        const primaryIdentity = nativeIdentity;
        const primaryLease = lease;
        const primaryValidation = getOpenClawAgentDatabaseValidationForTransfer(validationSource);
        const request: SessionPeerRequest = {
          store: preparedStore,
          stop: slot === cancellation,
          preparingPrimary(peerLeaseId) {
            assertCurrent();
            context.admission.assertCurrent();
            processOwner?.assertCurrent();
            const current = getOpenClawAgentDatabaseValidationForTransfer(validationSource);
            if (
              !slot.lost ||
              slot.request !== request ||
              !slot.claims ||
              slot.reclaiming ||
              closing ||
              !preparationPublished ||
              openedStore !== preparedStore ||
              nativeIdentity !== primaryIdentity ||
              !primaryLease ||
              lease !== primaryLease ||
              primaryLease.leaseId === peerLeaseId ||
              !primaryValidation ||
              current?.receiptId !== primaryValidation.receiptId ||
              !current.schema?.postgres ||
              Atomics.load(new Int32Array(current.schema.valid), 0) !== 1 ||
              current.identity !== primaryIdentity.physicalIdentity ||
              current.birthtime !== primaryIdentity.birthtime
            ) {
              throw new Error("Optional peer cleanup lost its admitted primary generation");
            }
            return {
              kind: "stopped-preparing-postgres-peer",
              peerLeaseId,
              primary: primaryLease,
              physicalIdentity: current.identity,
              birthtime: current.birthtime,
            };
          },
          retireIdle: () => {
            const peer = slot.generation;
            if (
              slot.request !== request ||
              !lifetime.open ||
              slot.reclaiming ||
              slot.claims ||
              slot.lost ||
              !peer?.isPrepared()
            ) {
              return undefined;
            }
            slot.reclaiming = peer
              .close((incomplete) => {
                reclaimedIncomplete ??= incomplete;
              })
              .then(() => {
                slot.generation = undefined;
                slot.request = undefined;
              })
              .finally(() => {
                slot.reclaiming = undefined;
              });
            return slot.reclaiming;
          },
        };
        slot.request = request;
        slot.generation = createAgentDatabaseNativeGeneration(
          agentId,
          pathname,
          context,
          processOwner,
          logicalLifetime,
          assertCurrent,
          () => {
            if (slot.reclaiming && slot.request === request && lifetime.open) {
              assertCurrent();
            } else {
              assertCleanupOwned();
            }
          },
          nativeIdentity,
          acceptFileIdentity,
          () => {
            slot.lost = true;
          },
          undefined,
          undefined,
          undefined,
          initialIdentity,
          slot.request,
        );
      }
      if (!slot.generation.isPrepared()) {
        const request = slot.request;
        const prepare = slot.generation
          .run(source, async () => undefined, assertCallerCurrent, false, signal)
          .then(() => {});
        slot.claims++;
        pendingTurns.add(prepare);
        try {
          await prepare;
        } catch (error) {
          if (!(error instanceof OptionalSessionPeerCapacityError) || error !== request?.declined) {
            throw error;
          }
          assertOperationCurrent();
          if (slot.request === request) {
            slot.generation = undefined;
            slot.request = undefined;
          }
          if (stop && lane) {
            primary = holdPrimary(lane);
            if (primary.before) {
              await waitForPrimary(primary.before);
            }
          }
        } finally {
          pendingTurns.delete(prepare);
          slot.claims--;
        }
      }
    }
    if (!primary && (lane?.index === 1 || stop) && !peerParent && !createIfMissing) {
      const peer = slot.generation;
      if (!peer?.isPrepared()) {
        throw new Error("Prepared session writer peer is unavailable");
      }
      const task = peer.run(source, operation, assertCallerCurrent, false, signal);
      pendingTurns.add(task);
      try {
        return await task;
      } finally {
        pendingTurns.delete(task);
      }
    }
    const task = runSqliteWorkerStoreOperation(
      preparedStore,
      operation,
      undefined,
      assertOperationCurrent,
      admission(source, undefined, assertCallerCurrent),
    );
    if (!lane) {
      return task;
    }
    pendingTurns.add(task);
    try {
      return await task;
    } finally {
      pendingTurns.delete(task);
    }
  }
  return {
    reserveSessionLane() {
      assertCurrent();
      if (
        closing ||
        purpose ||
        creationClaim ||
        !preparationPublished ||
        !nativeIdentity ||
        (creatingIdentity &&
          (!creatingIdentity.key.startsWith("path:") ||
            creatingIdentity.canonicalPath !== nativeIdentity.nativeLocation))
      ) {
        return undefined;
      }
      const canUsePeer =
        !session.lost && !session.reclaiming && session.generation?.isPrepared() === true;
      let reserved: PeerSlot | undefined = canUsePeer ? session : undefined;
      if (reserved) {
        reserved.claims++;
      }
      const releasePeerClaim = () => {
        if (reserved) {
          reserved.claims--;
          reserved = undefined;
        }
      };
      const canUseStopPeer = () =>
        !cancellation.lost &&
        !cancellation.reclaiming &&
        openedStore !== undefined &&
        (cancellation.generation?.isPrepared() === true ||
          canOpenPostgresSessionPeer(openedStore, true));
      let stopOffered = false;
      let index: 0 | 1 | 2 | undefined;
      let held = true;
      const current = () => {
        if (!held) {
          throw new Error("Session writer lane is no longer held");
        }
        assertCurrent();
      };
      const lane: PostgresSessionLane = {
        canUsePeer,
        get canUseStopPeer() {
          const available = canUseStopPeer();
          stopOffered ||= available;
          return available;
        },
        get index() {
          return index;
        },
        acquire(selected) {
          current();
          if (selected === 1 && !canUsePeer) {
            throw new Error("Session writer peer was not admitted");
          }
          if (index !== undefined) {
            throw new Error("Session writer lane is already held");
          }
          index = selected;
          if (selected === 0 || (selected === 1 && session.lost)) {
            holdPrimary(lane);
          }
          if (index !== 1) {
            releasePeerClaim();
          }
          if (selected === 2) {
            if (!canUseStopPeer()) {
              if (!stopOffered) {
                throw new Error("Stop writer peer was not admitted");
              }
              holdPrimary(lane);
              return;
            }
            reserved = cancellation;
            reserved.claims++;
          }
        },
        assertCurrent: current,
        release() {
          held = false;
          primaryTurns.get(lane)?.release();
          releasePeerClaim();
        },
      };
      return lane;
    },
    failure: () =>
      openingFailure ??
      (session.lost || session.reclaiming ? undefined : session.generation?.failure()) ??
      (cancellation.lost || cancellation.reclaiming
        ? undefined
        : cancellation.generation?.failure()) ??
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
      const closePrimary = () =>
        closeAgentDatabaseNativeGeneration({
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
        });
      const closeLanes = async () => {
        await Promise.allSettled(pendingTurns);
        let peerIncomplete: AgentDatabaseExecutionFileIdentity | undefined;
        const errors: unknown[] = [];
        for (const peer of [cancellation, session]) {
          try {
            await peer.generation?.close((identity) => {
              peerIncomplete ??= identity;
            });
          } catch (error) {
            errors.push(error);
          }
        }
        let primaryIncomplete: AgentDatabaseExecutionFileIdentity | undefined;
        try {
          primaryIncomplete = await closePrimary();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length) {
          throw new AggregateError(errors, "Agent writer generation did not retire", {
            cause: errors.at(-1),
          });
        }
        return primaryIncomplete ?? peerIncomplete;
      };
      closing ??= (session.generation || cancellation.generation ? closeLanes() : closePrimary())
        .then((incomplete) => onClose?.(incomplete ?? reclaimedIncomplete))
        .catch((error: unknown) => {
          onClose?.();
          closing = undefined;
          throw error;
        });
      return closing;
    },
  };
}
