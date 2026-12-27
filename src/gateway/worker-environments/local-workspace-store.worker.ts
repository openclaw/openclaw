import { deserialize } from "node:v8";
import { inflateRawSync } from "node:zlib";
import { assertSandboxStateOwnerPathCurrent } from "../../agents/sandbox/state-owner-path.js";
import { assertWorkspaceFilesystemEvidence } from "../../agents/workspace-state-guard.js";
import { assertWorktreeRegistryPredicates } from "../../agents/worktrees/registry-run-end.worker.js";
import type {
  WorktreeRegistryPredicate,
  WorktreeWorkerAuthority,
} from "../../agents/worktrees/types.js";
import { retryBusyWorkerBegin } from "../../infra/sqlite-worker-admission-retry.js";
import { deferSqliteWorkerCommitReceipt } from "../../infra/sqlite-worker-operation-admission.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { assertOpenClawStateLeasesWorkerOwnedInTransaction } from "../../state/openclaw-state-lease-worker.js";
import type { OpenClawStateLeaseIdentity } from "../../state/openclaw-state-lease.types.js";
import type { WorkerOperationContext } from "../../state/worker-operation-registry.js";
import type { LocalWorkspacePreparation } from "./local-workspace-cas.js";
import {
  beginLocalWorkspaceSweepInDatabase,
  deleteLocalWorkspaceSweepBatchInDatabase,
  finishLocalWorkspaceSweepInDatabase,
  prepareLocalWorkspaceContentInDatabase,
  requestLocalWorkspaceSweepInDatabase,
  pruneLocalWorkspaceLegacyBatchInDatabase,
  type LocalWorkspaceSweepCandidates,
} from "./local-workspace-cas.kernel.js";
import { warnOversizedMutation } from "./local-workspace-mutation-diagnostics.js";
import { mutateLocalWorkspaceProjection } from "./local-workspace-store.kernel.js";
import type { LocalWorkspaceMutation } from "./local-workspace-store.types.js";

export const localWorkspaceOperations = {
  "localWorkspace.prepare": (
    input: { preparation: Uint8Array },
    { open }: WorkerOperationContext,
  ) => {
    // SAFETY: Only the workspace read/scan owner produces these bounded preparation batches.
    const preparation = deserialize(inflateRawSync(input.preparation)) as LocalWorkspacePreparation;
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        const epoch = prepareLocalWorkspaceContentInDatabase(db, preparation);
        requestLocalWorkspaceSweepInDatabase(db, epoch);
        return epoch;
      },
      { database: open() },
    );
  },
  "localWorkspace.pruneLegacy": (input: { id: string }, { open }: WorkerOperationContext) =>
    runOpenClawStateWriteTransaction(
      ({ db }) => pruneLocalWorkspaceLegacyBatchInDatabase(db, input.id),
      { database: open() },
    ),
  "localWorkspace.beginSweep": (_input: Record<string, never>, { open }: WorkerOperationContext) =>
    runOpenClawStateWriteTransaction(({ db }) => beginLocalWorkspaceSweepInDatabase(db), {
      database: open(),
    }),
  "localWorkspace.finishSweep": (input: { epoch: number }, { open }: WorkerOperationContext) =>
    runOpenClawStateWriteTransaction(
      ({ db }) => finishLocalWorkspaceSweepInDatabase(db, input.epoch),
      {
        database: open(),
      },
    ),
  "localWorkspace.sweepBatch": (
    input: { epoch: number; batch: LocalWorkspaceSweepCandidates },
    { open }: WorkerOperationContext,
  ) =>
    runOpenClawStateWriteTransaction(
      ({ db }) => deleteLocalWorkspaceSweepBatchInDatabase(db, input.epoch, input.batch),
      { database: open() },
    ),
  "localWorkspace.mutate": (
    input: Pick<WorktreeWorkerAuthority, "workspaceEvidence" | "stateOwnerPath"> & {
      id: string;
      mutation: LocalWorkspaceMutation | Uint8Array;
      journalPack?: Uint8Array;
      diagnostic?: {
        serializedBytes: number;
        wireBytes: number;
        correlation: Record<string, string>;
      };
      preparationEpoch: number | undefined;
      leases: readonly OpenClawStateLeaseIdentity[];
      predicates?: readonly WorktreeRegistryPredicate[];
    },
    { open }: WorkerOperationContext,
  ) => {
    if (
      !input.leases.some(
        (lease) => lease.scope === "workspace.local-reconciliation" && lease.key === input.id,
      )
    ) {
      throw new Error("Local workspace mutation requires reconciliation custody");
    }
    const mutation: LocalWorkspaceMutation =
      input.mutation instanceof Uint8Array
        ? (deserialize(resolveZstdCodec().decompress(input.mutation)) as LocalWorkspaceMutation) // SAFETY: The workspace owner serialized a LocalWorkspaceMutation.
        : input.mutation;
    if (input.journalPack && mutation.kind === "update") {
      mutation.patch.journal_pack = input.journalPack;
    }
    if (input.diagnostic) {
      warnOversizedMutation(
        mutation,
        input.diagnostic.serializedBytes,
        input.diagnostic.wireBytes,
        input.diagnostic.correlation,
      );
    }
    const database = open();
    return retryBusyWorkerBegin(
      database,
      ({ db }) => {
        const committed =
          mutateLocalWorkspaceProjection(db, input.id, mutation, input.preparationEpoch) ?? null;
        for (const evidence of input.workspaceEvidence ?? []) {
          assertWorkspaceFilesystemEvidence(evidence);
        }
        if (input.stateOwnerPath) {
          assertSandboxStateOwnerPathCurrent(input.stateOwnerPath);
        }
        assertOpenClawStateLeasesWorkerOwnedInTransaction(db, input.leases, "commit");
        assertWorktreeRegistryPredicates(db, input.predicates);
        if (
          mutation.kind === "delete" ||
          (mutation.kind === "update" &&
            (mutation.manifest ||
              mutation.rejectedResult ||
              "tree_root_digest" in mutation.patch ||
              "source_paths_digest" in mutation.patch ||
              "checkpoint_json" in mutation.patch))
        ) {
          requestLocalWorkspaceSweepInDatabase(db);
        }
        deferSqliteWorkerCommitReceipt(db, committed);
        return committed;
      },
      (operation, busyTimeoutMs) =>
        runOpenClawStateWriteTransaction(operation, { database }, { busyTimeoutMs }),
      // Lease renewal can hold the writer for another 400 ms after the first BEGIN times out.
      "extended",
    );
  },
};
