import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { resolveStateDir } from "../config/paths.js";
import { registerSessionTranscriptSearchSqlite } from "../config/sessions/session-transcript-search-sqlite.js";
import { assertEngineStoreExecutionAllowed } from "../infra/database-engine/admission-scope.js";
import { isGatewayExternallySupervised } from "../infra/gateway-supervision.js";
import { enableNodeSqliteKyselyStatementCache } from "../infra/kysely-sync.js";
import {
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
  supportsNodeSqliteExtensionLoading,
} from "../infra/node-sqlite.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import {
  isPostgresSqlConnection,
  sqlPublicationAnchor,
  type EngineConnection,
} from "../infra/sql-connection.js";
import { readSqliteDatabaseIntegrityVerification } from "../infra/sqlite-database-admission.js";
import { quarantineOrphanedSqliteSidecars } from "../infra/sqlite-files.js";
import {
  isTerminalSqliteIntegrityError,
  type SqliteIntegrityDiagnostics,
  type SqliteIntegrityOperation,
} from "../infra/sqlite-integrity.js";
import { admitSqliteSchema } from "../infra/sqlite-schema-facts.js";
import {
  isSqliteSchemaVersionError,
  readSqliteWriterAppVersion,
} from "../infra/sqlite-user-version.js";
import { prepareSqliteDatabaseDirectory } from "../infra/sqlite-wal-filesystem.js";
import { createSqliteWalReclamationResult } from "../infra/sqlite-wal-reclamation.js";
import {
  configureStateSqliteConnectionPragmas,
  configureSqlitePreSchemaPragmas,
  setSqliteScratchStorage,
  type SqliteWalMaintenance,
} from "../infra/sqlite-wal.js";
import { SqliteWorkerOpenRefusedError } from "../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { VERSION } from "../version.js";
import {
  assertAgentCreationClaimCurrent,
  registerAgentCreationClaimHandle,
  reserveAgentCreationClaimAdmission,
} from "./agent-creation-claim.js";
import {
  AgentDatabaseAdmissionError,
  assertAgentDatabaseAdmitted,
  classifyAgentDatabaseFailure,
} from "./agent-database-admission.js";
import {
  getAgentDeletionDatabaseCleanup,
  registerAgentDeletionDatabaseCleanup,
} from "./agent-deletion-cleanup.js";
import { assertCanonicalSessionValidationSchema } from "./openclaw-agent-canonical-validation-schema.js";
import { createOpenClawAgentDatabaseAdmissionOwner } from "./openclaw-agent-db-admission.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  retainAgentDatabase,
} from "./openclaw-agent-db-borrower.js";
import type {
  OpenClawAgentDatabase,
  OpenClawAgentDatabaseOptions,
  OpenClawAgentDatabaseRegistrationObserver,
  OpenClawAgentDatabaseRepairAdmission,
} from "./openclaw-agent-db-contract.js";
import { agentEngineInput, openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import {
  assertOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
  registerOpenClawAgentDatabaseIdentity,
} from "./openclaw-agent-db-identity.js";
import { readAgentDatabaseLeaseProvenance } from "./openclaw-agent-db-lease-provenance.js";
import {
  hasAgentDatabaseMaintenanceAuthority,
  assertOpenClawAgentDatabaseLease,
  claimOpenClawAgentDatabaseLease,
  recordOpenClawAgentDatabaseAdmission,
  type PendingAgentDatabaseClaim,
  releaseOpenClawAgentDatabaseLease,
  type OpenClawAgentIntegrityVerificationReceiver,
  type prepareOpenClawAgentDatabaseWorkerLease,
} from "./openclaw-agent-db-lease.js";
import {
  agentDatabaseLifecycle as cache,
  startAgentDatabaseOpenTiming,
  recordOpenClawAgentDatabaseOpenFailure,
  closeCachedOpenClawAgentDatabase,
  createAgentDatabaseScopeOwnedClose,
  closeMaintenanceAgentDatabase,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabases,
  refreshAgentDatabaseIdleTimer,
  registerAgentDatabaseHandle,
  retainFailedAgentDatabaseClose,
  revokePendingAgentDatabaseOpen,
  type PendingAgentDatabaseOpen,
} from "./openclaw-agent-db-lifecycle.js";
import { ensureOpenClawAgentDatabasePermissions } from "./openclaw-agent-db-permissions.js";
import { closeIdleOpenClawAgentDatabaseReadOnly } from "./openclaw-agent-db-readonly-scope.js";
import { hasRegisteredOpenClawAgentDatabasePath } from "./openclaw-agent-db-registry-listing.js";
import { registerOpenClawAgentDatabase } from "./openclaw-agent-db-registry.js";
import {
  assertAgentDatabaseResourceAdmission,
  matchesAgentDatabaseReadCandidatePath,
  type OpenClawAgentDatabaseReadCandidateResource,
} from "./openclaw-agent-db-resources.js";
import { agentDatabaseIntegrityBeforeMutationSteps } from "./openclaw-agent-db-schema-admission.js";
import {
  assertCanonicalAgentPersistenceVersion,
  assertCurrentAgentSchemaMetadata,
  assertExistingAgentSchemaOwner,
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-helpers.js";
import { ensureOpenClawAgentSchema } from "./openclaw-agent-db-schema.js";
import { revalidateAgentDatabaseTerminalOpen } from "./openclaw-agent-db-terminal.js";
import {
  adoptOpenClawAgentDatabaseValidation,
  adoptOpenClawAgentDatabaseSchema,
  getOpenClawAgentDatabaseValidation,
  invalidateOpenClawAgentDatabaseValidation,
  publishOpenClawAgentDatabaseSchema,
  hasRevokedOpenClawAgentDatabaseValidation,
  setOpenClawAgentDatabaseValidation,
} from "./openclaw-agent-db-validation-cache.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import { registerOpenClawAgentWalMaintenance } from "./openclaw-agent-db.wal.js";
import { prepareTranscriptV2Storage } from "./openclaw-agent-transcript-v2-schema.js";
import {
  clearOpenClawDatabaseQuarantine,
  readOpenClawDatabaseQuarantineFailure,
} from "./openclaw-quarantine-store.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db-contract.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

export {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "./openclaw-agent-db-contract.js";
export { deferOpenClawAgentPostCommitPublication } from "./openclaw-agent-db-lifecycle.js";
export {
  listOpenClawRegisteredAgentDatabases,
  readOpenClawAgentDatabaseRegistryToken,
} from "./openclaw-agent-db-registry.js";
export { ensureOpenClawAgentDatabaseSchema } from "./openclaw-agent-db-schema.js";
export {
  isIncognitoOpenClawAgentSqlitePath,
  resolveIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.paths.js";

export function clearOpenClawAgentDatabaseOpenFailure(
  pathname: string,
  options: OpenClawStateDatabaseOptions = {},
): boolean {
  const resolvedPath = path.resolve(pathname);
  const cleared = clearOpenClawDatabaseQuarantine(resolvedPath, { env: options.env });
  cache.terminal.clear(resolvedPath);
  return cleared;
}

export type { OpenClawAgentDatabaseWriteAdmission } from "./openclaw-agent-db-admission.js";
export const {
  openOpenClawAgentDatabase,
  openOpenClawAgentDatabaseInWorker,
  runOpenClawAgentWriteTransaction,
  withOpenClawAgentDatabaseAsync,
  withOpenClawAgentDatabaseRuntime,
  withOpenClawAgentDatabaseRuntimeFromExecution,
  withOpenClawAgentDatabaseAdmission,
} = createOpenClawAgentDatabaseAdmissionOwner(openOpenClawAgentDatabaseSteps);

function* openOpenClawAgentDatabaseSteps(
  options: OpenClawAgentDatabaseOptions,
  pending?: PendingAgentDatabaseOpen,
  preparedLease?: ReturnType<typeof prepareOpenClawAgentDatabaseWorkerLease>,
  registrationObserver?: OpenClawAgentDatabaseRegistrationObserver,
  repairAdmission?: OpenClawAgentDatabaseRepairAdmission,
): SqliteIntegrityOperation<OpenClawAgentDatabase> {
  const engineInput = agentEngineInput();
  const integrityCheck = engineInput
    ? undefined
    : (repairAdmission?.integrityCheck ??
      getOpenClawDatabaseMaintenanceScope()?.sqliteIntegrityCheck);
  if (engineInput) {
    assertEngineStoreExecutionAllowed();
  }
  const agentId = normalizeAgentId(options.agentId);
  assertAgentDatabaseAdmitted(agentId, { env: options.env });
  const databaseOptions = { ...options, agentId };
  const pathname = resolveOpenClawAgentSqlitePath(databaseOptions);
  const existingIdentity = preparedLease?.existingIdentity ?? repairAdmission?.expectedIdentity;
  const assertCurrent = (database?: Pick<OpenClawAgentDatabase, "db" | "path">) => {
    repairAdmission?.assertCurrent?.();
    if (existingIdentity) {
      if (database) {
        assertOpenClawAgentDatabaseIdentity(database, existingIdentity);
      } else {
        assertExistingDatabaseIdentity(pathname, existingIdentity.key, existingIdentity.birthtime);
      }
    }
  };
  assertCurrent();
  assertAgentCreationClaimCurrent(databaseOptions);
  getAgentDeletionDatabaseCleanup(databaseOptions)?.assertCurrent();
  const opened = getOpenClawAgentDatabaseIfOpen(databaseOptions);
  if (opened) {
    assertCurrent(opened);
    if (preparedLease) {
      throw new Error("A prepared Worker lease cannot adopt an existing agent database handle");
    }
    if (pending?.workerPrepared) {
      adoptOpenClawAgentDatabaseSchema(opened, true, true);
    }
    return opened;
  }
  assertAgentDatabaseResourceAdmission({ agentId, path: pathname });
  if (!pending) {
    revokePendingAgentDatabaseOpen(pathname);
  }
  const cached = cache.databases.get(pathname);
  const allowExtension = !process.permission && supportsNodeSqliteExtensionLoading();
  if (!existingIdentity) {
    quarantineOrphanedSqliteSidecars(pathname);
  }
  revalidateAgentDatabaseTerminalOpen(pathname);
  const persistedFailure = readOpenClawDatabaseQuarantineFailure("agent", pathname, {
    env: databaseOptions.env,
  });
  if (persistedFailure) {
    recordOpenClawAgentDatabaseOpenFailure(pathname, persistedFailure);
    throw persistedFailure;
  }
  if (cached) {
    closeCachedOpenClawAgentDatabase(cached);
    cache.databases.delete(pathname);
    cache.failures.delete(pathname);
  }
  const leaseEnvironment = {
    ...(options.env ?? process.env),
    OPENCLAW_STATE_DIR: resolveStateDir(options.env ?? process.env),
    ...(isGatewayExternallySupervised(options.env ?? process.env)
      ? { OPENCLAW_SUPERVISOR_MODE: "external" }
      : {}),
  };
  if (
    preparedLease &&
    (preparedLease.receipt.agentId !== agentId || preparedLease.receipt.path !== pathname)
  ) {
    throw new Error("Prepared agent database lease belongs to another store");
  }
  let reuseIntegrity = false;
  let liveOwnerProvenance: string | undefined;
  const diagnostics: SqliteIntegrityDiagnostics = {};
  const validation = pending?.validation ?? preparedLease?.validation;
  const captureVerification: OpenClawAgentIntegrityVerificationReceiver = (
    runtimeIntegrityAllowed,
    admittedFileProvenance,
  ) => {
    reuseIntegrity = runtimeIntegrityAllowed;
    liveOwnerProvenance = admittedFileProvenance;
  };
  const releaseOptions: {
    env: NodeJS.ProcessEnv;
    initializationAgentPaths: string[];
    pendingClaim?: PendingAgentDatabaseClaim;
  } = { env: leaseEnvironment, initializationAgentPaths: [pathname] };
  if (preparedLease) {
    releaseOptions.pendingClaim = {
      ...preparedLease.receipt,
      provenance: preparedLease.provenance,
    };
  }
  assertCurrent();
  const leaseId = preparedLease
    ? preparedLease.claim(captureVerification)
    : claimOpenClawAgentDatabaseLease(
        { agentId, path: pathname, env: leaseEnvironment },
        undefined,
        captureVerification,
        (claim) => {
          releaseOptions.pendingClaim = claim;
        },
      );
  if (pending) {
    pending.assertHeld = () =>
      assertOpenClawAgentDatabaseLease(leaseId, {
        agentId,
        path: pathname,
        env: leaseEnvironment,
      });
  }
  const finishPhase = startAgentDatabaseOpenTiming(
    agentId,
    pathname,
    pending ? "async" : "sync",
    diagnostics,
  );
  let openedDb: EngineConnection | undefined;
  let openedDatabase: OpenClawAgentDatabase | undefined;
  let openedWalMaintenance: SqliteWalMaintenance | undefined;
  let releaseCreationAdmission: (() => void) | undefined;
  try {
    assertCurrent();
    if (preparedLease && !isMainThread) {
      try {
        requestSqliteWorkerOperationAdmission({
          stage: "prepare",
          facts: { kind: "agent-validation-start", lease: preparedLease.receipt },
        });
      } catch (error) {
        throw new SqliteWorkerOpenRefusedError(error);
      }
    }
    if (!existingIdentity) {
      ensureOpenClawAgentDatabasePermissions(pathname, databaseOptions);
      prepareSqliteDatabaseDirectory(pathname);
    }
    closeIdleOpenClawAgentDatabaseReadOnly(pathname);
    const db = openNodeSqliteDatabase(
      existingIdentity ? resolveExistingSqliteFileUri(pathname) : pathname,
      { allowExtension, timeout: engineInput ? undefined : OPENCLAW_SQLITE_BUSY_TIMEOUT_MS },
    );
    openedDb = db;
    registerSessionTranscriptSearchSqlite(db);
    let selected: EngineConnection = db;
    registerOpenClawAgentDatabaseIdentity(db, resolveOpenClawStateSqlitePath(leaseEnvironment));
    assertCurrent({ db, path: pathname });
    if (existingIdentity) {
      ensureOpenClawAgentDatabasePermissions(pathname, databaseOptions);
    }
    db.enableLoadExtension(false);
    enableNodeSqliteKyselyStatementCache(db);
    if (preparedLease) {
      setSqliteScratchStorage(db, "FILE");
    }
    finishPhase("open");
    const validationDatabase = { db, path: pathname, agentId };
    if (validation && !engineInput) {
      adoptOpenClawAgentDatabaseValidation(validationDatabase, validation);
    }
    let isValidatedReopen = Boolean(getOpenClawAgentDatabaseValidation(validationDatabase));
    const reuseAdmittedIntegrity =
      reuseIntegrity || (pending?.workerPrepared === true && pending.integrityRevoked !== true);
    let reusedSchema = false;
    let walMaintenance: SqliteWalMaintenance;
    try {
      if (engineInput) {
        if (pending) {
          releaseCreationAdmission = reserveAgentCreationClaimAdmission(
            pending,
            databaseOptions,
            async () => {
              await closeOpenClawAgentDatabaseByPathAsync(pathname, agentId);
            },
          );
        }
        selected = openAgentEngineStore(
          db,
          agentId,
          pathname,
          false,
          (connection, error) => {
            selected = openedDb = connection;
            throw error;
          },
          Boolean(preparedLease && !isMainThread),
        );
        openedDb = selected;
        prepareTranscriptV2Storage(selected);
        walMaintenance = {
          checkpoint: () => false,
          stop: async () => {},
          reclaimFreePages: createSqliteWalReclamationResult,
          close: () => true,
        };
        const postgresDatabase = { db: selected, path: pathname, agentId };
        if (
          !preparedLease?.validation ||
          preparedLease.integrityRevoked ||
          getOpenClawAgentDatabaseValidation(postgresDatabase)?.receiptId !==
            preparedLease.validation.receiptId ||
          !adoptOpenClawAgentDatabaseSchema(postgresDatabase)
        ) {
          setOpenClawAgentDatabaseValidation(postgresDatabase);
        }
        isValidatedReopen = true;
        reusedSchema = true;
      } else {
        reusedSchema = adoptOpenClawAgentDatabaseSchema(
          validationDatabase,
          reuseAdmittedIntegrity,
          pending?.workerPrepared,
        );
        if (!reusedSchema) {
          admitSqliteSchema(db, (userVersion) => {
            assertSupportedAgentSchemaVersion(db, pathname, userVersion);
          });
        }
        const existingSchema = readExistingAgentSchemaMeta(db);
        assertExistingAgentSchemaOwner(existingSchema, agentId, pathname);
        if (reusedSchema) {
          assertCurrentAgentSchemaMetadata(existingSchema, agentId, pathname);
        }
        if (pending) {
          releaseCreationAdmission = reserveAgentCreationClaimAdmission(
            pending,
            databaseOptions,
            async () => {
              await closeOpenClawAgentDatabaseByPathAsync(pathname, agentId);
            },
          );
        }
        diagnostics.integrityGateReason =
          preparedLease?.integrityRevoked === true ||
          pending?.integrityRevoked === true ||
          hasRevokedOpenClawAgentDatabaseValidation(pathname, validation)
            ? "revoked"
            : reuseIntegrity
              ? "no-proof"
              : "lease-class";
        let verification: { verifiedAt: number } | undefined;
        if (diagnostics.integrityGateReason === "revoked") {
          isValidatedReopen = false;
          reusedSchema = false;
        } else if (reuseIntegrity) {
          verification = readSqliteDatabaseIntegrityVerification(db);
        }
        const requiresCurrentVersionConvergence = yield* agentDatabaseIntegrityBeforeMutationSteps(
          db,
          agentId,
          pathname,
          {
            runtimeAdmission: true,
            diagnostics,
            verification,
            reuseRuntimeIntegrity:
              (isValidatedReopen && reuseAdmittedIntegrity) ||
              (diagnostics.integrityGateReason === "lease-class" &&
                liveOwnerProvenance !== undefined &&
                readAgentDatabaseLeaseProvenance(pathname) === liveOwnerProvenance),
            admittedSchema: reusedSchema,
            integrityCheck,
            integrityTables: repairAdmission?.integrityTables ?? [],
          },
        );
        assertCurrent(validationDatabase);
        if (!diagnostics.integrityGateOutcome || diagnostics.integrityGateOutcome === "cached") {
          delete diagnostics.integrityGateReason;
        }
        if (isValidatedReopen && (!existingSchema || requiresCurrentVersionConvergence)) {
          invalidateOpenClawAgentDatabaseValidation(pathname, "a reopen that must converge");
          isValidatedReopen = false;
        }
        assertCanonicalAgentPersistenceVersion(db, pathname);
        finishPhase("validation");
        configureSqlitePreSchemaPragmas(db, {
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
        });
        const writer =
          preparedLease && !isMainThread ? readOpenClawAgentDatabaseIdentity({ db }) : undefined;
        walMaintenance = configureStateSqliteConnectionPragmas(
          db,
          {
            busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
            autoCheckpointPages: 0,
            databaseLabel: `openclaw-agent:${agentId}`,
            databasePath: pathname,
            foreignKeys: true,
            synchronous: "NORMAL",
          },
          writer && {
            canonicalPath: writer.canonicalPath,
            key: `file:${writer.identity}`,
            birthtime: writer.birthtime,
          },
        );
        openedWalMaintenance = walMaintenance;
        finishPhase("configuration");
        assertCurrent(validationDatabase);
        if (
          !existingSchema ||
          requiresCurrentVersionConvergence ||
          (!isValidatedReopen && readSqliteWriterAppVersion(db) !== VERSION)
        ) {
          ensureOpenClawAgentSchema(
            db,
            agentId,
            pathname,
            undefined,
            undefined,
            undefined,
            false,
            integrityCheck,
          );
        }
        if (prepareTranscriptV2Storage(db)) {
          reusedSchema = false;
        }
        if (preparedLease) {
          setSqliteScratchStorage(db, "MEMORY");
        }
        finishPhase("schema");
        selected = openAgentEngineStore(db, agentId, pathname);
      }
    } catch (err) {
      if (diagnostics.integrityGateOutcome === "failed") {
        finishPhase("validation");
      }
      openedWalMaintenance?.close();
      if (selected.isOpen) {
        selected.close();
      }
      if (isPostgresSqlConnection(selected) && db.isOpen) {
        db.close();
      }
      const current = cache.databases.get(pathname);
      if (!current || current.db === db) {
        invalidateOpenClawAgentDatabaseValidation(pathname, "a failed open");
      }
      const refused = classifyAgentDatabaseFailure(agentId, pathname, err, databaseOptions);
      if (
        !(refused instanceof AgentDatabaseAdmissionError) &&
        err instanceof Error &&
        (isSqliteSchemaVersionError(err) || isTerminalSqliteIntegrityError(err))
      ) {
        recordOpenClawAgentDatabaseOpenFailure(pathname, err);
      }
      throw refused;
    }
    assertCurrent({ db: selected, path: pathname });
    ensureOpenClawAgentDatabasePermissions(pathname, databaseOptions);
    if (!reusedSchema) {
      admitSqliteSchema(db);
      assertCanonicalSessionValidationSchema(db);
    }
    const database = { agentId, db: selected, path: pathname, walMaintenance };
    openedDatabase = database;
    if (hasAgentDatabaseMaintenanceAuthority()) {
      throw new Error(
        "Agent database maintenance is in progress; retry after openclaw doctor --fix completes.",
      );
    }
    registerAgentDeletionDatabaseCleanup(database, databaseOptions)?.registerClose(
      createAgentDatabaseScopeOwnedClose(database, "Agent deletion cleanup"),
    );
    registerAgentCreationClaimHandle(database, databaseOptions)?.registerClose(
      createAgentDatabaseScopeOwnedClose(database, "Agent creation claim"),
    );
    if (
      !isValidatedReopen ||
      !hasRegisteredOpenClawAgentDatabasePath(database, { env: options.env })
    ) {
      assertCurrent(database);
      registerOpenClawAgentDatabase(
        {
          agentId,
          path: pathname,
          env: options.env,
          schemaVersion: readExistingAgentSchemaMeta(selected)?.schemaVersion ?? undefined,
          admittedDb:
            integrityCheck === "quick" && diagnostics.integrityGateOutcome !== "pending"
              ? undefined
              : selected,
        },
        registrationObserver,
      );
    } else if (!reusedSchema) {
      publishOpenClawAgentDatabaseSchema(database);
    }
    cache.terminal.clear(pathname);
    cache.unregisterExitClose ??= registerProcessExitCleanup(closeOpenClawAgentDatabases);
    finishPhase("registration");
    assertCurrent(database);
    if (!releaseOptions.pendingClaim) {
      throw new Error("Agent database open lost its pending claim");
    }
    recordOpenClawAgentDatabaseAdmission(
      leaseId,
      {
        agentId,
        path: pathname,
        env: leaseEnvironment,
      },
      { handle: database, claim: releaseOptions.pendingClaim },
    );
    delete releaseOptions.pendingClaim;
    registerAgentDatabaseHandle(database, leaseId, leaseEnvironment);
    refreshAgentDatabaseIdleTimer(database);
    if (isMainThread) {
      registerOpenClawAgentWalMaintenance(database, leaseEnvironment);
    }
    getOpenClawDatabaseMaintenanceScope()?.own(database.db, "agent-handles", () =>
      closeMaintenanceAgentDatabase(database),
    );
    releaseCreationAdmission?.();
    return database;
  } catch (error) {
    const deferLeaseRelease =
      preparedLease !== undefined && !isMainThread && error instanceof SqliteWorkerOpenRefusedError;
    let closeError: unknown;
    if (openedDatabase) {
      try {
        closeCachedOpenClawAgentDatabase(openedDatabase);
      } catch (caught) {
        closeError = caught;
      }
    }
    if (openedDb && (openedDb.isOpen || sqlPublicationAnchor(openedDb).isOpen)) {
      const successor = cache.databases.get(pathname);
      if (pending && successor && successor.db !== openedDb) {
        const retainedDb = openedDb;
        retainFailedAgentDatabaseClose(agentId, pathname, () => {
          openedWalMaintenance?.close();
          if (retainedDb.isOpen) {
            retainedDb.close();
          }
          const anchor = sqlPublicationAnchor(retainedDb);
          if (isPostgresSqlConnection(retainedDb) && anchor.isOpen) {
            anchor.close();
          }
          releaseOpenClawAgentDatabaseLease(leaseId, releaseOptions);
        });
        throw error;
      }
      invalidateOpenClawAgentDatabaseValidation(pathname, "an open that retained its database");
      const retainedDatabase =
        openedDatabase ??
        ({
          agentId,
          db: openedDb,
          path: pathname,
          walMaintenance: openedWalMaintenance ?? {
            checkpoint: () => false,
            stop: async () => {},
            reclaimFreePages: createSqliteWalReclamationResult,
            close: () => false,
          },
        } satisfies OpenClawAgentDatabase);
      cache.databases.set(pathname, retainedDatabase);
      refreshAgentDatabaseIdleTimer(retainedDatabase);
      cache.leases.set(pathname, {
        leaseId,
        env: leaseEnvironment,
        pendingClaim: releaseOptions.pendingClaim,
      });
      cache.failures.set(pathname, closeError ?? error);
      getOpenClawDatabaseMaintenanceScope()?.own(retainedDatabase.db, "agent-handles", () =>
        closeMaintenanceAgentDatabase(retainedDatabase),
      );
      cache.unregisterExitClose ??= registerProcessExitCleanup(closeOpenClawAgentDatabases);
    } else if (!deferLeaseRelease) {
      const closeOutcome = error instanceof SqliteWorkerOpenRefusedError ? "read-only" : undefined;
      try {
        releaseOpenClawAgentDatabaseLease(leaseId, releaseOptions, closeOutcome);
      } catch (releaseError) {
        retainFailedAgentDatabaseClose(agentId, pathname, () =>
          releaseOpenClawAgentDatabaseLease(leaseId, releaseOptions, closeOutcome),
        );
        throw releaseError;
      }
    }
    throw closeError ?? error;
  }
}

export function borrowOpenClawAgentDatabase(options: OpenClawAgentDatabaseOptions): {
  db: EngineConnection;
  release: () => void;
} {
  const { db } = openOpenClawAgentDatabase(options);
  return { db, release: retainAgentDatabase(db) };
}

export function isOpenClawAgentDatabaseOpen(pathname: string): boolean {
  return cache.databases.get(path.resolve(pathname))?.db.isOpen === true;
}

export function retainOpenClawAgentDatabaseReadCandidates(
  candidates: readonly Pick<OpenClawAgentDatabaseReadCandidateResource, "path" | "scope">[],
  env: NodeJS.ProcessEnv,
): { databases: readonly OpenClawAgentDatabase[]; release: () => void } {
  const retained: Array<{ database: OpenClawAgentDatabase; release: () => void }> = [];
  const release = () => {
    for (const reader of retained.toReversed()) {
      reader.release();
    }
  };
  try {
    for (const database of cache.databases.values()) {
      if (
        !database.db.isOpen ||
        database.db.isTransaction ||
        !candidates.some((candidate) =>
          matchesAgentDatabaseReadCandidatePath(candidate, database.path),
        )
      ) {
        continue;
      }
      let admitted: OpenClawAgentDatabase | undefined;
      try {
        admitted = getOpenClawAgentDatabaseIfOpen({
          agentId: database.agentId,
          path: database.path,
          env,
        });
      } catch {
        continue;
      }
      if (admitted === database) {
        retained.push({ database, release: retainAgentDatabase(database.db) });
      }
    }
    return { databases: retained.map(({ database }) => database), release };
  } catch (error) {
    release();
    throw error;
  }
}

export {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabasesAsync,
  settleOpenClawAgentDatabaseWorkerClose,
} from "./openclaw-agent-db-lifecycle.js";

export { getOpenClawAgentDatabaseIfOpen } from "./openclaw-agent-db-borrower.js";
export { inspectOpenClawAgentDatabaseOwner } from "./openclaw-agent-db-owner-read.js";
