import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { assertAgentDeletionRecoveryHoldPredicate } from "../state/agent-deletion-journal-recovery.kernel.js";
import { assertAgentDeletionWorkerPredicate } from "../state/agent-deletion.worker.js";
import { ensureColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { assertOpenClawStateLeaseWorkerOwnedInTransaction } from "../state/openclaw-state-lease-worker.js";
import type { WorkerWriteOperationContext } from "../state/worker-operation-registry.js";
import { assertSandboxStateOwnerPathCurrent } from "./sandbox/state-owner-path.js";
import { assertWorkspaceFilesystemEvidence } from "./workspace-state-guard.js";
import {
  createWorkspaceStateAliases,
  createWorkspaceStateIdentity,
} from "./workspace-state-identity.js";
import {
  captureWorkspaceStateReceipt,
  workspaceStatePublication,
} from "./workspace-state-publication.js";
import {
  assertCanonicalIntegerTimestamp,
  assertCanonicalTimestamp,
  deleteWorkspaceStateRowsInDatabase,
  readWorkspaceStateSnapshotFromDatabase,
  registerWorkspaceStateAliasIdentitiesInTransaction,
  resolveWorkspaceIdentityFromDatabase,
  hasRecentWorkspaceSetupState,
  recentWorkspaceAttestation,
  replaceWorkspaceAttestationInDatabase,
  type WorkspacePathFacts,
  type WorkspaceStateDatabase,
  type WorkspaceStateDatabaseHandle,
} from "./workspace-state-store.kernel.js";
import type {
  WorkspaceStateDeletionPlan,
  WorkspaceStateDeletionReceipt,
  WorkspaceStateWorkerOperations,
} from "./workspace-state-store.worker-contract.js";
import {
  WORKSPACE_SETUP_STATE_VERSION,
  type WorkspaceSetupState,
} from "./workspace-state-types.js";

type WorkspaceOperationInput =
  WorkspaceStateWorkerOperations["workspace.snapshotAndRegister"]["input"];

function observeWorkspaceOperation(input: WorkspaceOperationInput): WorkspacePathFacts {
  for (const evidence of input.filesystem ?? []) {
    assertWorkspaceFilesystemEvidence(evidence);
  }
  if (input.stateOwnerPath) {
    assertSandboxStateOwnerPathCurrent(input.stateOwnerPath);
  }
  const evidence = input.filesystem?.findLast((entry) => entry.workspaceDir === input.workspaceDir);
  if (!evidence) {
    throw new Error("Workspace state operation requires its captured filesystem evidence");
  }
  return {
    aliases: createWorkspaceStateAliases(input.workspaceDir, evidence.canonical),
    pathEntryExisted: evidence.root[0] !== undefined,
  };
}

function admitWorkspaceOperation(
  input: WorkspaceOperationInput,
  stage: "transaction" | "commit",
  result?: string | false,
): WorkspacePathFacts {
  // Physical lookup may block. Obtain live logical authority only after it completes;
  // SQL consumes this observed target without resolving a possibly retargeted alias again.
  const pathFacts = observeWorkspaceOperation(input);
  requestSqliteWorkerOperationAdmission({
    stage,
    facts: { filesystem: input.filesystem?.map(({ root }) => ({ root })), result },
  });
  return pathFacts;
}

function deleteWorkspace(
  database: WorkspaceStateDatabaseHandle,
  plan: WorkspaceStateDeletionPlan,
): WorkspaceStateDeletionReceipt {
  const { lexicalAlias } = plan;
  const kysely = getNodeSqliteKysely<WorkspaceStateDatabase>(database.db);
  const storedAlias = executeSqliteQueryTakeFirstSync(
    database.db,
    kysely
      .selectFrom("workspace_path_aliases")
      .selectAll()
      .where("alias_key", "=", lexicalAlias.workspaceKey),
  );
  if (storedAlias && storedAlias.alias_path !== lexicalAlias.workspacePath) {
    throw new Error("workspace path alias key collision");
  }
  let storedIdentity = storedAlias
    ? createWorkspaceStateIdentity(storedAlias.workspace_path)
    : undefined;
  if (storedIdentity && storedIdentity.workspaceKey !== storedAlias?.workspace_key) {
    throw new Error("workspace path alias target is invalid");
  }
  const deleteAlias = () => {
    executeSqliteQuerySync(
      database.db,
      kysely
        .deleteFrom("workspace_path_aliases")
        .where("alias_key", "=", lexicalAlias.workspaceKey),
    );
    workspaceStatePublication.stageDeletions(database.db, ["aliases"]);
  };
  if (plan.scope === "alias") {
    // Unlinking a workspace name retires its registration, not the surviving
    // target's setup state. Publish alias invalidation before that name is reused.
    if (storedAlias) {
      deleteAlias();
    }
    return {
      kind: "workspace-alias-deleted",
      aliasPath: lexicalAlias.workspacePath,
    };
  }
  const { currentCanonicalIdentity } = plan;
  if (
    storedIdentity &&
    plan.pathEntryExisted &&
    storedIdentity.workspaceKey !== currentCanonicalIdentity.workspaceKey
  ) {
    deleteAlias();
    storedIdentity = undefined;
  }
  const identity =
    storedIdentity ??
    (!storedAlias && lexicalAlias.workspaceKey === currentCanonicalIdentity.workspaceKey
      ? currentCanonicalIdentity
      : resolveWorkspaceIdentityFromDatabase({
          workspaceDir: currentCanonicalIdentity.workspacePath,
          database,
        }).identity);
  deleteWorkspaceStateRowsInDatabase(database, identity);
  return { kind: "workspace-deleted", workspacePath: identity.workspacePath };
}

export function mergeWorkspaceSetupStateInDatabase(
  database: WorkspaceStateDatabaseHandle,
  workspaceDir: string,
  next: Partial<Omit<WorkspaceSetupState, "version">>,
  nowMs: number,
  pathFacts?: WorkspacePathFacts,
): WorkspaceSetupState {
  assertCanonicalIntegerTimestamp(nowMs, "setup update");
  if (next.bootstrapSeededAt) {
    assertCanonicalTimestamp(next.bootstrapSeededAt, "bootstrap seeded");
  }
  if (next.setupCompletedAt) {
    assertCanonicalTimestamp(next.setupCompletedAt, "setup completed");
  }
  ensureColumn(database.db, "workspace_setup_state", "bootstrap_deferred INTEGER");
  const resolution = resolveWorkspaceIdentityFromDatabase({ workspaceDir, database, pathFacts });
  const identity = resolution.identity;
  const snapshot = readWorkspaceStateSnapshotFromDatabase({ identity, database });
  const bootstrapSeededAt = snapshot.setup.bootstrapSeededAt ?? next.bootstrapSeededAt;
  const setupCompletedAt = snapshot.setup.setupCompletedAt ?? next.setupCompletedAt;
  const merged: WorkspaceSetupState = {
    version: WORKSPACE_SETUP_STATE_VERSION,
    ...(bootstrapSeededAt ? { bootstrapSeededAt } : {}),
    ...(setupCompletedAt ? { setupCompletedAt } : {}),
    ...((next.bootstrapDeferred ?? snapshot.setup.bootstrapDeferred)
      ? { bootstrapDeferred: true }
      : {}),
  };
  const kysely = getNodeSqliteKysely<WorkspaceStateDatabase>(database.db);
  const values = {
    workspace_path: identity.workspacePath,
    version: WORKSPACE_SETUP_STATE_VERSION,
    bootstrap_seeded_at: merged.bootstrapSeededAt ?? null,
    bootstrap_deferred: merged.bootstrapDeferred ? 1 : null,
    setup_completed_at: merged.setupCompletedAt ?? null,
    updated_at: nowMs,
  };
  executeSqliteQuerySync(
    database.db,
    kysely
      .insertInto("workspace_setup_state")
      .values({ workspace_key: identity.workspaceKey, ...values })
      .onConflict((conflict) => conflict.column("workspace_key").doUpdateSet(values)),
  );
  registerWorkspaceStateAliasIdentitiesInTransaction({
    database,
    identity,
    aliases: resolution.aliases,
    updatedAtMs: nowMs,
  });
  workspaceStatePublication.stagePostimages(database.db, [
    { ...snapshot, setupExists: true, setupUpdatedAtMs: nowMs, setup: merged },
  ]);
  return merged;
}

export function rollbackWorkspaceBootstrapSeedInDatabase(
  database: WorkspaceStateDatabaseHandle,
  workspaceDir: string,
  bootstrapSeededAt: string,
  pathFacts?: WorkspacePathFacts,
): void {
  assertCanonicalTimestamp(bootstrapSeededAt, "bootstrap rollback");
  const { identity } = resolveWorkspaceIdentityFromDatabase({ workspaceDir, database, pathFacts });
  const snapshot = readWorkspaceStateSnapshotFromDatabase({ identity, database });
  if (snapshot.setup.bootstrapSeededAt !== bootstrapSeededAt || snapshot.setup.setupCompletedAt) {
    return;
  }
  executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<WorkspaceStateDatabase>(database.db)
      .updateTable("workspace_setup_state")
      .set({ bootstrap_seeded_at: null })
      .where("workspace_key", "=", identity.workspaceKey),
  );
  workspaceStatePublication.stagePostimages(database.db, [
    {
      ...snapshot,
      setup: {
        version: WORKSPACE_SETUP_STATE_VERSION,
        ...(snapshot.setup.bootstrapDeferred ? { bootstrapDeferred: true } : {}),
      },
    },
  ]);
}

