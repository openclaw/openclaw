import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { publishSqliteCommittedState } from "../../infra/sqlite-post-commit.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerOperationAdmission,
} from "../../infra/sqlite-worker-operation-admission.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createPendingPromiseTracker } from "../../shared/pending-promises.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "../../state/openclaw-state-db-async-lifecycle.js";
import {
  assertPublishedOpenClawStateDatabaseLifecycle,
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "../../state/openclaw-state-db-cache.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import type { LegacyOpenClawIdMemberRoleImport } from "../openclaw-id/member-source-role-import.js";
import type { GuestWorkerJob } from "./guest-ticket.js";
import { stagePlacementTurnClaimWorkerPublication } from "./placement-turn-authority.js";
import {
  isPreparedReservationWithinCapacity,
  preparedCapacityFromReservations,
  selectPreparedEnvironmentReservations,
} from "./prepared-environment-store.js";
import type {
  WorkerEnvironmentAttachmentRecord,
  WorkerEnvironmentSessionIdentity,
} from "./session-attachment.js";
import { isTerminalWorkerEnvironmentState } from "./state.js";
import { WorkerEnvironmentInventoryClosedError } from "./store-errors.js";
import { workerEnvironmentProjections } from "./store-projection.js";
import { readWorkerEnvironmentReceipt } from "./store-receipt.js";
import { normalizeCredentialHash, requireWorkerEnvironmentString } from "./store-validation.js";
import type { WorkerEnvironmentWorkerOperations } from "./store-worker-contract.js";
import type { WorkerEnvironmentPruneInput } from "./store-write-types.js";
import type {
  WorkerEnvironmentCommitAdmission,
  WorkerEnvironmentMutationMethods,
} from "./store.types.js";

export type {
  PreparedEnvironmentPlacementBinding,
  WorkerEnvironmentRecord,
} from "./environment-record.js";
export type { WorkerEnvironmentTransitionPatch } from "./store-write-types.js";

type Input<Method extends keyof WorkerEnvironmentMutationMethods> = Parameters<
  WorkerEnvironmentMutationMethods[Method]
>[0];
type Operations = WorkerEnvironmentWorkerOperations;

function isCommitAdmission(value: unknown): value is WorkerEnvironmentCommitAdmission {
  return (
    Array.isArray(value) &&
    value.every(
      (fact) =>
        isRecord(fact) &&
        typeof fact.environmentId === "string" &&
        typeof fact.environmentAuthority === "string" &&
        typeof fact.credentialAuthority === "string" &&
        typeof fact.transferAuthority === "string" &&
        typeof fact.attachmentAuthority === "string",
    )
  );
}

registerOpenClawStateDatabaseLifecycleListener((event) => {
  if (event.kind !== "opened" && event.kind !== "open-error") {
    workerEnvironmentProjections.invalidate(event.identity, event.path);
  }
});

export function createWorkerEnvironmentStore(
  options: { database?: OpenClawStateDatabase; now?: () => number } = {},
) {
  return createWorkerEnvironmentStoreOwner(options);
}

export async function migrateWorkerEnvironmentMemberSources(
  context: OpenClawStateWorkerContext,
  input: LegacyOpenClawIdMemberRoleImport,
  assertCurrent: () => void,
): Promise<void> {
  const store = await createWorkerEnvironmentStoreOwner({ context, assertCurrent });
  try {
    await store.importLegacyMemberSources(input, assertCurrent);
  } finally {
    await store.close();
  }
}

async function createWorkerEnvironmentStoreOwner(options: {
  database?: OpenClawStateDatabase;
  now?: () => number;
  context?: OpenClawStateWorkerContext;
  assertCurrent?: () => void;
}) {
  const inCreationScope = AsyncLocalStorage.snapshot();
  let context =
    options.context ??
    captureOpenClawStateWorkerContext(options.database ? { path: options.database.path } : {});
  const pathname = context.admission.databasePath;
  const now = options.now ?? Date.now;
  let owner = workerEnvironmentProjections.acquire(() => context.admission.identity);
  let releaseOwner = owner.retain();
  const revocationSubscriptions = new Set<() => void>();
  const operations = new Set<Promise<unknown>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  let recovering: Promise<void> | undefined;
  let versionOffset = 0;
  const assertActive = () => {
    if (closed || !owner.active) {
      throw new WorkerEnvironmentInventoryClosedError();
    }
    context.admission.assertCurrent();
    options.assertCurrent?.();
  };
  const read = <T>(operation: () => T): T => {
    assertActive();
    return operation();
  };
  async function snapshot(ids?: readonly string[]) {
    const reply = await executeExistingOpenClawStateRead(
      { path: pathname },
      { type: "workerEnvironments.snapshot", input: { ids } },
    );
    assertActive();
    if (!reply) {
      throw new Error("Worker environment inventory could not be read");
    }
    return reply.facts;
  }
  const track = createPendingPromiseTracker(operations);
  function mutate<Key extends keyof Operations>(
    type: Key,
    input: Omit<Operations[Key]["input"], "publicationIncarnation">,
    assertCurrent: () => void = () => {},
    revocationId?: string,
  ): Promise<Operations[Key]["output"]["result"]> {
    assertActive();
    if (closing) {
      throw new Error("Worker environment inventory is closing");
    }
    const captured = structuredClone({
      ...input,
      nowMs: options.now?.(),
      publicationIncarnation: owner.incarnation,
    });
    const operation = owner.enqueue(async () => {
      const token = {};
      let admission: SqliteWorkerOperationAdmission | undefined;
      let commitSequence: number | undefined;
      let committedIds: readonly string[] = [];
      let revocationPublished = false;
      let installed = false;
      const publishRevocation = () => {
        if (revocationId === undefined || revocationPublished) {
          return;
        }
        revocationPublished = true;
        owner.publishCredentialRevoked(revocationId);
      };
      const check = () =>
        owner.withAdmission(token, () => {
          assertActive();
          assertCurrent();
        });
      const install = (receipt: unknown) => {
        if (installed) {
          return;
        }
        if (!isRecord(receipt) || commitSequence === undefined) {
          throw new Error("Worker environment mutation has no commit admission");
        }
        context.admission.assertCurrent();
        const facts = readWorkerEnvironmentReceipt(
          receipt.publication,
          { identity: context.admission.identity.key, incarnation: owner.incarnation },
          committedIds,
        );
        const revision = commitSequence;
        publishSqliteCommittedState({
          installFacts() {
            owner.install(facts, revision, false);
            for (const placement of facts.placements ?? []) {
              stagePlacementTurnClaimWorkerPublication(
                context.admission.identity,
                placement,
                undefined,
                undefined,
                placement,
              ).commit();
            }
            owner.release(token);
            installed = true;
          },
          invalidate() {
            owner.close();
            installed = true;
          },
          installProjection: publishRevocation,
          notify() {
            if (receipt.changed === true) {
              sessionChanges.emit({ all: true, scope: "worker-environments" });
            }
          },
        });
      };
      check();
      try {
        return await runOpenClawStateWorkerOperation(
          context,
          async (scope) => {
            const receipt = await scope.execute({ type, input: captured });
            install(receipt);
            return receipt.result;
          },
          {
            assertCurrent: check,
            createAdmission: () => {
              admission = createSqliteWorkerOperationAdmission((request, grant) => {
                check();
                if (request.stage === "commit") {
                  if (!isCommitAdmission(request.facts)) {
                    throw new Error("Worker inventory commit lacks affected authority facts");
                  }
                  committedIds = request.facts.map((fact) => fact.environmentId);
                  owner.fence(
                    request.facts,
                    token,
                    type === "workerEnvironments.touchSessionAttachment",
                  );
                }
                if (!grant()) {
                  throw new Error("Worker environment mutation admission expired");
                }
                if (request.stage === "commit") {
                  commitSequence = owner.nextSequence();
                }
              });
              observeSqliteWorkerCommittedFacts(admission, ({ facts }) => install(facts));
              return { nativeLocations: [pathname], admission };
            },
          },
        );
      } catch (error) {
        const nativeCommit = admission?.committed;
        const settlement = admission?.settlement;
        const committedReceipt = nativeCommit ?? settlement?.committed;
        const committed = committedReceipt?.facts;
        if (!installed && committed) {
          try {
            install(committed);
          } catch {}
        }
        if (
          !installed &&
          commitSequence !== undefined &&
          !(settlement?.kind === "completed" && !committedReceipt)
        ) {
          try {
            const revision = owner.nextSequence();
            const facts = await snapshot(committedIds);
            publishSqliteCommittedState({
              installFacts() {
                owner.install(facts, revision, false);
                owner.release(token);
              },
              installProjection() {
                if (
                  revocationId &&
                  !facts.credentials.some((credential) => credential.environmentId === revocationId)
                ) {
                  publishRevocation();
                }
              },
              invalidate: () => owner.close(),
              notify: () => sessionChanges.emit({ all: true, scope: "worker-environments" }),
            });
          } catch {
            owner.close();
          }
        }
        owner.release(token);
        throw error;
      } finally {
        if (commitSequence === undefined) {
          owner.release(token);
        }
      }
    });
    return track(operation);
  }
  const retire = (retireInventory = true) =>
    (retiring ??= (async () => {
      await Promise.allSettled(operations);
      if (retireInventory) {
        owner.close();
      }
      if (releaseOwner() && !retireInventory) {
        workerEnvironmentProjections.remove(owner);
      }
    })());
  const close = () =>
    (closing ??= (async () => {
      await retire(false);
      await Promise.allSettled(recovering ? [recovering] : []);
      closed = true;
      for (const unsubscribe of revocationSubscriptions) {
        unsubscribe();
      }
      revocationSubscriptions.clear();
      unregister();
    })());
  const unregister = registerOpenClawStateDatabaseAsyncResource({
    close: async (identity) => {
      if (!identity) {
        await close();
      } else if (identity.key === context.admission.identity.key) {
        await retire();
      }
    },
  });
  try {
    if (!options.context) {
      await mutate("workerEnvironments.initialize", {});
      workerEnvironmentProjections.get(context.admission.identity);
      await owner.enqueue(async () => {
        const facts = await snapshot();
        owner.install(facts, owner.nextSequence(), false);
      });
    }
  } catch (error) {
    await close();
    throw error;
  }
  let reservationVersion = -1;
  let reservations: ReturnType<typeof selectPreparedEnvironmentReservations> = [];
  const prepared = () => {
    if (reservationVersion !== owner.version()) {
      reservations = selectPreparedEnvironmentReservations(owner.preparedRecords());
      reservationVersion = owner.version();
    }
    return reservations;
  };
  const ready = async () => {
    if (closing) {
      throw new WorkerEnvironmentInventoryClosedError();
    }
    try {
      assertActive();
    } catch (error) {
      if (
        closed ||
        closing ||
        (!(error instanceof WorkerEnvironmentInventoryClosedError) &&
          !isStateDatabaseReadAdmissionInvalidatedError(error))
      ) {
        throw error;
      }
      await (recovering ??= (async () => {
        await retire();
        if (closing) {
          throw new WorkerEnvironmentInventoryClosedError();
        }
        assertPublishedOpenClawStateDatabaseLifecycle();
        const previous = context.admission.identity;
        const next = inCreationScope(() =>
          captureOpenClawStateWorkerContext({
            path: pathname,
            env: context.initializationEnvironment,
          }),
        );
        if (
          next.admission.identity.key !== previous.key ||
          next.admission.identity.birthtime !== previous.birthtime
        ) {
          throw new Error("Worker environment inventory database identity changed", {
            cause: error,
          });
        }
        versionOffset += owner.version() + 1;
        context = next;
        owner = workerEnvironmentProjections.acquire(() => context.admission.identity);
        releaseOwner = owner.retain();
        retiring = undefined;
        reservationVersion = -1;
        try {
          await owner.enqueue(async () => {
            const facts = await inCreationScope(() => snapshot());
            owner.install(facts, owner.nextSequence(), false);
          });
          sessionChanges.emit({ all: true, scope: "worker-environments" });
        } catch (recoveryError) {
          await retire();
          throw recoveryError;
        }
      })().finally(() => {
        recovering = undefined;
      }));
    }
    await owner.ready();
    assertActive();
  };
  const store = {
    close,
    ready,
    async hasSessionAttachment(environmentId: string): Promise<boolean> {
      await ready();
      return read(() =>
        owner.hasSessionAttachment(requireWorkerEnvironmentString(environmentId, "id")),
      );
    },
    inventoryVersion: () => read(() => versionOffset + owner.version()),
    get: (id: string) => read(() => owner.get(requireWorkerEnvironmentString(id, "id"))),
    list: () => read(() => owner.list()),
    listForDisplay: () => read(() => owner.listForDisplay()),
    listForReconcile: () => read(() => owner.list(true)),
    getCredential: (id: string) =>
      read(() => owner.credential(requireWorkerEnvironmentString(id, "id"))),
    findCredentialByHash: (hash: string) =>
      read(() => owner.credentialByHash(normalizeCredentialHash(hash))),
    getTransferOwner: (id: string) =>
      read(() => owner.transferOwner(requireWorkerEnvironmentString(id, "id"))),
    hasNodeEnrollmentOwner: (nodeId: string) => read(() => owner.hasNodeEnrollmentOwner(nodeId)),
    hasPendingNodeEnrollmentSetup: (setup: string, device: string) =>
      read(() => owner.hasPendingNodeEnrollmentSetup(setup, device)),
    preparedCapacity: (input: Parameters<typeof preparedCapacityFromReservations>[1]) =>
      read(() => preparedCapacityFromReservations(prepared(), input)),
    preparedReservationEnvironmentIds: () =>
      read(() => prepared().map((record) => record.environmentId)),
    isPreparedIntentWithinCapacity: (
      input: Parameters<typeof isPreparedReservationWithinCapacity>[1],
    ) =>
      read(() => {
        owner.get(input.environmentId);
        return isPreparedReservationWithinCapacity(prepared(), input);
      }),
    getSessionAttachmentRecord: (id: string) => read(() => owner.attachment(id)),
    getSessionAttachmentBinding: (
      id: string,
    ): Omit<WorkerEnvironmentAttachmentRecord, "createdAtMs" | "lastUsedAtMs"> | undefined =>
      read(() => owner.attachment(id, "attachmentBinding")),
    listSessionAttachmentRecords: () => read(() => owner.attachments()),
    findSessionAttachmentBinding(
      input: Pick<WorkerEnvironmentSessionIdentity, "agentId" | "sessionKey">,
    ): Omit<WorkerEnvironmentAttachmentRecord, "createdAtMs" | "lastUsedAtMs"> | undefined {
      assertActive();
      const rows = owner
        .attachments()
        .filter(
          (row) =>
            row.agentId === input.agentId &&
            row.sessionKey === input.sessionKey &&
            row.closedAtMs === null,
        );
      return rows.length === 1
        ? owner.attachment(rows[0]!.sessionId, "attachmentBinding")
        : undefined;
    },
    onCredentialRevoked(listener: (id: string) => void) {
      assertActive();
      const unsubscribe = owner.onCredentialRevoked(listener);
      revocationSubscriptions.add(unsubscribe);
      return () => {
        unsubscribe();
        revocationSubscriptions.delete(unsubscribe);
      };
    },
    importLegacyMemberSources: (
      input: LegacyOpenClawIdMemberRoleImport,
      assertCurrent: () => void,
    ) => mutate("workerEnvironments.importLegacyMemberSources", { input }, assertCurrent),
    createIntent: (input: Input<"createIntent">, assertCurrent?: () => void) => {
      read(() => owner.list());
      return mutate("workerEnvironments.createIntent", { input }, assertCurrent);
    },
    recordResourceReceipt({ assertCurrent, ...input }: Input<"recordResourceReceipt">) {
      return mutate("workerEnvironments.recordResourceReceipt", { input }, assertCurrent);
    },
    beginRetentionOperation({ assertCurrent, ...input }: Input<"beginRetentionOperation">) {
      return mutate("workerEnvironments.beginRetentionOperation", { input }, assertCurrent);
    },
    recordRetentionObservation({ assertCurrent, ...input }: Input<"recordRetentionObservation">) {
      return mutate("workerEnvironments.recordRetentionObservation", { input }, assertCurrent);
    },
    setRetentionRuntimeAdmission({
      assertCurrent,
      ...input
    }: Input<"setRetentionRuntimeAdmission">) {
      return mutate("workerEnvironments.setRetentionRuntimeAdmission", { input }, assertCurrent);
    },
    ensureNodeEnrollment: (input: string) =>
      mutate("workerEnvironments.ensureNodeEnrollment", { input }),
    async revokeEnvironmentCredential(
      input: string,
      opts: {
        fenceWorkspaceTransfers?: boolean;
        expectedOwnerEpoch?: number;
        assertCurrent?: () => void;
      } = {},
    ) {
      const environmentId = requireWorkerEnvironmentString(input, "id");
      await mutate(
        "workerEnvironments.revokeEnvironmentCredential",
        {
          input: { environmentId, expectedOwnerEpoch: opts.expectedOwnerEpoch },
        },
        opts.assertCurrent,
        opts.fenceWorkspaceTransfers ? environmentId : undefined,
      );
    },
    reconcileSharedHost: (input: Input<"reconcileSharedHost">) =>
      mutate("workerEnvironments.reconcileSharedHost", { input }),
    adoptProvisionCleanupFailure: (input: Input<"adoptProvisionCleanupFailure">) =>
      mutate("workerEnvironments.adoptProvisionCleanupFailure", { input }),
    requestDestroy({ assertCurrent, ...input }: Input<"requestDestroy">) {
      return mutate("workerEnvironments.requestDestroy", { input }, assertCurrent);
    },
    refreshBootstrapReceipt({ assertCurrent, ...input }: Input<"refreshBootstrapReceipt">) {
      return mutate("workerEnvironments.refreshBootstrapReceipt", { input }, assertCurrent);
    },
    transition({ assertCurrent, placementBinding, ...input }: Input<"transition">) {
      const binding = placementBinding
        ? (({ assertCurrent: _guard, ...facts }) => facts)(placementBinding)
        : undefined;
      return mutate(
        "workerEnvironments.transition",
        { input: { ...input, placementBinding: binding } },
        () => {
          assertCurrent?.();
          placementBinding?.assertCurrent();
        },
      );
    },
    renewCredential({ assertCurrent, ...input }: Input<"renewCredential">) {
      return mutate("workerEnvironments.renewCredential", { input }, assertCurrent);
    },
    markCredentialDelivered({ assertCurrent, ...input }: Input<"markCredentialDelivered">) {
      return mutate("workerEnvironments.markCredentialDelivered", { input }, assertCurrent);
    },
    recordError({ assertCurrent, ...input }: Input<"recordError">) {
      return mutate("workerEnvironments.recordError", { input }, assertCurrent);
    },
    ensurePreparedIntent({ assertCurrent, ...input }: Input<"ensurePreparedIntent">) {
      read(() => owner.list());
      return mutate("workerEnvironments.ensurePreparedIntent", { input }, assertCurrent);
    },
    refreshPreparedProject({ assertCurrent, ...input }: Input<"refreshPreparedProject">) {
      return mutate("workerEnvironments.refreshPreparedProject", { input }, assertCurrent);
    },
    refreshIdlePreparedProject({ assertCurrent, ...input }: Input<"refreshIdlePreparedProject">) {
      return mutate("workerEnvironments.refreshIdlePreparedProject", { input }, assertCurrent);
    },
    requestPreparedDestroy({ assertCurrent, ...input }: Input<"requestPreparedDestroy">) {
      return mutate("workerEnvironments.requestPreparedDestroy", { input }, assertCurrent);
    },
    async readGuestTicket(job: GuestWorkerJob) {
      assertActive();
      const reply = await executeExistingOpenClawStateRead(
        { path: pathname },
        { type: "workerEnvironments.guestTicketStatus", input: job },
      );
      assertActive();
      if (!reply) {
        throw new Error("Guest worker ticket inventory could not be read");
      }
      return reply.ticket;
    },
    sweepGuestTickets(beforeSequence: number | undefined, assertCurrent: () => void) {
      return mutate(
        "workerEnvironments.sweepGuestTickets",
        { input: { beforeSequence } },
        assertCurrent,
      );
    },
    guestTicket(
      input: Operations["workerEnvironments.guestTicket"]["input"]["input"],
      assertCurrent: () => void,
    ) {
      return mutate("workerEnvironments.guestTicket", { input }, assertCurrent);
    },
    createSessionAttachmentIntent(
      input: Input<"createSessionAttachmentIntent">,
      assertCurrent: () => void,
    ) {
      read(() => owner.list());
      return mutate("workerEnvironments.createSessionAttachmentIntent", { input }, assertCurrent);
    },
    closeSessionAttachment(input: string, assertCurrent: () => void = () => {}) {
      return mutate("workerEnvironments.closeSessionAttachment", { input }, assertCurrent);
    },
    cancelSessionAttachmentReservation(input: Input<"cancelSessionAttachmentReservation">) {
      return mutate("workerEnvironments.cancelSessionAttachmentReservation", { input });
    },
    touchSessionAttachment(input: Input<"touchSessionAttachment">, assertCurrent: () => void) {
      return mutate("workerEnvironments.touchSessionAttachment", { input }, assertCurrent);
    },
    async pruneTerminalEnvironments(input: WorkerEnvironmentPruneInput = {}) {
      await ready();
      const nowMs = input.nowMs ?? now();
      const limit = input.limit ?? 256;
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new Error("Worker environment prune timestamp must be a non-negative safe integer");
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
        throw new Error("Worker environment prune limit must be between 1 and 1000");
      }
      const cutoffMs = Math.max(0, nowMs - 7 * 24 * 60 * 60 * 1_000);
      const canPruneDemand = input.canPruneDemand;
      const candidates = owner
        .list()
        .filter(
          (record) =>
            isTerminalWorkerEnvironmentState(record.state) &&
            record.stateChangedAtMs <= cutoffMs &&
            !(record.state === "orphaned" && record.preparation !== null),
        )
        .toSorted(
          (left, right) =>
            left.stateChangedAtMs - right.stateChangedAtMs ||
            Buffer.compare(Buffer.from(left.environmentId), Buffer.from(right.environmentId)),
        );
      const demandChanged = new Error("Worker environment demand changed during retention");
      let deleted = 0;
      for (let offset = 0; offset < candidates.length && deleted < limit; offset += 256) {
        const approved = candidates
          .slice(offset, offset + 256)
          .filter((record) => canPruneDemand?.(record, nowMs) ?? true);
        if (!approved.length) {
          continue;
        }
        try {
          deleted += await mutate(
            "workerEnvironments.pruneTerminalEnvironments",
            {
              input: {
                environmentIds: approved.map((record) => record.environmentId),
                cutoffMs,
                limit: limit - deleted,
              },
            },
            () => {
              for (const record of approved) {
                const current = owner.get(record.environmentId);
                if (
                  current &&
                  (current !== record || !(canPruneDemand?.(current, nowMs) ?? true))
                ) {
                  throw demandChanged;
                }
              }
            },
          );
        } catch (error) {
          if (error === demandChanged) {
            return deleted;
          }
          throw error;
        }
      }
      return deleted;
    },
  };
  return store;
}
export type WorkerEnvironmentStore = Awaited<ReturnType<typeof createWorkerEnvironmentStore>>;
