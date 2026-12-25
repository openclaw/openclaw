import { assertWorktreePersistentExecutionCurrentInDatabase } from "../../agents/worktrees/run-lease-store.kernel.js";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { getAdmittedSqlSchemaFacts } from "../../infra/sqlite-schema-facts.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "../../state/openclaw-state-feature-schema.js";
import { localWorkspaceDigestBytes } from "./local-workspace-cas.js";
import {
  currentLocalWorkspaceSweepEpoch,
  readLocalWorkspaceSourcePaths,
  readLocalWorkspaceSweepCandidates,
} from "./local-workspace-cas.kernel.js";
import { localWorkspaceFingerprintPatch } from "./local-workspace-publication.js";
import type {
  LocalWorkspaceCheckpointReceipt,
  LocalWorkspaceManifestCheckpoint,
  LocalWorkspaceMutation,
  LocalWorkspaceProjection,
} from "./local-workspace-store.types.js";

const table = "local_workspace_projections";
const nodes = "local_workspace_manifest_nodes";
const query = (db: EngineConnection) =>
  getNodeSqliteKysely<Pick<DB, typeof table | typeof nodes>>(db);

export function readLocalWorkspaceProjectionInDatabase(
  db: EngineConnection,
  id: string,
): LocalWorkspaceProjection | undefined {
  const row = tableExists(db, table)
    ? executeSqliteQueryTakeFirstSync(
        db,
        query(db).selectFrom(table).selectAll().where("worktree_id", "=", id),
      )
    : undefined;
  if (!row) {
    return undefined;
  }
  let receipt: Extract<LocalWorkspaceCheckpointReceipt, { kind: "rejected" }> | undefined;
  if (row.checkpoint_json?.startsWith('{"kind":"rejected",')) {
    // SAFETY: The projection writer owns this rejection envelope and its preserved checkpoint.
    receipt = JSON.parse(row.checkpoint_json) as Extract<
      LocalWorkspaceCheckpointReceipt,
      { kind: "rejected" }
    >;
  }
  return {
    ...row,
    ...(row.source_paths_digest
      ? { source_paths_json: readLocalWorkspaceSourcePaths(db, row.source_paths_digest) }
      : {}),
    ...(receipt
      ? {
          checkpoint_json: receipt.checkpoint,
          rejectedResult: {
            ref: receipt.ref,
            reason: receipt.reason,
            manifestRef: receipt.manifestRef,
          },
        }
      : {}),
  };
}

export function hasLocalWorkspaceProjectionInDatabase(db: EngineConnection, id: string): boolean {
  return (
    tableExists(db, table) &&
    executeSqliteQueryTakeFirstSync(
      db,
      query(db).selectFrom(table).select("worktree_id").where("worktree_id", "=", id),
    ) !== undefined
  );
}

