import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { LruCache } from "../infra/lru-cache.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import { SqliteWorkerOpenRefusedError } from "../infra/sqlite-worker-contract.js";
import {
  readDatabasePathIdentitySync,
  type DatabaseFileIdentity,
} from "../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import {
  AgentDatabaseDeletionRefusedError,
  assertAgentDeletionPathFence,
  prepareAgentDeletionPathFence,
} from "./agent-deletion-journal.js";
import {
  TRANSCRIPT_PLANNER_LEASE_PREFIX,
  type AgentLeaseRowIdentity,
  type OpenClawAgentDatabase,
} from "./openclaw-agent-db-contract.js";
import { withExistingAgentLeaseWrite } from "./openclaw-agent-db-existing-write.js";
import {
  isOpenClawAgentDatabasePathCurrent,
  readOpenClawAgentDatabaseIdentity,
} from "./openclaw-agent-db-identity.js";
import {
  agentDatabaseLeaseProvenanceForIdentity,
  createAgentDatabaseLeaseStaleReasonReader,
  mayShareAgentDatabaseFile,
  readAgentDatabaseLeaseProvenance,
} from "./openclaw-agent-db-lease-provenance.js";
import {
  clearAgentDatabaseLeaseVerifications,
  readAgentDatabaseLeases,
} from "./openclaw-agent-db-lease-rows.js";
import { agentDatabaseMaintenanceAuthority as maintenanceAuthority } from "./openclaw-agent-db-maintenance-authority.js";
import {
  invalidateOpenClawAgentDatabaseValidation,
  type OpenClawAgentDatabaseValidation,
} from "./openclaw-agent-db-validation-cache.js";
import { ensureOpenClawQuarantineStore } from "./openclaw-quarantine-store.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import { requireOpenClawStateDatabaseIdentity } from "./openclaw-state-db-cache.js";
import type {
  OpenClawStateDatabase,
  OpenClawStateDatabaseOptions,
} from "./openclaw-state-db-contract.js";
import { ensureAgentDatabaseLeaseSchema } from "./openclaw-state-db-schema-additive.js";
import type { DB as OpenClawStateKyselyDatabase } from "./openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import type { OpenClawStateLeaseContext } from "./openclaw-state-lease-context.js";

const log = createSubsystemLogger("state/agent-db");
const closeReceipts = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseCloseReceipts"),
  () => new LruCache<{ agentId: string; receipt: string; blockingLeaseId?: string }>(128),
  (receipts) => receipts.clear(),
);

type AgentDatabaseLeaseDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "agent_database_leases" | "agent_deletion_journal" | "state_leases"
>;

export const AGENT_DATABASE_MAINTENANCE_LEASE = {
  scope: "core:agent-database-maintenance",
  key: "global",
} as const;

export class OpenClawAgentDatabaseLeaseActiveError extends Error {
  constructor(
    message: string,
    readonly ownerPids: readonly number[] = [],
  ) {
    super(message);
    this.name = "OpenClawAgentDatabaseLeaseActiveError";
  }
}

export function hasAgentDatabaseMaintenanceAuthority(): boolean {
  return maintenanceAuthority.getStore() !== undefined;
}

export function runWithAgentDatabaseMaintenanceAuthority<T>(
  authority: OpenClawStateLeaseContext,
  databasePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const scope = getOpenClawDatabaseMaintenanceScope();
  return maintenanceAuthority.run(
    {
      authority,
      databasePath: path.resolve(databasePath),
      assertScopeCurrent: scope ? () => scope.assertAdmission() : undefined,
    },
    run,
  );
}

export function assertAgentDatabaseMaintenanceAuthorityIfPresent(): void {
  maintenanceAuthority.getStore()?.assertScopeCurrent?.();
  maintenanceAuthority.getStore()?.authority.assertOwned();
}

export function invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(
  pathname: string,
  options?: { keepFullVerification?: boolean },
): void {
  maintenanceAuthority.getStore()?.authority.assertOwned();
  invalidateOpenClawAgentDatabaseValidation(pathname, "a maintenance write");
  revokeSqliteDatabaseAdmissionsForPath(pathname, options);
}

