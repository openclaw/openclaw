/**
 * Read-only plan for the Doctor agent database migration and maintenance
 * (`migrateLegacyMediaPersistence`, then `migrateSessionColdNavigation`).
 *
 * Each condition below is one decision the writing pass acts on, answered per
 * database as work, none or undecidable. The plan opens agent databases read-only
 * only: no read-write open, lease, seal invalidation, write transaction, file
 * creation by its own code, or copy. A condition it cannot read is undecidable,
 * and only an all-`none` plan lets a caller skip a database.
 */
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import { storeReadsNeedCopies } from "../commands/doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import { resolveSqliteTranscriptArchiveDirectory } from "../config/sessions/session-accessor.sqlite-scope.js";
import { isArtifactPreservingStateRead } from "../state/artifact-preserving-state-reads.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { agentDatabaseLifecycle } from "../state/openclaw-agent-db-lifecycle.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import { compareAgentSchemaMetadata } from "../state/openclaw-agent-db-metadata-write.js";
import { agentDatabasePermissionsNeedRepair } from "../state/openclaw-agent-db-permissions.js";
import { openOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly-open.js";
import {
  invalidateRegisteredAgentDatabasesMemo,
  listOpenClawRegisteredAgentDatabases,
} from "../state/openclaw-agent-db-registry-listing.js";
import {
  assertOpenClawAgentCurrentRuntimeSchema,
  hasPendingCurrentVersionAgentDatabaseMigration,
  hasPendingSessionKeyContractSchema,
} from "../state/openclaw-agent-db-schema-helpers.js";
import {
  hasPendingSessionAdditiveSchema,
  hasPendingSessionEntryValidity,
} from "../state/openclaw-agent-db-session-migrations.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../state/openclaw-agent-schema.js";
import { SESSION_TRANSCRIPT_ARCHIVES_TABLE } from "../state/openclaw-agent-session-transcript-archive-schema.js";
import { readOpenClawDatabaseQuarantineFailure } from "../state/openclaw-quarantine-store.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { resolveSchemaMigrationIntegrityCheck } from "../state/schema-migration-backup-scope.js";
import { isTruthyEnvValue } from "./env.js";
import { readSqliteDatabaseIntegrityVerification } from "./sqlite-database-admission.js";
import { findCanonicalSqliteIndexDrift } from "./sqlite-index-schema.js";
import { runSqliteIntegrityOperationInWorker } from "./sqlite-integrity-operation.js";
import { sqliteIntegrityCheckSteps } from "./sqlite-integrity.js";
import { sqlitePlannerStatisticsNeedRefresh } from "./sqlite-planner-statistics.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { createSqliteTableContractReader } from "./sqlite-schema-contract.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import { hasMisplacedAgentDatabaseCopies } from "./state-migrations.agent-owner-recovery.js";
import { hasPendingSessionColdNavigation } from "./state-migrations.cold-navigation.js";
import { transcriptArchiveNeedsMigration } from "./state-migrations.media-persistence-archive-source.js";
import { hasMediaRowsMigrationReceipt } from "./state-migrations.media-persistence-inspection.js";
import {
  listTranscriptArchives,
  prepareAgentDatabaseMigrationDiscovery,
  type AgentDatabaseMigrationTarget,
  type PreparedAgentDatabaseMigrationDiscovery,
} from "./state-migrations.media-persistence-targets.js";
import { transformMediaArchiveContent } from "./state-migrations.media-persistence-transform.js";
import {
  readTranscriptArchiveRecoveryJournal,
  transcriptArchiveFingerprint,
  transcriptArchivePathFor,
} from "./state-migrations.transcript-archive-publication.js";
import {
  MEDIA_ARCHIVE_VERIFICATION_KEY,
  migrateCanonicalTranscriptArchives,
} from "./state-migrations.transcript-directives-archives.js";

/** Inventory decisions taken once, before any database is visited. */
type AgentDatabaseDiscoveryCondition =
  /** Registry removals, pending deletions, held stores, failures or warnings. */
  | "discovery"
  /** A locator selects a database another agent owns (`recoverMisplacedAgentDatabaseCopies`). */
  | "misplaced-copies";

/** Per-database decisions, in the order the writing pass reaches them. */
type AgentDatabaseCondition =
  /** PostgreSQL stores and update-in-progress runs take their own paths. */
  | "engine"
  /** user_version and ownership metadata below, above or out of step with this build. */
  | "schema-version"
  /** Schema ownership metadata that names another agent or is missing. */
  | "schema-owner"
  /** Same-version additive tables, columns, triggers and retired shapes (`ensureAgentSchema`). */
  | "schema-additive"
  /** `session_nodes` rows still classified `entry_valid = 0`. */
  | "entry-validity"
  /** The primary `schema_meta` row apart from its writer app version. */
  | "schema-metadata"
  /** The primary row's writer app version differs from this build's. */
  | "writer-app-version"
  /** Missing or drifted canonical indexes (`repairCanonicalSqliteIndexes`). */
  | "canonical-indexes"
  /** Canonical runtime schema validation after index convergence. */
  | "runtime-schema"
  /** Physical integrity, checked as the writing pass checks it but on a read-only connection. */
  | "integrity"
  /** A process terminal latch or persisted quarantine record to clear. */
  | "quarantine"
  /** Directory and file modes (`ensureOpenClawAgentDatabasePermissions`). */
  | "permissions"
  /** The `agent_databases` row's path and schema version. `last_seen_at` alone is not work. */
  | "registry"
  /** The media rows migration receipt. */
  | "media-rows"
  /** Session entry state the writing pass requires to be prepared first. */
  | "entry-state-preparation"
  /** Canonical archive blobs, their files, the recovery journal and the verification receipt. */
  | "transcript-archives"
  /** Legacy archive files beside the database that still carry Media* fields. */
  | "archive-files"
  /** Planner statistics `PRAGMA optimize` would refresh. */
  | "planner-statistics"
  /** Cold archives without retained navigation (`migrateSessionColdNavigation`). */
  | "cold-navigation";

type AgentDatabaseMaintenancePlan = {
  agentId: string;
  path: string;
  realPath: string;
  conditions: Partial<Record<AgentDatabaseCondition, DoctorMaintenancePending>>;
  pending: DoctorMaintenancePending;
  /** Boot reuses this store's clean-close proof, so the serving Gateway's refreshes wait for it. */
  runtimeRefreshesDeferred: boolean;
};

export type AgentDatabaseMigrationPlan = {
  discovery: Partial<Record<AgentDatabaseDiscoveryCondition, DoctorMaintenancePending>>;
  databases: AgentDatabaseMaintenancePlan[];
  pending: DoctorMaintenancePending;
};

/** The cold navigation pass owns this condition; the media pass owns every other. */
const COLD_NAVIGATION_CONDITIONS: ReadonlySet<string> = new Set<AgentDatabaseCondition>([
  "cold-navigation",
]);

/**
 * Refreshes the serving Gateway already owns: its periodic WAL maintenance refreshes planner
 * statistics (`maintainPeriodic`), and its first open of a store last written by another build
 * rewrites the writer app version (`openOpenClawAgentDatabase`). Neither repairs the store, so
 * boot leaves them to those owners when it can reuse the store's clean-close proof, instead of
 * sending a healthy sealed store through the writing pass and its whole-database check. Without
 * that proof the store keeps the writing pass, whose own check finds and repairs damage once.
 * Statistics on a table whose leftmost b-tree path is unrepresentative never settle: SQLite's
 * optimize reanalyzes such a table on every pass and records the same row count again.
 */
const RUNTIME_REFRESHES = [
  "planner-statistics",
  "writer-app-version",
] as const satisfies readonly AgentDatabaseCondition[];
const RUNTIME_REFRESH_CONDITIONS: ReadonlySet<string> = new Set(RUNTIME_REFRESHES);

function combineAgentDatabasePending(
  answers: Iterable<DoctorMaintenancePending | undefined>,
): DoctorMaintenancePending {
  let combined: DoctorMaintenancePending = "none";
  for (const answer of answers) {
    if (answer === "work") {
      return "work";
    }
    if (answer === "undecidable") {
      combined = "undecidable";
    }
  }
  return combined;
}

/**
 * Whether the media pass may leave this database untouched (every condition but its own none,
 * and the serving Gateway's own refreshes when boot deferred them).
 */
function agentDatabaseMediaPassIsNoop(plan: AgentDatabaseMaintenancePlan): boolean {
  return (
    combineAgentDatabasePending(
      Object.entries(plan.conditions)
        .filter(
          ([condition]) =>
            !COLD_NAVIGATION_CONDITIONS.has(condition) &&
            !(plan.runtimeRefreshesDeferred && RUNTIME_REFRESH_CONDITIONS.has(condition)),
        )
        .map(([, answer]) => answer),
    ) === "none"
  );
}

function decide(work: boolean): DoctorMaintenancePending {
  return work ? "work" : "none";
}

function readCondition(read: () => boolean): DoctorMaintenancePending {
  try {
    return decide(read());
  } catch {
    // The writing pass reports this failure; keep it on that path.
    return "work";
  }
}

async function readAsyncCondition(read: () => Promise<boolean>): Promise<DoctorMaintenancePending> {
  try {
    return decide(await read());
  } catch {
    return "work";
  }
}

function finish(
  target: AgentDatabaseMigrationTarget,
  conditions: AgentDatabaseMaintenancePlan["conditions"],
  runtimeRefreshesDeferred = false,
): AgentDatabaseMaintenancePlan {
  return {
    agentId: target.agentId,
    path: target.path,
    realPath: target.realPath,
    conditions,
    pending: combineAgentDatabasePending(Object.values(conditions)),
    runtimeRefreshesDeferred,
  };
}

/**
 * Without reading archive blobs: whether archive verification would find nothing to do. Every
 * canonical archive's fingerprint, built from its row and its file's metadata the way verification
 * builds it, is in the stored receipt, which names no other archive, and no recovery is pending.
 * Collects the canonical archive paths the legacy-file condition excludes.
 */
function canonicalArchiveReceiptIsCurrent(
  database: DatabaseSync,
  archiveDirectory: string,
  canonicalArchives: Set<string>,
): boolean {
  if (readTranscriptArchiveRecoveryJournal(database) !== undefined) {
    return false;
  }
  const receipt = database // sqlite-allow-raw -- Read-only receipt comparison.
    .prepare("SELECT app_version FROM schema_meta WHERE meta_key = ?")
    // SAFETY: schema_meta.app_version is a nullable TEXT column.
    .get(MEDIA_ARCHIVE_VERIFICATION_KEY) as { app_version: string | null } | undefined;
  const recorded = new Set(receipt?.app_version ? receipt.app_version.split("\n") : []);
  const rows = tableExists(database, SESSION_TRANSCRIPT_ARCHIVES_TABLE)
    ? (database // sqlite-allow-raw -- Archive metadata only; blobs stay unread.
        .prepare("SELECT archive_name, archive_sha256, encoding FROM session_transcript_archives")
        // SAFETY: the three selected columns are NOT NULL TEXT in the canonical schema.
        .all() as Array<{ archive_name: string; archive_sha256: string; encoding: string }>)
    : [];
  for (const row of rows) {
    const archivePath = transcriptArchivePathFor(archiveDirectory, row.archive_name);
    canonicalArchives.add(path.resolve(archivePath));
    // Verification records a missing copy's fingerprint yet still reports it on every pass.
    if (!fs.existsSync(archivePath)) {
      return false;
    }
    const fingerprint = transcriptArchiveFingerprint(archivePath, row.archive_sha256, row.encoding);
    if (fingerprint === undefined || !recorded.has(fingerprint)) {
      return false;
    }
  }
  return recorded.size === rows.length;
}

function readRegisteredAgentDatabases(env: NodeJS.ProcessEnv) {
  try {
    // Doctor discovery must observe registrations committed by another process.
    invalidateRegisteredAgentDatabasesMemo({ env });
    return listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true });
  } catch {
    return undefined;
  }
}