function expire(
  database: WorkspaceStateDatabaseHandle,
  workspaceDir: string,
  nowMs: number,
  pathFacts: WorkspacePathFacts,
): string | false {
  assertCanonicalIntegerTimestamp(nowMs, "workspace expiry check");
  const resolution = resolveWorkspaceIdentityFromDatabase({ workspaceDir, database, pathFacts });
  const identity = resolution.identity;
  const snapshot = readWorkspaceStateSnapshotFromDatabase({ identity, database });
  if (
    recentWorkspaceAttestation(snapshot.attestation, nowMs) ||
    hasRecentWorkspaceSetupState(snapshot, nowMs)
  ) {
    registerWorkspaceStateAliasIdentitiesInTransaction({
      database,
      identity,
      aliases: resolution.aliases,
      updatedAtMs: nowMs,
    });
    return false;
  }
  deleteWorkspaceStateRowsInDatabase(database, identity);
  return identity.workspacePath;
}

export const workspaceStateOperations = {
  "workspace.delete": (
    input: WorkspaceStateWorkerOperations["workspace.delete"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const deletion = input.deletion;
        const assertCurrent = (stage: "transaction" | "commit") => {
          if (deletion) {
            assertOpenClawStateLeaseWorkerOwnedInTransaction(
              writer.db,
              deletion.lease,
              "write",
              stage,
            );
            assertAgentDeletionWorkerPredicate(writer, deletion.predicate);
          } else {
            requestSqliteWorkerOperationAdmission({ stage, facts: undefined });
          }
        };
        assertCurrent("transaction");
        const result = deleteWorkspace(writer, input.plan);
        assertCurrent("commit");
        return result;
      }),
    ),
  "workspace.snapshotAndRegister": (
    input: WorkspaceStateWorkerOperations["workspace.snapshotAndRegister"]["input"],
    context: WorkerWriteOperationContext,
  ) => {
    const pathFacts = observeWorkspaceOperation(input);
    const database = context.open();
    const initial = withSqlitePostCommitPublications(database.db, () =>
      runSqliteReadSnapshotSync(database.db, () =>
        captureWorkspaceStateReceipt(database.db, () => {
          assertAgentDeletionRecoveryHoldPredicate(database, input.recoveryHoldPredicate);
          const resolution = resolveWorkspaceIdentityFromDatabase({
            workspaceDir: input.workspaceDir,
            database,
            pathFacts,
          });
          return {
            resolution,
            snapshot: readWorkspaceStateSnapshotFromDatabase({
              identity: resolution.identity,
              database,
            }),
          };
        }),
      ),
    );
    if (
      initial.resolution.missingAliasKeys.length === 0 ||
      (!initial.snapshot.setupExists && !initial.snapshot.attestation)
    ) {
      return initial.snapshot;
    }
    return context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const currentPathFacts = admitWorkspaceOperation(input, "transaction");
        const resolution = resolveWorkspaceIdentityFromDatabase({
          workspaceDir: input.workspaceDir,
          database: writer,
          pathFacts: currentPathFacts,
        });
        if (resolution.identity.workspaceKey !== initial.resolution.identity.workspaceKey) {
          throw new Error("Workspace state identity changed before alias registration");
        }
        const snapshot = readWorkspaceStateSnapshotFromDatabase({
          identity: resolution.identity,
          database: writer,
        });
        if (snapshot.setupExists || snapshot.attestation) {
          registerWorkspaceStateAliasIdentitiesInTransaction({
            database: writer,
            identity: resolution.identity,
            aliases: resolution.aliases,
            updatedAtMs: Date.now(),
          });
        }
        assertAgentDeletionRecoveryHoldPredicate(writer, input.recoveryHoldPredicate);
        admitWorkspaceOperation(input, "commit");
        return snapshot;
      }),
    );
  },
  "workspace.mergeSetup": (
    input: WorkspaceStateWorkerOperations["workspace.mergeSetup"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const pathFacts = admitWorkspaceOperation(input, "transaction");
        const result = mergeWorkspaceSetupStateInDatabase(
          writer,
          input.workspaceDir,
          input.next,
          input.nowMs,
          pathFacts,
        );
        assertAgentDeletionRecoveryHoldPredicate(writer, input.recoveryHoldPredicate);
        admitWorkspaceOperation(input, "commit");
        return result;
      }),
    ),
  "workspace.rollbackBootstrapSeed": (
    input: WorkspaceStateWorkerOperations["workspace.rollbackBootstrapSeed"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const pathFacts = admitWorkspaceOperation(input, "transaction");
        rollbackWorkspaceBootstrapSeedInDatabase(
          writer,
          input.workspaceDir,
          input.bootstrapSeededAt,
          pathFacts,
        );
        assertAgentDeletionRecoveryHoldPredicate(writer, input.recoveryHoldPredicate);
        admitWorkspaceOperation(input, "commit");
      }),
    ),
  "workspace.expire": (
    input: WorkspaceStateWorkerOperations["workspace.expire"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const pathFacts = admitWorkspaceOperation(input, "transaction");
        const result = expire(writer, input.workspaceDir, input.nowMs, pathFacts);
        assertAgentDeletionRecoveryHoldPredicate(writer, input.recoveryHoldPredicate);
        admitWorkspaceOperation(input, "commit", result);
        return result;
      }),
    ),
  "workspace.replaceAttestation": (
    input: WorkspaceStateWorkerOperations["workspace.replaceAttestation"]["input"],
    context: WorkerWriteOperationContext,
  ) =>
    context.write((writer) =>
      captureWorkspaceStateReceipt(writer.db, () => {
        const pathFacts = admitWorkspaceOperation(input, "transaction");
        const result = replaceWorkspaceAttestationInDatabase(writer, input, pathFacts);
        assertAgentDeletionRecoveryHoldPredicate(writer, input.recoveryHoldPredicate);
        admitWorkspaceOperation(input, "commit");
        return result;
      }),
    ),
};