export function renewAgentDatabaseMaintenanceAuthorityIfPresent(): void {
  const authority = maintenanceAuthority.getStore()?.authority;
  if (!authority) {
    return;
  }
  if (!authority.renew) {
    throw new Error("Agent database maintenance authority cannot renew its lease.");
  }
  authority.renew();
}

export type OpenClawAgentIntegrityVerificationReceiver = (
  canReuseRuntimeIntegrity: boolean,
  liveOwnerProvenance?: string,
) => void;

export type PendingAgentDatabaseClaim = AgentLeaseRowIdentity & { provenance: string | null };

export function claimOpenClawAgentDatabaseLease(
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
  leaseId: string = randomUUID(),
  onVerification?: OpenClawAgentIntegrityVerificationReceiver,
  onClaim?: (claim: PendingAgentDatabaseClaim) => void,
): string {
  const agentId = normalizeAgentId(params.agentId);
  const deletionFence = prepareAgentDeletionPathFence(
    { agentId, path: params.path },
    { env: params.env },
  );
  const ownerStartTime = getFileLockProcessStartTime(process.pid);
  const claim = {
    leaseId,
    agentId,
    path: params.path,
    ownerPid: process.pid,
    ownerStartTime,
    provenance: readAgentDatabaseLeaseProvenance(params.path),
  };
  runOpenClawStateWriteTransaction(
    (database) => claimAgentDatabaseLeaseInDatabase(database, claim, deletionFence, onVerification),
    { env: params.env, initializationAgentPaths: [params.path] },
  );
  onClaim?.(claim);
  return leaseId;
}

function claimAgentDatabaseLeaseInDatabase(
  database: OpenClawStateDatabase,
  owner: AgentLeaseRowIdentity & { provenance: string | null },
  deletionFence: ReturnType<typeof prepareAgentDeletionPathFence>,
  onVerification?: OpenClawAgentIntegrityVerificationReceiver,
): void {
  ensureAgentDatabaseLeaseSchema(database.db);
  const db = getNodeSqliteKysely<AgentDatabaseLeaseDatabase>(database.db);
  const maintenance = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("state_leases")
      .select("owner")
      .where("scope", "=", AGENT_DATABASE_MAINTENANCE_LEASE.scope)
      .where("lease_key", "=", AGENT_DATABASE_MAINTENANCE_LEASE.key)
      .where("expires_at", ">", Date.now()),
  );
  const authority = maintenanceAuthority.getStore();
  if (maintenance || authority) {
    throw new Error(
      "Agent database maintenance is in progress; retry after openclaw doctor --fix completes.",
    );
  }
  assertAgentDeletionPathFence(database, deletionFence);
  let hasOtherOwner = false;
  let liveOwnerProvenance: string | undefined;
  const staleReasonFor = createAgentDatabaseLeaseStaleReasonReader();
  for (const held of readAgentDatabaseLeases(database.db)) {
    const sharesFile = mayShareAgentDatabaseFile(held.path, owner.path);
    const staleReason = sharesFile ? staleReasonFor(held) : undefined;
    if (staleReason) {
      log.info(`agent database stale lease: ${staleReason}; previous release not observed`, {
        agentId: held.agent_id,
        leaseId: held.lease_id,
        path: held.path,
        staleReason,
        ownerPid: held.owner_pid,
        ownerStartTime: held.owner_start_time,
      });
      executeSqliteQuerySync(
        database.db,
        db.deleteFrom("agent_database_leases").where("lease_id", "=", held.lease_id),
      );
      reportPriorBootLeaseRelease(database.db, held.lease_id, staleReason);
    } else if (
      sharesFile &&
      held.lease_id !== owner.leaseId &&
      (owner.ownerStartTime === null ||
        held.owner_pid !== owner.ownerPid ||
        held.owner_start_time === null ||
        held.owner_start_time !== owner.ownerStartTime)
    ) {
      hasOtherOwner = true;
      if (
        held.path === owner.path &&
        held.provenance !== null &&
        held.provenance === owner.provenance &&
        held.opened_at > 0 &&
        held.owner_start_time !== null &&
        getFileLockProcessStartTime(held.owner_pid) === held.owner_start_time
      ) {
        liveOwnerProvenance = held.provenance;
      }
    }
  }
  onVerification?.(!hasOtherOwner, liveOwnerProvenance);
  executeSqliteQuerySync(
    database.db,
    db.insertInto("agent_database_leases").values({
      lease_id: owner.leaseId,
      provenance: owner.provenance,
      agent_id: owner.agentId,
      path: owner.path,
      owner_pid: owner.ownerPid,
      owner_start_time: owner.ownerStartTime,
      opened_at: 0,
    }),
  );
}