/** Plan one discovered database. Missing, deleted and incognito stores are undecidable. */
async function planAgentDatabaseMaintenance(
  target: AgentDatabaseMigrationTarget,
  context: {
    env: NodeJS.ProcessEnv;
    integrityCheck?: "quick" | "full";
    reuseCleanCloseIntegrity?: boolean;
    prepared?: Pick<
      PreparedAgentDatabaseMigrationDiscovery,
      "versionMigrations" | "preparedTranscriptArchives"
    >;
    registered?: ReturnType<typeof listOpenClawRegisteredAgentDatabases>;
    isSessionEntryStatePrepared?: (target: AgentDatabaseMigrationTarget) => boolean;
  },
): Promise<AgentDatabaseMaintenancePlan> {
  const { env } = context;
  const registered = context.registered ?? readRegisteredAgentDatabases(env);
  const conditions: AgentDatabaseMaintenancePlan["conditions"] = {};
  if (
    agentEngineInput() ||
    isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS) ||
    isArtifactPreservingStateRead("agent", target.path)
  ) {
    conditions.engine = "undecidable";
    return finish(target, conditions);
  }
  conditions.engine = "none";
  if (context.prepared?.versionMigrations?.some((migration) => migration.path === target.path)) {
    // An earlier committed version step defers this database's content repair.
    conditions["schema-version"] = "work";
    return finish(target, conditions);
  }
  conditions["entry-state-preparation"] = decide(
    context.isSessionEntryStatePrepared !== undefined &&
      !context.isSessionEntryStatePrepared(target),
  );
  conditions.quarantine = readCondition(
    () =>
      agentDatabaseLifecycle.terminal.peek(target.path) !== undefined ||
      readOpenClawDatabaseQuarantineFailure("agent", target.path, { env, fresh: true }) !==
        undefined,
  );
  conditions.permissions = readCondition(() =>
    agentDatabasePermissionsNeedRepair(target.path, { agentId: target.agentId, env }),
  );
  conditions.registry =
    registered === undefined
      ? "undecidable"
      : decide(
          !registered.some(
            (entry) =>
              entry.agentId === target.agentId &&
              path.resolve(entry.path) === path.resolve(target.path) &&
              entry.schemaVersion === OPENCLAW_AGENT_SCHEMA_VERSION,
          ),
        );

  let opened: ReturnType<typeof openOpenClawAgentDatabaseReadOnly>;
  try {
    opened = openOpenClawAgentDatabaseReadOnly({ agentId: target.agentId, env, path: target.path });
  } catch {
    // Read admission refuses stores that need writable startup admission or are quarantined.
    conditions["schema-version"] = "work";
    return finish(target, conditions);
  }
  if (!opened.found) {
    // Incognito, deleted, missing or ownerless: the reader cannot vouch for this store.
    conditions["schema-version"] = "undecidable";
    return finish(target, conditions);
  }
  const handle = opened.database;
  try {
    // The engine check above leaves only native SQLite handles here.
    // SAFETY: the engine check above returned early for every non-native store.
    const database = handle.db as DatabaseSync;
    let metadata: ReturnType<typeof assertOpenClawAgentDatabaseOwner>;
    try {
      metadata = assertOpenClawAgentDatabaseOwner(database, {
        agentId: target.agentId,
        pathname: target.path,
      });
    } catch {
      conditions["schema-owner"] = "work";
      return finish(target, conditions);
    }
    conditions["schema-owner"] = "none";
    const userVersion = readSqliteUserVersion(database);
    if (userVersion !== OPENCLAW_AGENT_SCHEMA_VERSION || metadata.schemaVersion !== userVersion) {
      // A newer compatible writer owns its own schema; older versions migrate.
      conditions["schema-version"] =
        userVersion > OPENCLAW_AGENT_SCHEMA_VERSION ? "undecidable" : "work";
      return finish(target, conditions);
    }
    conditions["schema-version"] = "none";
    conditions["schema-additive"] = readCondition(
      () =>
        hasPendingCurrentVersionAgentDatabaseMigration(database) ||
        hasPendingSessionKeyContractSchema(database) ||
        hasPendingSessionAdditiveSchema(database),
    );
    conditions["entry-validity"] = readCondition(() => hasPendingSessionEntryValidity(database));
    let metadataFacts: ReturnType<typeof compareAgentSchemaMetadata> | undefined;
    const readMetadataFacts = () =>
      (metadataFacts ??= compareAgentSchemaMetadata(
        database,
        target.agentId,
        OPENCLAW_AGENT_SCHEMA_VERSION,
        metadata.minReader ?? userVersion,
      ));
    conditions["schema-metadata"] = readCondition(() => !readMetadataFacts().schemaCurrent);
    conditions["writer-app-version"] = readCondition(
      () => !readMetadataFacts().writerVersionCurrent,
    );
    conditions["canonical-indexes"] = readCondition(
      () =>
        findCanonicalSqliteIndexDrift(
          OPENCLAW_AGENT_SCHEMA_SQL,
          target.path,
          createSqliteTableContractReader(database),
        ).length > 0,
    );
    conditions["runtime-schema"] = readCondition(() => {
      assertOpenClawAgentCurrentRuntimeSchema(database, {
        agentId: target.agentId,
        pathname: target.path,
      });
      return false;
    });
    conditions["media-rows"] = readCondition(() => !hasMediaRowsMigrationReceipt(database));
    conditions["planner-statistics"] = readCondition(() =>
      sqlitePlannerStatisticsNeedRefresh(database),
    );
    conditions["cold-navigation"] = readCondition(() => hasPendingSessionColdNavigation(database));
    // Boot can reuse the admission owner's full proof. Explicit Doctor checks current bytes.
    const reusableIntegrityProof =
      context.reuseCleanCloseIntegrity === true &&
      readSqliteDatabaseIntegrityVerification(database) !== undefined;
    // Archive verification and the integrity check read the whole store. Once a cheaper
    // condition sends this database through the writing pass, that pass reads them itself.
    if (!agentDatabaseMediaPassIsNoop(finish(target, conditions, reusableIntegrityProof))) {
      return finish(target, conditions, reusableIntegrityProof);
    }
    const archiveDirectory = resolveSqliteTranscriptArchiveDirectory({
      agentId: target.agentId,
      path: target.path,
    });
    const canonicalArchives = new Set<string>();
    // Deferring a refresh must not trade the writing pass for whole-store reads that pass would
    // repeat: under deferral each expensive condition answers from its cheap proof, and without
    // one answers work unread, which is the writing pass's route and count before deferral.
    const deferring =
      reusableIntegrityProof &&
      RUNTIME_REFRESHES.some((condition) => conditions[condition] !== "none");
    conditions["transcript-archives"] = await readAsyncCondition(async () => {
      if (deferring) {
        return !canonicalArchiveReceiptIsCurrent(database, archiveDirectory, canonicalArchives);
      }
      const verified = await migrateCanonicalTranscriptArchives({
        agentId: target.agentId,
        pathname: target.path,
        database,
        start: { generation: "", sessionId: "" },
        verifyOnly: true,
        verification: {
          key: MEDIA_ARCHIVE_VERIFICATION_KEY,
          prepared: context.prepared?.preparedTranscriptArchives,
        },
        onArchive: (archivePath) => canonicalArchives.add(path.resolve(archivePath)),
        transformLine: transformMediaArchiveContent,
      });
      return verified.pending !== false;
    });
    if (conditions["transcript-archives"] !== "none") {
      return finish(target, conditions, reusableIntegrityProof);
    }
    conditions["archive-files"] = readCondition(() =>
      listTranscriptArchives(archiveDirectory).some(
        (archive) =>
          !canonicalArchives.has(path.resolve(archive)) &&
          (deferring || transcriptArchiveNeedsMigration(archive)),
      ),
    );
    if (conditions["archive-files"] !== "none") {
      return finish(target, conditions, reusableIntegrityProof);
    }
    if (reusableIntegrityProof) {
      conditions.integrity = "none";
      return finish(target, conditions, true);
    }
    conditions.integrity = await readAsyncCondition(async () => {
      const controller = new AbortController();
      await runSqliteIntegrityOperationInWorker(
        sqliteIntegrityCheckSteps(
          database,
          target.path,
          undefined,
          context.integrityCheck
            ? resolveSchemaMigrationIntegrityCheck(
                {
                  kind: "agent",
                  foundVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
                  supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
                },
                context.integrityCheck,
              )
            : {},
        ),
        {
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
          signal: resolveSqliteInspectionSignal() ?? controller.signal,
          beforeResume: () => undefined,
        },
      );
      return false;
    });
    return finish(target, conditions);
  } finally {
    handle.close();
  }
}