export function mutateLocalWorkspaceProjection(
  db: EngineConnection,
  id: string,
  mutation: LocalWorkspaceMutation,
  preparationEpoch?: number,
) {
  if (
    preparationEpoch !== undefined &&
    preparationEpoch < currentLocalWorkspaceSweepEpoch(db) - 1
  ) {
    throw new Error(
      "Local workspace preparation expired during cleanup; retry the session. Both workspaces were preserved.",
    );
  }
  const current = tableExists(db, table)
    ? executeSqliteQueryTakeFirstSync(
        db,
        query(db)
          .selectFrom(table)
          .select(["revision", "baseline_ref"])
          .$if(
            mutation.kind === "update" &&
              (mutation.rejectedResult !== undefined ||
                mutation.manifest?.fingerprintsFromCheckpoint === true),
            (builder) => builder.select("checkpoint_json"),
          )
          .$if(mutation.kind === "delete", (builder) =>
            builder.select((eb) =>
              eb
                .or([
                  eb(
                    eb.fn.coalesce(eb.fn<number>("octet_length", ["pending_ref"]), eb.val(0)),
                    ">",
                    0,
                  ),
                  eb(
                    eb.fn.coalesce(eb.fn<number>("octet_length", ["journal_json"]), eb.val(0)),
                    ">",
                    0,
                  ),
                ])
                .as("unsettled"),
            ),
          )
          .where("worktree_id", "=", id),
      )
    : undefined;
  if (mutation.kind === "create") {
    if (current || mutation.row.worktree_id !== id) {
      throw new Error("Local workspace binding already exists");
    }
    if (!tableExists(db, table)) {
      db.exec(getOpenClawStateFeatureSchemaSql(table)); // sqlite-allow-raw -- Canonical first-use schema admission.
    }
    return executeSqliteQueryTakeFirstSync(
      db,
      query(db)
        .insertInto(table)
        .values({
          ...mutation.row,
          ...(mutation.row.source_paths_digest ? { source_paths_json: "[]" } : {}),
          revision: 0,
        })
        .returning(["worktree_id", "revision"]),
    );
  }
  if (!current || current.revision !== mutation.revision) {
    throw new Error("Local workspace binding changed");
  }
  if (mutation.kind === "delete") {
    if (current.unsettled) {
      throw new Error("Local workspace has unsettled edits");
    }
    executeSqliteQueryTakeFirstSync(
      db,
      query(db).deleteFrom(table).where("worktree_id", "=", id).returning("worktree_id"),
    );
    return undefined;
  }
  if (mutation.manifest) {
    const { previousRoot, treeRoot } = mutation.manifest;
    if (mutation.manifest.fingerprintsFromCheckpoint) {
      const receipt = current.checkpoint_json
        ? (JSON.parse(current.checkpoint_json) as LocalWorkspaceCheckpointReceipt) // SAFETY: Owner-written checkpoint, selected under the mutation revision.
        : undefined;
      const checkpoint =
        receipt?.kind === "rejected"
          ? receipt.checkpoint
            ? (JSON.parse(receipt.checkpoint) as LocalWorkspaceManifestCheckpoint) // SAFETY: The rejection owner preserves the original checkpoint bytes.
            : undefined
          : receipt;
      if (
        checkpoint?.kind !== "scan" ||
        checkpoint.previousRoot !== previousRoot ||
        checkpoint.resultingRoot !== mutation.manifest.resultingRoot ||
        checkpoint.treeRoot !== treeRoot
      ) {
        throw new Error("Local workspace checkpoint changed before acceptance");
      }
      mutation.manifest.fingerprints = checkpoint.fingerprints;
    }
    if (current.baseline_ref !== previousRoot) {
      throw new Error("Local workspace manifest baseline changed");
    }
    if (!treeRoot) {
      throw new Error("Local workspace tree must be prepared before acceptance");
    }
  }
  return executeSqliteQueryTakeFirstSync(
    db,
    query(db)
      .updateTable(table)
      .set({
        ...mutation.patch,
        ...(mutation.rejectedResult
          ? {
              checkpoint_json: JSON.stringify({
                kind: "rejected",
                ...mutation.rejectedResult,
                checkpoint: current.checkpoint_json ?? null,
              } satisfies Extract<LocalWorkspaceCheckpointReceipt, { kind: "rejected" }>),
            }
          : {}),
        ...(mutation.manifest
          ? {
              baseline_ref: mutation.manifest.resultingRoot,
              baseline_json: null,
              tree_root_digest: localWorkspaceDigestBytes(mutation.manifest.treeRoot!),
              ...localWorkspaceFingerprintPatch(mutation.manifest.fingerprints),
            }
          : {}),
        ...(mutation.patch.source_paths_digest ? { source_paths_json: "[]" } : {}),
        worktree_id: id,
        revision: current.revision + 1,
      })
      .where("worktree_id", "=", id)
      .returning(["worktree_id", "revision"]),
  );
}

export function readLocalWorkspaceProjectionByPathInDatabase(
  db: EngineConnection,
  projectionPath: string,
) {
  if (!getAdmittedSqlSchemaFacts(db)) {
    throw new Error("Local workspace lookup requires admitted schema facts.");
  }
  if (!tableExists(db, table)) {
    return null;
  }
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      query(db)
        .selectFrom(table)
        .select(["worktree_id", "agent_id", "session_key", "session_id", "lifecycle_revision"])
        .where("projection_path", "=", projectionPath),
    ) ?? null
  );
}