export function releaseOpenClawAgentDatabaseLease(
  leaseId: string,
  options: OpenClawStateDatabaseOptions & { pendingClaim?: PendingAgentDatabaseClaim } = {},
  closeOutcome?:
    | { path: string; publishSeal: () => boolean }
    | "read-only"
    | "uncheckpointed"
    | "postgres-closed",
  timing?: OpenClawAgentDatabase["closeTiming"],
): string {
  const leaseStartedAt = performance.now();
  const release = (database: EngineConnection) => {
    const db = getNodeSqliteKysely<AgentDatabaseLeaseDatabase>(database);
    const pending = options.pendingClaim;
    const pendingMatch = (
      eb: import("kysely").ExpressionBuilder<AgentDatabaseLeaseDatabase, "agent_database_leases">,
    ) =>
      pending
        ? eb.and([
            eb("agent_id", "=", pending.agentId),
            eb("path", "=", pending.path),
            eb("owner_pid", "=", pending.ownerPid),
            eb(
              "owner_start_time",
              pending.ownerStartTime === null ? "is" : "=",
              pending.ownerStartTime,
            ),
            eb("opened_at", "=", 0),
            eb("provenance", pending.provenance === null ? "is" : "=", pending.provenance),
          ])
        : eb.and([]);
    const held = executeSqliteQueryTakeFirstSync(
      database,
      closeOutcome === undefined
        ? db
            .selectFrom("agent_database_leases")
            .select(["path", "agent_id"])
            .where("lease_id", "=", leaseId)
            .$if(Boolean(pending), (q) => q.where(pendingMatch))
        : db
            .deleteFrom("agent_database_leases")
            .where("lease_id", "=", leaseId)
            .$if(Boolean(pending), (q) => q.where(pendingMatch))
            .returning(["path", "agent_id"]),
    );
    if (closeOutcome === undefined) {
      if (held) {
        clearAgentDatabaseLeaseVerifications(database, held.path, "unhealthy-close");
      }
      executeSqliteQuerySync(
        database,
        db
          .deleteFrom("agent_database_leases")
          .where("lease_id", "=", leaseId)
          .$if(Boolean(pending), (q) => q.where(pendingMatch)),
      );
    }
    let receipt: string;
    let blockingLease: ReturnType<typeof findAgentDatabasePathLease>;
    if (!held) {
      receipt = "lease-not-held";
    } else if (typeof closeOutcome !== "object") {
      receipt =
        closeOutcome === "uncheckpointed"
          ? "checkpoint-incomplete"
          : (closeOutcome ?? "close-unconfirmed");
    } else if (held.path !== closeOutcome.path) {
      receipt = "path-mismatch";
    } else {
      blockingLease = findAgentDatabasePathLease(database, closeOutcome.path);
      receipt = blockingLease
        ? "active-leases"
        : closeOutcome.publishSeal()
          ? "written"
          : "verification-missing";
    }
    const publish = () => {
      const blockingLeaseKind =
        blockingLease &&
        (blockingLease.lease_id.startsWith(TRANSCRIPT_PLANNER_LEASE_PREFIX)
          ? "transcript-planner"
          : blockingLease.opened_at > 0
            ? "agent-database-writer"
            : "unclassified-admission");
      const totalMs = timing ? performance.now() - timing.startedAt : 0;
      const slowClose = totalMs >= 500;
      const phases = slowClose
        ? {
            totalMs: Math.round(totalMs),
            walStopMs: Math.round(timing?.walStopMs ?? 0),
            checkpointMs: Math.round(timing?.checkpointMs ?? 0),
            nativeCloseMs: Math.round(timing?.nativeCloseMs ?? 0),
            leaseReleaseMs: Math.round(performance.now() - leaseStartedAt),
          }
        : undefined;
      const dbHash = phases
        ? createHash("sha256")
            .update(held?.path ?? "unknown")
            .digest("hex")
            .slice(0, 16)
        : undefined;
      if (held) {
        const previous = closeReceipts.get(held.path);
        if (
          !slowClose &&
          previous?.agentId === held.agent_id &&
          previous.receipt === receipt &&
          previous.blockingLeaseId === blockingLease?.lease_id
        ) {
          return;
        }
        closeReceipts.set(held.path, {
          agentId: held.agent_id,
          receipt,
          blockingLeaseId: blockingLease?.lease_id,
        });
      }
      log.info(
        `agent database clean-close receipt: ${receipt}; agent=${held?.agent_id ?? "unknown"}${blockingLease ? `; blockingLeaseId=${blockingLease.lease_id}; ownerPid=${blockingLease.owner_pid}; blockingLeaseKind=${blockingLeaseKind}` : ""}${phases ? `; db=${dbHash}; thread=${threadId}; close=${JSON.stringify(phases)}` : ""}`,
        {
          agentId: held?.agent_id,
          path: held?.path,
          leaseId,
          receipt,
          pid: process.pid,
          threadId,
          ...(phases ? { close: phases } : {}),
          ...(receipt === "checkpoint-incomplete" && timing?.checkpoint
            ? { checkpoint: timing.checkpoint }
            : {}),
          blockingLease: blockingLease && {
            kind: blockingLeaseKind,
            leaseId: blockingLease.lease_id,
            ownerPid: blockingLease.owner_pid,
            ownerStartTime: blockingLease.owner_start_time,
            path: blockingLease.path,
            openedAt: blockingLease.opened_at,
          },
        },
      );
    };
    if (!deferSqlitePostCommitPublication(database, publish)) {
      publish();
    }
    return receipt;
  };
  const maintenance = maintenanceAuthority.getStore();
  const databasePath = path.resolve(
    options.database?.path ?? options.path ?? resolveOpenClawStateSqlitePath(options.env),
  );
  if (maintenance?.databasePath === databasePath) {
    return withExistingAgentLeaseWrite(maintenance.authority, options, release);
  }
  return withEngineStoreAdmission(() =>
    runOpenClawStateWriteTransaction(
      (database) => {
        ensureAgentDatabaseLeaseSchema(database.db);
        return release(database.db);
      },
      typeof closeOutcome === "object"
        ? {
            ...options,
            initializationAgentPaths: [
              ...(options.initializationAgentPaths ?? []),
              closeOutcome.path,
            ],
          }
        : options,
    ),
  );
}

