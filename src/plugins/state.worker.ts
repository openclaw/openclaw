import { ZodError } from "zod";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import {
  DeferredPluginMigrationConflictError,
  readDeferredPluginMigrationCompletions,
  readDeferredPluginMigrations,
  recordDeferredPluginMigrationsInTransaction,
  type DeferredPluginMigrationRecordInput,
} from "../infra/deferred-plugin-migrations.js";
import {
  PluginCohortRecoveryWriteBindingSchema,
  type PluginCohortRecoveryWriteBinding,
} from "../infra/update-plugin-cohort-schema.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { assertOpenClawStateLeaseWorkerOwnedInTransaction } from "../state/openclaw-state-lease-worker.js";
import type { OpenClawStateLeaseIdentity } from "../state/openclaw-state-lease.types.js";
import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import {
  readPluginBindingApprovalsInDatabase,
  upsertPluginBindingApprovalInDatabase,
} from "./conversation-binding-state.kernel.js";
import type { PluginBindingApprovalEntry } from "./conversation-binding-state.types.js";
import { withPluginInstallRoots, type PluginInstallRoots } from "./install-root-context.js";
import {
  publishPluginSourceAdmissionInDatabase,
  refreshPersistedInstalledPluginIndexWithLeaseSync,
  restorePersistedInstalledPluginIndexInDatabase,
  writePersistedInstalledPluginIndexToSqlite,
  type InstalledPluginIndexWriteLease,
  type InstalledPluginIndexWriteOperations,
} from "./installed-plugin-index-store-write.js";
import { mutatePluginSnapshotCandidatesInDatabase } from "./installed-plugin-snapshot-candidates.kernel.js";
import { updateInstalledPluginSourceSnapshotsInDatabase } from "./installed-plugin-source-snapshot.worker.js";
import {
  readHostedCatalogSnapshotInDatabase,
  writeHostedCatalogSnapshotInDatabase,
} from "./official-external-plugin-catalog-snapshot-store.kernel.js";
import { HostedCatalogSignedFeedMonotonicityError } from "./official-external-plugin-catalog-source.js";
import type { HostedOfficialExternalPluginCatalogSnapshot } from "./official-external-plugin-catalog.types.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import type { PluginSourceAdmissionPublication } from "./plugin-source-admission.types.js";

function indexWriteLease(identity: OpenClawStateLeaseIdentity): InstalledPluginIndexWriteLease {
  return {
    assertOwnedInTransaction(db, stage = "transaction") {
      assertOpenClawStateLeaseWorkerOwnedInTransaction(db, identity, "write", stage);
    },
  };
}

