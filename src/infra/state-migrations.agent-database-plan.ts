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
import { hasCurrentAgentSchemaMetadata } from "../state/openclaw-agent-db-metadata-write.js";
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
import { readOpenClawDatabaseQuarantineFailure } from "../state/openclaw-quarantine-store.js";
import { agentReaderFloor } from "../state/openclaw-schema-versions.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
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
  MEDIA_ARCHIVE_VERIFICATION_KEY,
  migrateCanonicalTranscriptArchives,
} from "./state-migrations.transcript-directives-archives.js";

type AgentDatabaseDiscoveryCondition = "discovery" | "misplaced-copies";

type AgentDatabaseCondition =
  | "engine"
  | "schema-version"
  | "schema-owner"
  | "schema-additive"
  | "entry-validity"
  | "schema-metadata"
  | "canonical-indexes"
  | "runtime-schema"
  | "integrity"
  | "quarantine"
  | "permissions"
  | "registry"
  | "media-rows"
  | "entry-state-preparation"
  | "transcript-archives"
  | "archive-files"
  | "planner-statistics"
  | "cold-navigation";

type AgentDatabaseMaintenancePlan = {
  agentId: string;
  path: string;
  realPath: string;
  conditions: Partial<Record<AgentDatabaseCondition, DoctorMaintenancePending>>;
  pending: DoctorMaintenancePending;
};

export type AgentDatabaseMigrationPlan = {
  discovery: Partial<Record<AgentDatabaseDiscoveryCondition, DoctorMaintenancePending>>;
  databases: AgentDatabaseMaintenancePlan[];
  pending: DoctorMaintenancePending;
};

const COLD_NAVIGATION_CONDITIONS: ReadonlySet<string> = new Set<AgentDatabaseCondition>([
  "cold-navigation",
]);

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

function agentDatabaseMediaPassIsNoop(plan: AgentDatabaseMaintenancePlan): boolean {
  return (
    combineAgentDatabasePending(
      Object.entries(plan.conditions)
        .filter(([condition]) => !COLD_NAVIGATION_CONDITIONS.has(condition))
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
): AgentDatabaseMaintenancePlan {
  return {
    agentId: target.agentId,
    path: target.path,
    realPath: target.realPath,
    conditions,
    pending: combineAgentDatabasePending(Object.values(conditions)),
  };
}

function readRegisteredAgentDatabases(env: NodeJS.ProcessEnv) {
  try {
    invalidateRegisteredAgentDatabasesMemo({ env });
    return listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true });
  } catch {
    return undefined;
  }
}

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
    conditions["schema-version"] = "work";
    return finish(target, conditions);
  }
  if (!opened.found) {
    conditions["schema-version"] = "undecidable";
    return finish(target, conditions);
  }
  const handle = opened.database;
  try {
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
    conditions["schema-metadata"] = readCondition(
      () =>
        !hasCurrentAgentSchemaMetadata(
          database,
          target.agentId,
          OPENCLAW_AGENT_SCHEMA_VERSION,
          agentReaderFloor(
            { version: userVersion, minReader: metadata.minReader },
            OPENCLAW_AGENT_SCHEMA_VERSION,
          ),
        ),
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
    if (!agentDatabaseMediaPassIsNoop(finish(target, conditions))) {
      return finish(target, conditions);
    }
    const canonicalArchives = new Set<string>();
    conditions["transcript-archives"] = await readAsyncCondition(async () => {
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
      return finish(target, conditions);
    }
    conditions["archive-files"] = readCondition(() =>
      listTranscriptArchives(
        resolveSqliteTranscriptArchiveDirectory({ agentId: target.agentId, path: target.path }),
      ).some(
        (archive) =>
          !canonicalArchives.has(path.resolve(archive)) && transcriptArchiveNeedsMigration(archive),
      ),
    );
    if (conditions["archive-files"] !== "none") {
      return finish(target, conditions);
    }
    if (context.reuseCleanCloseIntegrity && readSqliteDatabaseIntegrityVerification(database)) {
      conditions.integrity = "none";
      return finish(target, conditions);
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

export async function planAgentDatabaseMigration(params: {
  env: NodeJS.ProcessEnv;
  configuredAgentDatabaseTargets: readonly { agentId: string; path: string }[];
  preparedDiscovery?: PreparedAgentDatabaseMigrationDiscovery;
  integrityCheck?: "quick" | "full";
  reuseCleanCloseIntegrity?: boolean;
  isSessionEntryStatePrepared?: (target: AgentDatabaseMigrationTarget) => boolean;
}): Promise<AgentDatabaseMigrationPlan> {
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