function findAgentDatabasePathLease(database: EngineConnection, pathname: string) {
  return readAgentDatabaseLeases(database).find((held) =>
    mayShareAgentDatabaseFile(held.path, pathname),
  );
}

export function recordOpenClawAgentDatabaseAdmission(
  leaseId: string,
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
  admission?: { handle: OpenClawAgentDatabase; claim: PendingAgentDatabaseClaim },
): void {
  runOpenClawStateWriteTransaction(
    (database) => {
      ensureOpenClawQuarantineStore(params.env ?? process.env);
      const start = getFileLockProcessStartTime(process.pid);
      let openedProvenance: string | null = null;
      if (admission) {
        const { handle, claim } = admission;
        if (
          claim.leaseId !== leaseId ||
          claim.agentId !== params.agentId ||
          claim.path !== params.path ||
          claim.ownerPid !== process.pid ||
          claim.ownerStartTime !== start ||
          handle.agentId !== params.agentId ||
          handle.path !== params.path ||
          !isOpenClawAgentDatabasePathCurrent(handle)
        ) {
          throw new Error(`Agent database open lost its runtime lease: ${params.path}`);
        }
        openedProvenance = agentDatabaseLeaseProvenanceForIdentity(
          readOpenClawAgentDatabaseIdentity(handle).identity,
        );
        if (claim.provenance !== null && claim.provenance !== openedProvenance) {
          throw new Error(`Agent database open lost its file provenance: ${params.path}`);
        }
      }
      const completed = executeSqliteQuerySync(
        database.db,
        getNodeSqliteKysely<AgentDatabaseLeaseDatabase>(database.db)
          .updateTable("agent_database_leases")
          .set({
            opened_at: Date.now(),
            ...(admission && start !== null ? { provenance: openedProvenance } : {}),
          })
          .where("opened_at", "=", 0)
          .where("owner_start_time", start === null ? "is" : "=", start)
          .$if(Boolean(admission), (q) =>
            q.where(
              "provenance",
              admission?.claim.provenance == null ? "is" : "=",
              admission?.claim.provenance ?? null,
            ),
          )
          .where("lease_id", "=", leaseId)
          .where("agent_id", "=", params.agentId)
          .where("path", "=", params.path)
          .where("owner_pid", "=", process.pid),
      );
      if (completed.numAffectedRows !== 1n) {
        throw new Error(`Agent database open lost its runtime lease: ${params.path}`);
      }
    },
    { env: params.env },
    { singleStatement: true },
  );
}