/**
 * Plan the agent database migration for every discovered database. `isSessionEntryStatePrepared`
 * is the writing pass's own preparation fact; without it, preparation is not a condition.
 */
export async function planAgentDatabaseMigration(params: {
  env: NodeJS.ProcessEnv;
  configuredAgentDatabaseTargets: readonly { agentId: string; path: string }[];
  preparedDiscovery?: PreparedAgentDatabaseMigrationDiscovery;
  integrityCheck?: "quick" | "full";
  reuseCleanCloseIntegrity?: boolean;
  isSessionEntryStatePrepared?: (target: AgentDatabaseMigrationTarget) => boolean;
}): Promise<AgentDatabaseMigrationPlan> {
  // A migration capture or artifact-preserving read serves stores through copies.
  if (storeReadsNeedCopies()) {
    return { discovery: { discovery: "undecidable" }, databases: [], pending: "undecidable" };
  }
  const prepared = prepareAgentDatabaseMigrationDiscovery({
    env: params.env,
    configuredAgentDatabaseTargets: params.configuredAgentDatabaseTargets,
    preparedDiscovery: params.preparedDiscovery,
  });
  const { discovery } = prepared;
  const discoveryConditions: AgentDatabaseMigrationPlan["discovery"] = {
    discovery: decide(
      discovery.deletionJournal.status === "unavailable" ||
        discovery.registryRemovals.length > 0 ||
        discovery.pendingDeletionTargets.length > 0 ||
        discovery.unverifiedTargets.length > 0 ||
        discovery.failures.length > 0 ||
        discovery.warnings.length > 0,
    ),
    "misplaced-copies": readCondition(() => hasMisplacedAgentDatabaseCopies(discovery.targets)),
  };
  const registered = readRegisteredAgentDatabases(params.env);
  const databases: AgentDatabaseMaintenancePlan[] = [];
  const seen = new Set<string>();
  for (const target of discovery.targets) {
    if (seen.has(target.realPath)) {
      continue;
    }
    seen.add(target.realPath);
    databases.push(
      await planAgentDatabaseMaintenance(target, {
        env: params.env,
        integrityCheck: params.integrityCheck,
        reuseCleanCloseIntegrity: params.reuseCleanCloseIntegrity,
        prepared,
        registered,
        isSessionEntryStatePrepared: params.isSessionEntryStatePrepared,
      }),
    );
  }
  return {
    discovery: discoveryConditions,
    databases,
    pending: combineAgentDatabasePending([
      ...Object.values(discoveryConditions),
      ...databases.map((database) => database.pending),
    ]),
  };
}