export function assertLocalWorkspacePersistentExecutionCurrentInDatabase(
  db: EngineConnection,
  expected: {
    workspaceDir: string;
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  },
): void {
  const row = readLocalWorkspaceProjectionByPathInDatabase(db, expected.workspaceDir);
  if (
    !row ||
    row.agent_id !== expected.agentId ||
    row.session_key !== expected.sessionKey ||
    row.session_id !== expected.sessionId ||
    row.lifecycle_revision !== (expected.lifecycleRevision ?? null)
  ) {
    throw new Error(
      "Managed sandbox projection ownership changed; persistent execution must stop.",
    );
  }
  assertWorktreePersistentExecutionCurrentInDatabase(db, row.worktree_id);
}

export const localWorkspaceReadOperations = {
  "localWorkspace.readBacking": (input: { id: string }, db: EngineConnection) => {
    const row = tableExists(db, table)
      ? executeSqliteQueryTakeFirstSync(
          db,
          query(db)
            .selectFrom(table)
            .select(["session_key", "projection_path", "baseline_ref", "pending_ref"])
            .select((eb) =>
              eb
                .case()
                .when(
                  eb.and([eb("pending_target", "=", "canonical"), eb("journal_json", "is", null)]),
                )
                .then(eb.ref("checkpoint_json"))
                .else(null)
                .end()
                .as("pending"),
            )
            .where("worktree_id", "=", input.id),
        )
      : undefined;
    // Parse in the storage worker so previews never transfer the checkpoint's tree.
    const checkpoint =
      row?.pending && row.pending_ref
        ? (JSON.parse(row.pending) as LocalWorkspaceCheckpointReceipt) // SAFETY: Owner-written checkpoint.
        : undefined;
    return {
      type: "localWorkspace.readBacking" as const,
      row: row && {
        session_key: row.session_key,
        projection_path: row.projection_path,
        baseline_ref: row.baseline_ref,
        pending:
          row.pending_ref &&
          checkpoint?.kind === "scan" &&
          checkpoint.previousRoot === row.baseline_ref
            ? {
                ref: row.pending_ref,
                fileResolutions: checkpoint.fileResolutions,
                baseManifestRef: checkpoint.baseManifestRef,
                currentManifestRef: checkpoint.currentManifestRef,
                buildCacheInputs: checkpoint.buildCacheInputs,
              }
            : undefined,
      },
    };
  },
  "localWorkspace.sweepCandidates": (input: { epoch: number }, db: EngineConnection) => ({
    type: "localWorkspace.sweepCandidates" as const,
    candidates: readLocalWorkspaceSweepCandidates(db, input.epoch),
  }),
  "localWorkspace.reviewBase": (input: { id: string }, db: EngineConnection) => ({
    type: "localWorkspace.reviewBase" as const,
    row: tableExists(db, table)
      ? executeSqliteQueryTakeFirstSync(
          db,
          query(db)
            .selectFrom(table)
            .select(["worktree_id", "agent_id", "session_key", "session_id", "base_commit"])
            .where("worktree_id", "=", input.id),
        )
      : undefined,
  }),
  "localWorkspace.byProjectionPath": (input: { projectionPath: string }, db: EngineConnection) => ({
    type: "localWorkspace.byProjectionPath" as const,
    projection: readLocalWorkspaceProjectionByPathInDatabase(db, input.projectionPath),
  }),
  "localWorkspace.exists": (input: { id: string }, db: EngineConnection) => ({
    type: "localWorkspace.exists" as const,
    exists: hasLocalWorkspaceProjectionInDatabase(db, input.id),
  }),
  "localWorkspace.get": (input: { id: string; checkLegacy?: boolean }, db: EngineConnection) => {
    const row = readLocalWorkspaceProjectionInDatabase(db, input.id);
    const hasLegacyNodes =
      input.checkLegacy && row?.tree_root_digest
        ? executeSqliteQueryTakeFirstSync(
            db,
            query(db)
              .selectFrom(nodes)
              .select("worktree_id")
              .where("worktree_id", "=", input.id)
              .limit(1),
          ) !== undefined
        : undefined;
    return { type: "localWorkspace.get" as const, row, hasLegacyNodes };
  },
};