export const pluginRuntimeOperations = {
  "plugins.metadata.index.snapshotCandidates": (
    input: InstalledPluginIndexWriteOperations["plugins.metadata.index.snapshotCandidates"]["input"],
    { open },
  ): InstalledPluginIndexWriteOperations["plugins.metadata.index.snapshotCandidates"]["output"] =>
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        indexWriteLease(input.identity).assertOwnedInTransaction(db);
        return mutatePluginSnapshotCandidatesInDatabase(db, input);
      },
      { database: open() },
    ),
  "plugins.metadata.index.sourceSnapshots": (
    input: InstalledPluginIndexWriteOperations["plugins.metadata.index.sourceSnapshots"]["input"],
    { open },
  ): InstalledPluginIndexWriteOperations["plugins.metadata.index.sourceSnapshots"]["output"] =>
    withPluginInstallRoots(input.installRoots, () =>
      updateInstalledPluginSourceSnapshotsInDatabase(
        input.changes,
        open(),
        indexWriteLease(input.identity),
      ),
    ),
  "plugins.metadata.index.write": (
    input: InstalledPluginIndexWriteOperations["plugins.metadata.index.write"]["input"],
    { open },
  ): InstalledPluginIndexWriteOperations["plugins.metadata.index.write"]["output"] =>
    withPluginInstallRoots(input.installRoots, () =>
      writePersistedInstalledPluginIndexToSqlite(
        input.index,
        { database: open() },
        indexWriteLease(input.identity),
        false,
        input.pluginCohort,
      ),
    ),
  "plugins.metadata.index.restore": (
    input: InstalledPluginIndexWriteOperations["plugins.metadata.index.restore"]["input"],
    { open },
  ): InstalledPluginIndexWriteOperations["plugins.metadata.index.restore"]["output"] =>
    withPluginInstallRoots(input.installRoots, () =>
      restorePersistedInstalledPluginIndexInDatabase(
        input.index,
        input.expectedRevision,
        open(),
        indexWriteLease(input.identity),
        input.pluginCohort,
      ),
    ),
  "plugins.metadata.index.refresh": (
    input: InstalledPluginIndexWriteOperations["plugins.metadata.index.refresh"]["input"],
    { open },
  ): InstalledPluginIndexWriteOperations["plugins.metadata.index.refresh"]["output"] => {
    const { nowMs, candidates, discovery, ...prepared } = input.prepared;
    const restoreCandidates = (values: NonNullable<typeof candidates>) =>
      values.map(({ candidate, installOwner, ambiguous }) =>
        recordPluginCandidateInstallOwner(candidate, installOwner, ambiguous),
      );
    return withPluginInstallRoots(input.installRoots, () =>
      withPluginCache(createPluginCache(), () => {
        const database = open();
        return refreshPersistedInstalledPluginIndexWithLeaseSync({
          ...prepared,
          env: cloneEnvWithPlatformSemantics(prepared.env),
          candidates: candidates && restoreCandidates(candidates),
          discovery: discovery && {
            candidates: restoreCandidates(discovery.candidates),
            diagnostics: discovery.diagnostics,
          },
          filePath: database.path,
          database,
          ...(nowMs !== undefined ? { now: () => new Date(nowMs) } : {}),
          lease: indexWriteLease(input.identity),
          pluginCohort: input.pluginCohort,
        });
      }),
    );
  },
  "plugins.conversationBindingApprovals.read": (_input: undefined, { open }) =>
    readPluginBindingApprovalsInDatabase(open().db),
  "plugins.conversationBindingApprovals.upsert": (
    input: PluginBindingApprovalEntry,
    { open, stateOptions },
  ) =>
    runOpenClawStateWriteTransaction(({ db }) => upsertPluginBindingApprovalInDatabase(db, input), {
      database: open(),
      ...stateOptions(),
    }),
  "plugins.catalogSnapshot.read": (input: { url: string }, { open }) =>
    readHostedCatalogSnapshotInDatabase(open().db, input.url),
  "plugins.catalogSnapshot.write": (
    input: { snapshot: HostedOfficialExternalPluginCatalogSnapshot; now: number },
    { open, stateOptions },
  ) => {
    const options = { database: open(), ...stateOptions() };
    try {
      runOpenClawStateWriteTransaction(
        ({ db }) => writeHostedCatalogSnapshotInDatabase(db, input.snapshot, input.now),
        options,
        input.snapshot.monotonic?.mode === "signed-feed" ? {} : { singleStatement: true },
      );
      return { ok: true as const };
    } catch (error) {
      if (error instanceof HostedCatalogSignedFeedMonotonicityError) {
        return { ok: false as const, message: error.message };
      }
      throw error;
    }
  },
  "plugins.metadata.sourceAdmission.publish": (
    input: { publication: PluginSourceAdmissionPublication; installRoots: PluginInstallRoots },
    { open, stateOptions },
  ) =>
    withPluginInstallRoots(input.installRoots, () =>
      runOpenClawStateWriteTransaction(
        (database) => publishPluginSourceAdmissionInDatabase(database, input.publication),
        { database: open(), ...stateOptions() },
      ),
    ),
  "plugins.deferredMigrations.record": (
    input: Omit<DeferredPluginMigrationRecordInput, "env"> & {
      identity: OpenClawStateLeaseIdentity;
      pluginCohort?: PluginCohortRecoveryWriteBinding;
    },
    { open, stateOptions },
  ) => {
    const options = { database: open(), ...stateOptions() };
    try {
      return runOpenClawStateWriteTransaction(
        ({ db }) => {
          assertOpenClawStateLeaseWorkerOwnedInTransaction(db, input.identity);
          const transitions = recordDeferredPluginMigrationsInTransaction(
            db,
            input,
            input.pluginCohort && PluginCohortRecoveryWriteBindingSchema.parse(input.pluginCohort),
          );
          assertOpenClawStateLeaseWorkerOwnedInTransaction(db, input.identity, "write", "commit");
          return { kind: "recorded" as const, transitions };
        },
        options,
        { operationLabel: "state.plugin-migration-deferral" },
      );
    } catch (error) {
      if (error instanceof DeferredPluginMigrationConflictError) {
        return { kind: "conflict" as const, pending: error.pending };
      }
      if (error instanceof ZodError) {
        return { kind: "invalid" as const, issues: error.issues };
      }
      throw error;
    }
  },
  "plugins.deferredMigrations.completions.read": (_input: undefined, { stateOptions }) =>
    readDeferredPluginMigrationCompletions(stateOptions()),
  "plugins.deferredMigrations.read": (
    input: { artifactPreservingReadOnly: boolean },
    { stateOptions },
  ) =>
    readDeferredPluginMigrations({
      ...stateOptions(),
      artifactPreservingReadOnly: input.artifactPreservingReadOnly,
    }),
} satisfies WorkerOperationHandlers;