export function assertOpenClawAgentDatabaseLease(
  leaseId: string,
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
): void {
  readOpenClawAgentDatabaseLeaseClaim(leaseId, params);
}

function readOpenClawAgentDatabaseLeaseClaim(
  leaseId: string,
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
) {
  const ownerStartTime = getFileLockProcessStartTime(process.pid);
  const database = openOpenClawStateDatabase({
    env: params.env,
    initializationAgentPaths: [params.path],
  });
  const held = readAgentDatabaseLeases(database.db, leaseId)[0];
  if (
    !held ||
    held.agent_id !== params.agentId ||
    held.path !== params.path ||
    held.owner_pid !== process.pid ||
    (held.owner_start_time !== null &&
      ownerStartTime !== null &&
      held.owner_start_time !== ownerStartTime)
  ) {
    throw new Error(`Agent database open lost its runtime lease: ${params.path}`);
  }
  return { database, held };
}

export type OpenClawAgentDatabaseWorkerLeaseReceipt = ReturnType<
  typeof readOpenClawAgentDatabaseWorkerLeaseReceiptFromClaim
>;

export function prepareOpenClawAgentDatabaseWorkerLease(
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
  sharedDatabase: OpenClawStateDatabase,
  leaseId: string,
): {
  receipt: OpenClawAgentDatabaseWorkerLeaseReceipt;
  provenance: string | null;
  validation?: OpenClawAgentDatabaseValidation;
  existingIdentity?: DatabaseFileIdentity;
  integrityRevoked?: boolean;
  claim(onVerification?: OpenClawAgentIntegrityVerificationReceiver): string;
} {
  const database = { ...sharedDatabase };
  const identity = requireOpenClawStateDatabaseIdentity(database);
  const assertCurrent = () => {
    if (!database.db.isOpen || requireOpenClawStateDatabaseIdentity(database) !== identity) {
      throw new Error("Prepared agent database lease lost its original shared owner");
    }
  };
  assertCurrent();
  const ownerPid = process.pid;
  const provenance = readAgentDatabaseLeaseProvenance(params.path);
  const receipt = Object.freeze({
    leaseId,
    agentId: normalizeAgentId(params.agentId),
    path: path.resolve(params.path),
    ownerPid,
    ownerStartTime: getFileLockProcessStartTime(ownerPid),
    sharedStatePath: database.path,
    sharedStateIdentity: identity.key,
  });
  const options = {
    database,
    path: database.path,
    env: { ...(params.env ?? process.env) },
  };
  return {
    receipt,
    provenance,
    claim(onVerification) {
      assertCurrent();
      const deletionFence = prepareAgentDeletionPathFence(
        { agentId: receipt.agentId, path: receipt.path },
        options,
      );
      try {
        runOpenClawStateWriteTransaction((current) => {
          assertCurrent();
          claimAgentDatabaseLeaseInDatabase(
            current,
            { ...receipt, provenance },
            deletionFence,
            onVerification,
          );
        }, options);
      } catch (error) {
        if (error instanceof AgentDatabaseDeletionRefusedError) {
          throw new SqliteWorkerOpenRefusedError(error);
        }
        throw error;
      }
      return receipt.leaseId;
    },
  };
}