/**
 * The media pass's consumer view of the plan: which discovered databases it may leave
 * untouched, and whether that covers the whole inventory. An unreadable plan leaves
 * every database on the writing pass. Traced as `doctor.agent-database-plan`.
 */
export async function planUnchangedAgentDatabases(
  params: Parameters<typeof planAgentDatabaseMigration>[0] & {
    preparedDiscovery: PreparedAgentDatabaseMigrationDiscovery;
  },
): Promise<{
  all: boolean;
  targets: AgentDatabaseMigrationTarget[];
  has: (target: AgentDatabaseMigrationTarget) => boolean;
}> {
  let plan: AgentDatabaseMigrationPlan | undefined;
  const key = (target: { realPath: string; path: string }) => `${target.realPath}\0${target.path}`;
  const unchanged = await measureGatewayBootstrapStep(
    "doctor.agent-database-plan",
    async () => {
      try {
        plan = await planAgentDatabaseMigration(params);
      } catch {
        resolveSqliteInspectionSignal()?.throwIfAborted();
        return new Set<string>();
      }
      return new Set(plan.databases.filter(agentDatabaseMediaPassIsNoop).map(key));
    },
    () => ({
      pending: plan?.pending ?? "undecidable",
      databases: plan?.databases.length ?? 0,
      unchanged: plan?.databases.filter(agentDatabaseMediaPassIsNoop).length ?? 0,
    }),
  );
  const has = (target: AgentDatabaseMigrationTarget) => unchanged.has(key(target));
  // The pass visits the first locator of each physical database.
  const seen = new Set<string>();
  const targets = params.preparedDiscovery.discovery.targets.filter(
    (target) => !seen.has(target.realPath) && Boolean(seen.add(target.realPath)),
  );
  return {
    all:
      plan !== undefined &&
      combineAgentDatabasePending(Object.values(plan.discovery)) === "none" &&
      params.preparedDiscovery.discovery.targets.every(has),
    targets,
    has,
  };
}
