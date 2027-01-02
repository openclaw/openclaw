import { isMainThread } from "node:worker_threads";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../../infra/sqlite-worker-identity.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { hasAgentDatabaseMaintenanceAuthority } from "../../state/openclaw-agent-db-lease.js";
import { retainOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { captureOpenClawAgentDatabaseValidationTransfer } from "../../state/openclaw-agent-db-validation-cache.js";
import {
  deferOpenClawAgentPostCommitPublication,
  getOpenClawAgentDatabaseIfOpen,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  OpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  isOpenClawDatabaseMaintenanceWorkerAccess,
} from "../../state/openclaw-state-db-async-lifecycle.js";
import type { MaterializedSessionStateDeletePlan } from "./session-accessor.sqlite-archive-types.js";
import type {
  DeleteSessionEntryLifecycleParams,
  SqliteSessionReclamationDiagnostics,
} from "./session-accessor.sqlite-contract.js";
import { retainConversationWorkerPublication } from "./session-accessor.sqlite-conversation-publication.js";
import { prepareSessionDeletionInDatabase } from "./session-accessor.sqlite-deletion-plan.js";
import { captureNativeSessionWorkerDeletion } from "./session-accessor.sqlite-deletion.js";
import { publishSessionEntryWorkerInvalidations } from "./session-accessor.sqlite-entry-worker-publication.js";
import type {
  SessionDeletionPlanningOperation,
  SessionDeletionPlanningResult,
  SessionMaintenanceLiveProtection,
  SessionMaintenanceMcpRelease,
  SqliteArchiveReclamationPlan,
  SqliteSessionReclamationPlan,
  SqliteSessionReclamationResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import {
  collectReclamationChangedSessionKeys,
  collectReclamationDeletionEntries,
  prepareReclamationPublication,
} from "./session-accessor.sqlite-reclamation-publication.js";
import type { SqliteReclamationWorker } from "./session-accessor.sqlite-reclamation-worker-lifetime.js";
import { withSqliteReclamationWorker } from "./session-accessor.sqlite-reclamation-worker.js";
import type { SqliteReclamationClaim } from "./session-accessor.sqlite-reclamation-worker.types.js";
import {
  reclaimSqliteSessionInTransaction,
  resolveSessionReclamationDatabaseOptions,
} from "./session-accessor.sqlite-reclamation.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import {
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
  withSqliteSessionDatabase,
  type resolveSqliteStoreScope,
} from "./session-accessor.sqlite-scope.js";
import {
  withSqliteMutationWorkerLifetime,
  type SqliteMutationWorkerValidationOwner,
} from "./session-accessor.sqlite-worker-request.js";
import { publishSessionLifecycleWorkerEffects } from "./session-lifecycle-worker-publication.js";
import type { SessionMaintenancePreservationPlan } from "./store-maintenance-preserve-snapshot.types.js";

function hasNativeReclamationOwner(): boolean {
  return (
    !isMainThread ||
    (!isOpenClawDatabaseMaintenanceWorkerAccess() &&
      (getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance === true ||
        hasAgentDatabaseMaintenanceAuthority()))
  );
}

export function runSessionDeletionPlanning<Planning extends SessionDeletionPlanningOperation>(
  resolved: ReturnType<typeof resolveSqliteStoreScope>,
  params: DeleteSessionEntryLifecycleParams,
  planning: Planning,
  assertCurrent: () => void,
  diagnostics?: SqliteSessionReclamationDiagnostics,
): Promise<Extract<SessionDeletionPlanningResult, { operation: Planning["operation"] }>>;
export async function runSessionDeletionPlanning(
  resolved: ReturnType<typeof resolveSqliteStoreScope>,
  params: DeleteSessionEntryLifecycleParams,
  planning: SessionDeletionPlanningOperation,
  assertCurrent: () => void,
  diagnostics?: SqliteSessionReclamationDiagnostics,
): Promise<SessionDeletionPlanningResult> {
  const databaseOptions = toDatabaseOptions(resolved);
  if (params.expectedDatabaseIdentity !== undefined || hasNativeReclamationOwner()) {
    return await runExclusiveSqliteSessionWrite(
      resolved,
      async () =>
        withSqliteSessionDatabase(
          databaseOptions,
          (database) =>
            prepareSessionDeletionInDatabase(database, planning, params.expectedDatabaseIdentity),
          assertCurrent,
        ),
      planning.operation === "entry"
        ? "session.lifecycle.delete-prepare"
        : planning.operation === "history"
          ? "session.lifecycle.archive-plan"
          : "session.lifecycle.reclamation-plan",
      diagnostics,
    );
  }
  return withSessionEntryWorker(
    resolveSessionReclamationDatabaseOptions(databaseOptions),
    undefined,
    assertCurrent,
    async (execution, source) => {
      await execution.prepare(source);
      const result = await execution.runExisting(source, (worker) =>
        worker.execute({ type: "session.lifecycle.deletePlan", input: planning }),
      );
      assertCurrent();
      if (!result) {
        throw new Error("Session deletion planning lost its admitted database");
      }
      return result;
    },
  );
}

type SqliteSessionReclamationParams = {
  retainedExecution?: OpenClawAgentDatabaseExecution;
  readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
  diagnostics?: SqliteSessionReclamationDiagnostics;
  assertCommitAllowed?: (operation?: RetainedWorkerTransactionAdmission) => void;
  refreshMaintenanceProtection?: () => SessionMaintenanceLiveProtection;
  assertMaintenanceCommitAllowed?: (
    plans?: readonly SessionMaintenancePreservationPlan[],
    operation?: RetainedWorkerTransactionAdmission,
  ) => void;
  onInProcessCommit?: (database: OpenClawAgentDatabase) => void;
  onMaintenanceMcpCommit?: (release: SessionMaintenanceMcpRelease) => void;
  onWorkerResult?: (
    result: SqliteSessionReclamationResult,
    databaseIdentity: string | symbol,
    fileIdentity?: AgentDatabaseExecutionFileIdentity,
  ) => void;
  plan: SqliteSessionReclamationPlan;
};

type SqliteSessionReclamationReply<Kind extends SqliteSessionReclamationPlan["kind"]> = Extract<
  SqliteSessionReclamationResult,
  {
    kind:
      | Kind
      | (Kind extends "maintenance-plan" | "maintenance-age" ? "maintenance-plan-stale" : never);
  }
>;

export function runSqliteSessionReclamation<Plan extends SqliteSessionReclamationPlan>(
  params: Omit<SqliteSessionReclamationParams, "plan"> & { plan: Plan },
): Promise<SqliteSessionReclamationReply<Plan["kind"]>>;
export async function runSqliteSessionReclamation(
  params: SqliteSessionReclamationParams,
): Promise<SqliteSessionReclamationResult> {
  if (params.diagnostics) {
    params.diagnostics.kind = params.plan.kind;
  }
  const native = hasNativeReclamationOwner();
  if (
    !native &&
    (params.plan.kind === "entry" ||
      params.plan.kind === "lifecycle-artifacts" ||
      params.plan.kind === "maintenance-finalize" ||
      params.plan.kind === "lifecycle-projection-commit")
  ) {
    const participants = captureNativeSessionWorkerDeletion(
      collectReclamationDeletionEntries(params.plan),
    );
    if (participants) {
      const { deleteSessionWithNativeBindingsInWorker } =
        await import("./session-native-binding.js");
      return deleteSessionWithNativeBindingsInWorker(
        params.plan,
        participants,
        (operation) => params.assertCommitAllowed?.(operation),
        params.onWorkerResult,
        params.onMaintenanceMcpCommit,
      );
    }
  }
  if (native) {
    return await runExclusiveSqliteSessionWrite(
      params.plan.databaseOptions,
      async () => {
        if (params.plan.kind === "maintenance-plan") {
          Object.assign(params.plan.input, params.refreshMaintenanceProtection?.());
        }
        params.assertCommitAllowed?.();
        return await withSqliteSessionDatabase(
          params.plan.databaseOptions,
          () => {
            params.assertCommitAllowed?.();
            return reclaimSqliteSessionInTransaction(params.plan, {
              beforeMutation() {
                params.assertCommitAllowed?.();
                if (params.plan.kind === "maintenance-plan") {
                  params.assertMaintenanceCommitAllowed?.();
                }
              },
              onCommit: (database, result) => {
                const release = result?.kind === "maintenance-finalize" && result.value.mcpRelease;
                if (release && params.onMaintenanceMcpCommit) {
                  stageSqliteTransactionState(database.db, {
                    commit: () => params.onMaintenanceMcpCommit?.(release),
                  });
                }
                const publish = prepareReclamationPublication(
                  params.plan,
                  readOpenClawAgentDatabaseIdentity(database).identity,
                  result,
                );
                if (publish) {
                  deferOpenClawAgentPostCommitPublication(database, publish);
                }
                params.onInProcessCommit?.(database);
              },
            });
          },
          params.assertCommitAllowed,
        );
      },
      "session.reclamation.in-process",
      params.diagnostics,
    );
  }
  const maintenanceIdentity =
    params.plan.kind === "maintenance-plan" && !params.retainedExecution
      ? readDatabasePathIdentitySync(params.plan.databaseOptions.path)
      : undefined;
  return await withSqliteMutationWorkerLifetime(
    params.plan.databaseOptions,
    async ({ assertCurrent, signal }) => {
      const assertRequestCurrent = (operation?: RetainedWorkerTransactionAdmission) => {
        assertCurrent();
        params.assertCommitAllowed?.(operation);
        if (maintenanceIdentity) {
          assertExistingDatabaseIdentity(
            params.plan.databaseOptions.path,
            maintenanceIdentity.key,
            maintenanceIdentity.birthtime,
          );
        }
      };
      const runWorker = async (
        claim: SqliteReclamationClaim,
        fileIdentity: AgentDatabaseExecutionFileIdentity,
        validationOwner?: SqliteMutationWorkerValidationOwner,
        retainedExecution?: OpenClawAgentDatabaseExecution,
      ) => {
        const nativeLocation = fileIdentity.nativeLocation;
        const plan = {
          ...params.plan,
          databaseOptions: { ...params.plan.databaseOptions, path: nativeLocation },
        };
        if (
          plan.kind === "maintenance-plan" ||
          plan.kind === "maintenance-statistics" ||
          plan.kind === "maintenance-age"
        ) {
          const { runSessionMaintenanceMetadataInWorker } =
            await import("./session-accessor.sqlite-maintenance-worker.js");
          return await runSessionMaintenanceMetadataInWorker({
            plan,
            claim,
            retainedExecution,
            readCustody: params.readCustody,
            refreshMaintenanceProtection: params.refreshMaintenanceProtection,
            assertMaintenanceCommitAllowed: params.assertMaintenanceCommitAllowed,
            assertCurrent: () => {
              assertRequestCurrent();
              claim.assertCurrent();
            },
            signal,
            diagnostics: params.diagnostics,
            onWorkerResult: (result, identity) =>
              params.onWorkerResult?.(result, identity, fileIdentity),
          });
        }
        return withSqliteReclamationWorker(
          plan.databaseOptions,
          claim,
          async (worker) =>
            runPreparedSqliteSessionReclamation(
              { ...params, plan },
              {
                nativeLocation,
                fileIdentity,
                validationOwner,
                claim,
                worker,
                assertRequestCurrent,
                signal,
              },
            ),
          assertRequestCurrent,
          signal,
          params.plan.databaseOptions.path,
        );
      };
      const retained =
        params.plan.kind === "maintenance-plan" ||
        params.plan.kind === "maintenance-statistics" ||
        params.plan.kind === "maintenance-age"
          ? undefined
          : await runExclusiveSqliteSessionWrite(
              params.plan.databaseOptions,
              async () => {
                assertRequestCurrent();
                const database = getOpenClawAgentDatabaseIfOpen(params.plan.databaseOptions);
                return database && !database.db.isTransaction
                  ? retainOpenClawAgentDatabaseReadOnly(params.plan.databaseOptions)
                  : undefined;
              },
              "session.reclamation.retain",
              undefined,
              "foreground",
              signal,
            );
      if (retained?.found) {
        const { database, claim } = retained;
        try {
          const identity = readOpenClawAgentDatabaseIdentity(database);
          return await runWorker(
            claim,
            {
              kind: "file",
              physicalIdentity: identity.identity,
              birthtime: identity.birthtime,
              nativeLocation: identity.canonicalPath,
            },
            {
              database,
              isCurrent: claim.isCurrent,
            },
          );
        } finally {
          claim.release();
        }
      }
      const plan = params.plan;
      const execution =
        params.retainedExecution ??
        captureOpenClawAgentDatabaseExecution(
          plan.databaseOptions,
          maintenanceIdentity?.key.startsWith("file:")
            ? {
                expectedIdentity: {
                  kind: "file",
                  physicalIdentity: maintenanceIdentity.key.slice(5),
                  birthtime: maintenanceIdentity.birthtime,
                  nativeLocation: maintenanceIdentity.canonicalPath,
                },
              }
            : undefined,
        );
      try {
        if (
          plan.kind === "maintenance-plan" ||
          plan.kind === "maintenance-statistics" ||
          plan.kind === "maintenance-age"
        ) {
          const claim = await withSessionEntryWorker(
            plan.databaseOptions,
            undefined,
            assertRequestCurrent,
            (owner, source) =>
              owner.runExisting(source, async () => owner.captureGenerationClaim()),
            undefined,
            execution,
            signal,
          );
          const identity = execution.fileIdentity;
          if (!claim || !identity) {
            throw new Error("SQLite session reclamation lost its prepared database");
          }
          claim.assertCurrent();
          return await runWorker(
            claim,
            identity,
            {
              source: {
                agentId: execution.agentId,
                path: identity.nativeLocation,
                canonicalPath: identity.nativeLocation,
              },
              claim,
            },
            execution,
          );
        }
        const original = execution.fileIdentity;
        const observed = readDatabasePathIdentitySync(plan.databaseOptions.path);
        const expectedSource = Object.freeze(
          original
            ? {
                key: `file:${original.physicalIdentity}`,
                canonicalPath: original.nativeLocation,
                ...(original.birthtime === undefined ? {} : { birthtime: original.birthtime }),
              }
            : { key: observed.key, canonicalPath: observed.canonicalPath },
        );
        const databaseOptions = {
          ...plan.databaseOptions,
          path: expectedSource.canonicalPath,
        };
        const assertOpeningCurrent = (operation?: RetainedWorkerTransactionAdmission) => {
          assertRequestCurrent(operation);
          execution.assertCurrent();
        };
        return await withSqliteReclamationWorker(
          databaseOptions,
          expectedSource,
          async (worker) => {
            const validationSource = {
              agentId: execution.agentId,
              path: databaseOptions.path,
              canonicalPath: expectedSource.canonicalPath,
            };
            const receiveValidation =
              captureOpenClawAgentDatabaseValidationTransfer(validationSource);
            const prepared = await worker.prepare({
              plan,
              diagnostics: params.diagnostics,
              expectedSource,
              assertCurrent: assertOpeningCurrent,
              withWriteAdmission: (run, diagnostics) =>
                runExclusiveSqliteSessionWrite(
                  databaseOptions,
                  async () => {
                    let refusal: { error: unknown } | undefined;
                    try {
                      assertOpeningCurrent();
                    } catch (error) {
                      refusal = { error };
                    }
                    await run(refusal);
                  },
                  "session.reclamation.prepare",
                  { ...params.diagnostics, reclamationAdmission: diagnostics },
                  reclamationWriteMode(plan),
                  signal,
                ),
            });
            assertOpeningCurrent();
            prepared.claim.assertCurrent();
            receiveValidation(prepared.claim.identity, prepared.validation);
            return runPreparedSqliteSessionReclamation(
              { ...params, plan: { ...plan, databaseOptions } },
              {
                nativeLocation: prepared.source.filename,
                fileIdentity: {
                  kind: "file",
                  physicalIdentity: prepared.source.identity,
                  birthtime: prepared.source.birthtime,
                  nativeLocation: prepared.source.canonicalPath,
                },
                claim: prepared.claim,
                validationOwner: { source: validationSource, claim: prepared.claim },
                worker,
                assertRequestCurrent: assertOpeningCurrent,
                signal,
              },
            );
          },
          assertOpeningCurrent,
          signal,
          params.plan.databaseOptions.path,
        );
      } finally {
        if (!params.retainedExecution) {
          await execution.release();
        }
      }
    },
  );
}

/**
 * Baut eine Plan-Kopie fuer den Worker-Transfer, ohne den gecachten Plan zu
 * veraendern.
 *
 * Vorher hat dieser Aufbau die transferierten Buffers direkt an die
 * Plan-Objekte gehaengt; `postMessage` detacht sie danach. Wird derselbe Plan
 * erneut verwendet (Retry nach einem busy-Refusal), waren die Buffers detached -
 * der Retry bekam leere Archive-Bytes und der Cleanup wurde wieder fatal.
 *
 * Deshalb bekommen die transferierten Kopien **eigene** Buffers. Der gecachte
 * Plan bleibt unveraendert und damit ueber mehrere Durchlaeufe verwendbar.
 */
export function prepareReclamationWorkerTransferPlan(plan: SqliteArchiveReclamationPlan): {
  plan: SqliteArchiveReclamationPlan;
  transferList: ArrayBuffer[];
} {
  const buffers = new Set<ArrayBuffer>();
  const materializedPlans: MaterializedSessionStateDeletePlan[] = [];
  for (const materializedPlan of plan.materializedPlans) {
    const archive = materializedPlan.archive;
    if (!archive) {
      materializedPlans.push(materializedPlan);
      continue;
    }
    // Eigene Kopie der Bytes: der Original-Buffer bleibt unberuehrt.
    const bytes = new Uint8Array(archive.bytes.byteLength);
    bytes.set(archive.bytes);
    materializedPlans.push({ ...materializedPlan, archive: { ...archive, bytes } });
    buffers.add(bytes.buffer);
  }
  return { plan: { ...plan, materializedPlans }, transferList: [...buffers] };
}

const BACKGROUND_RECLAMATION_PLAN_KINDS = new Set<SqliteArchiveReclamationPlan["kind"]>([
  "maintenance-pages",
  "history-eviction",
  "maintenance-finalize",
  "lifecycle-projection-plan",
  "lifecycle-projection-commit",
  "archive-publish-prepare",
  "archive-publish-record",
]);

function reclamationWriteMode(plan: SqliteArchiveReclamationPlan): "worker" | "background-worker" {
  return BACKGROUND_RECLAMATION_PLAN_KINDS.has(plan.kind) ? "background-worker" : "worker";
}

async function runPreparedSqliteSessionReclamation(
  params: {
    diagnostics?: SqliteSessionReclamationDiagnostics;
    onMaintenanceMcpCommit?: (release: SessionMaintenanceMcpRelease) => void;
    onWorkerResult?: (
      result: SqliteSessionReclamationResult,
      databaseIdentity: string | symbol,
      fileIdentity?: AgentDatabaseExecutionFileIdentity,
    ) => void;
    plan: SqliteArchiveReclamationPlan;
  },
  owner: {
    nativeLocation: string;
    fileIdentity: AgentDatabaseExecutionFileIdentity;
    validationOwner?: SqliteMutationWorkerValidationOwner;
    claim: SqliteReclamationClaim;
    worker: SqliteReclamationWorker;
    assertRequestCurrent: (operation?: RetainedWorkerTransactionAdmission) => void;
    signal: AbortSignal;
  },
): Promise<SqliteSessionReclamationResult> {
  const { claim, worker, assertRequestCurrent } = owner;
  const identity = claim.identity;
  const { plan } = params;
  const assertCommitAllowed = (operation?: RetainedWorkerTransactionAdmission) => {
    worker.assertCurrent(plan.databaseOptions, claim);
    assertRequestCurrent(operation);
  };
  assertCommitAllowed();
  // Der Worker bekommt eine Plan-Kopie mit eigenen Buffers. `postMessage`
  // detacht die transferierten Buffers - wuerde der gecachte Plan selbst
  // transferiert, waeren seine Archive-Bytes danach detached und ein Retry
  // (z. B. nach einem busy-Refusal) wuerde leere Archive schreiben.
  const transfer = prepareReclamationWorkerTransferPlan(plan);
  return await worker.run({
    claim,
    validationOwner: owner.validationOwner,
    plan: transfer.plan,
    diagnostics: params.diagnostics,
    onResultReceived: params.onMaintenanceMcpCommit
      ? (result) => {
          if (result.kind === "maintenance-finalize" && result.value.mcpRelease) {
            params.onMaintenanceMcpCommit?.(result.value.mcpRelease);
          }
        }
      : undefined,
    withWriteAdmission: async (run, reclamationAdmission, operation) =>
      await runExclusiveSqliteSessionWrite(
        plan.databaseOptions,
        async () => {
          const conversations = retainConversationWorkerPublication(
            identity,
            plan.databaseOptions.path,
          );
          let refusal: { error: unknown } | undefined;
          let publishCommitted: (() => void) | undefined;
          try {
            assertCommitAllowed(operation);
            publishCommitted = prepareReclamationPublication(plan, identity);
            if (
              ![
                "lifecycle-projection-plan",
                "archive-publish-prepare",
                "maintenance-pages",
              ].includes(plan.kind)
            ) {
              conversations.begin();
            }
          } catch (error) {
            refusal = { error };
          }
          let completed: SqliteSessionReclamationResult | undefined;
          try {
            completed = await run(refusal);
          } finally {
            conversations.settle(
              completed?.conversationPublication,
              completed === undefined &&
                refusal === undefined &&
                reclamationAdmission.releaseCause !== "preliminary-release",
            );
          }
          if (completed) {
            const publishRemoval =
              plan.kind === "maintenance-finalize" || plan.kind === "lifecycle-projection-commit"
                ? prepareReclamationPublication(plan, identity, completed)
                : publishCommitted;
            const removedSessionKeys =
              completed.kind === "lifecycle-projection-commit"
                ? completed.value.removedSessionKeys
                : completed.kind === "maintenance-finalize"
                  ? collectReclamationChangedSessionKeys(plan, completed)
                  : completed.kind === "entry" && plan.kind === "entry" && completed.value.deleted
                    ? plan.preparedTargetSnapshot.map(({ sessionKey }) => sessionKey)
                    : [];
            publishSessionEntryWorkerInvalidations(
              {
                agentId: plan.databaseOptions.agentId,
                storePath: owner.nativeLocation,
                databaseIdentity: identity,
                removedSessionKeys: new Set(removedSessionKeys),
                transcriptInventoryUnchanged:
                  completed.kind === "lifecycle-projection-commit" &&
                  completed.value.transcriptInventoryUnchanged,
              },
              collectReclamationChangedSessionKeys(plan, completed),
              () => {
                params.onWorkerResult?.(completed, identity, owner.fileIdentity);
                publishSessionLifecycleWorkerEffects(plan, completed);
                publishRemoval?.();
              },
            );
          }
        },
        "session.reclamation.worker-commit",
        { ...params.diagnostics, reclamationAdmission },
        reclamationWriteMode(plan),
        owner.signal,
      ).catch((error: unknown) => {
        if (owner.signal.aborted) {
          assertCommitAllowed();
        }
        throw error;
      }),
    transferList: transfer.transferList,
  });
}