export function readOpenClawAgentDatabaseWorkerLeaseReceiptFromClaim(
  leaseId: string,
  params: { agentId: string; path: string; env?: NodeJS.ProcessEnv },
) {
  const { database, held } = readOpenClawAgentDatabaseLeaseClaim(leaseId, params);
  return {
    leaseId,
    agentId: held.agent_id,
    path: held.path,
    ownerPid: held.owner_pid,
    ownerStartTime: held.owner_start_time,
    sharedStatePath: database.path,
    sharedStateIdentity: readDatabasePathIdentitySync(database.path).key,
  };
}

function reportPriorBootLeaseRelease(
  database: EngineConnection,
  leaseId: string,
  reason: ReturnType<ReturnType<typeof createAgentDatabaseLeaseStaleReasonReader>>,
) {
  if (reason !== "owner-prior-boot") {
    return;
  }
  const publish = () =>
    log.warn(`Released legacy agent database lease ${leaseId} from a prior boot.`);
  if (!deferSqlitePostCommitPublication(database, publish)) {
    publish();
  }
}

export function assertNoOpenClawAgentDatabaseLeases(
  agentIdRaw: string | OpenClawStateLeaseContext,
  options: OpenClawStateDatabaseOptions & { schemaPolicy?: "existing" } = {},
): void {
  if (options.schemaPolicy === "existing") {
    if (typeof agentIdRaw === "string") {
      throw new Error("Existing-schema agent drainage requires a real maintenance owner.");
    }
    return assertNoExistingAgentDatabaseLeases(agentIdRaw, options);
  }
  const maintenance = typeof agentIdRaw === "string" ? undefined : agentIdRaw;
  const agentId = typeof agentIdRaw === "string" ? normalizeAgentId(agentIdRaw) : undefined;
  runOpenClawStateWriteTransaction((database) => {
    maintenance?.assertOwnedInTransaction(database.db);
    ensureAgentDatabaseLeaseSchema(database.db);
    const db = getNodeSqliteKysely<AgentDatabaseLeaseDatabase>(database.db);
    const staleReasonFor = createAgentDatabaseLeaseStaleReasonReader();
    for (const row of readAgentDatabaseLeases(database.db)) {
      const staleReason = staleReasonFor(row);
      if (staleReason) {
        clearAgentDatabaseLeaseVerifications(database.db, row.path, "exited");
        executeSqliteQuerySync(
          database.db,
          db.deleteFrom("agent_database_leases").where("lease_id", "=", row.lease_id),
        );
        reportPriorBootLeaseRelease(database.db, row.lease_id, staleReason);
        continue;
      }
      if (!agentId || row.agent_id === agentId) {
        throw new OpenClawAgentDatabaseLeaseActiveError(
          `Agent ${row.agent_id} database is still open in another process; stop the Gateway and other OpenClaw processes, or reboot, then rerun openclaw doctor --fix.`,
        );
      }
      assertAgentDeletionPathFence(
        database,
        prepareAgentDeletionPathFence(
          { agentId: row.agent_id, path: row.path, fenceAgentId: agentId },
          options,
        ),
      );
    }
  }, options);
}

function assertNoExistingAgentDatabaseLeases(
  maintenance: OpenClawStateLeaseContext,
  options: OpenClawStateDatabaseOptions,
): void {
  withExistingAgentLeaseWrite(maintenance, options, (db) => {
    const query = getNodeSqliteKysely<AgentDatabaseLeaseDatabase>(db);
    const staleReasonFor = createAgentDatabaseLeaseStaleReasonReader();
    for (const row of readAgentDatabaseLeases(db)) {
      const staleReason = staleReasonFor(row);
      if (staleReason) {
        clearAgentDatabaseLeaseVerifications(db, row.path, "exited");
        executeSqliteQuerySync(
          db,
          query.deleteFrom("agent_database_leases").where("lease_id", "=", row.lease_id),
        );
        reportPriorBootLeaseRelease(db, row.lease_id, staleReason);
      } else {
        throw new OpenClawAgentDatabaseLeaseActiveError(
          `Agent ${row.agent_id} database is still open in another process; stop the Gateway and other OpenClaw processes, or reboot, then rerun openclaw doctor --fix.`,
        );
      }
    }
  });
}
