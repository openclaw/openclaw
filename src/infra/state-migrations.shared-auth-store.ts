import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import {
  noteCommittedSharedAuthStoreOwnership,
  SHARED_AUTH_STORE_STATE_KEY,
} from "../agents/auth-profiles/path-resolve.js";
import {
  inspectSharedAuthStoreOwnership,
  prepareSharedAuthStoreOwnershipForNative as resolveSharedAuthStoreOwnership,
} from "../agents/auth-profiles/path-resolve.native.js";
import { resolveSharedMainAuthAgentDir } from "../agents/auth-profiles/shared-main-dir.js";
import {
  hasPendingSharedAuthCleanup,
  inspectSharedAuthLegacyRowsReadOnlyAsync,
  inspectSharedAuthLegacySourceFile,
  readSharedAuthLegacyRowsFromDatabase,
  SharedAuthStoreSourceInspectionError,
  type SharedAuthLegacyRows as AuthRows,
  type SharedAuthLegacyStateRow as StateRow,
  type SharedAuthLegacyStoreRow as StoreRow,
} from "../agents/auth-profiles/shared-store-bootstrap.js";
import {
  closeAuthProfileReadPool,
  resolveAuthProfileDatabaseOwnerId,
} from "../agents/auth-profiles/sqlite.js";
import { resolveLegacyInheritedAuthAgentId } from "../agents/legacy-inherited-auth-dir.js";
import {
  resolveConfiguredAgentDatabaseTargets,
  selectConfiguredAgentDatabaseOwner,
} from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  AgentDatabaseAdmissionError,
  skipUnownedAgentDatabaseCorruption,
} from "../state/agent-database-admission.js";
import { createRetainedAgentDatabaseMatcher } from "../state/agent-deletion-discovery.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import {
  getActiveOpenClawStateDatabaseReadSnapshotAsync,
  withArtifactPreservingStateReads,
  withCurrentOpenClawStateReadScope,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { prepareOpenClawStateReadSource } from "../state/openclaw-state-worker-context.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";
import { isSqliteCorruptionError } from "./sqlite-error-diagnostics.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { withLegacyMigrationStateLock } from "./state-migrations.lock.js";
import {
  recordLegacyMigrationRun,
  recordLegacyMigrationSource,
} from "./state-migrations.receipts.js";
import type { SharedAuthStoreMigrationDetection } from "./state-migrations.shared-auth-store.types.js";
import type { MigrationMessages } from "./state-migrations.types.js";

const MIGRATION_KIND = "shared-auth-store-state-db";
const AUTH_JSON_MIGRATION_KIND = "auth-profile-json-to-sqlite-v2";
const SOURCE_STORE_KEY = "primary";
const TARGET_STORE_KEY = "shared";
const SOURCE_AUTH_TABLES = ["auth_profile_store", "auth_profile_state"] as const;

type SourceAuthDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "auth_profile_store" | "auth_profile_state"
>;
type SharedAuthMigrationDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "config_machine_state" | "migration_runs" | "migration_sources"
>;

type MigrationStage = "copied" | "ownership-flipped" | "completed";

type MigrationSnapshot = {
  env: NodeJS.ProcessEnv;
  sourcePath: string;
  sourceSize: number | null;
  sourceRows: AuthRows;
  now: number;
};

function sourceMigrationKey(sourcePath: string, sourceTable: string): string {
  return `shared-auth-store:${sha256Hex(`${path.resolve(sourcePath)}\0${sourceTable}`)}`;
}

async function readSourceSnapshot(params: {
  env: NodeJS.ProcessEnv;
  sourcePath: string;
  ownerId?: string;
  integrityCheck?: "quick" | "full";
}): Promise<{
  rows: AuthRows;
  size: number | null;
}> {
  const source = inspectSharedAuthLegacySourceFile(params.sourcePath);
  if (source.status === "missing") {
    return { rows: { store: null, state: null }, size: null };
  }
  try {
    const rows = runOpenClawAgentWriteTransaction(
      ({ db }) => readSharedAuthLegacyRowsFromDatabase(db),
      {
        agentId:
          params.ownerId ?? resolveAuthProfileDatabaseOwnerId(path.dirname(params.sourcePath)),
        path: params.sourcePath,
        env: params.env,
      },
      {
        operationLabel: "state-migration.shared-auth-source-read",
        repairAdmission: {
          integrityCheck: params.integrityCheck,
          integrityTables: SOURCE_AUTH_TABLES,
        },
      },
    );
    closeAuthProfileReadPool({ kind: "database", databasePath: params.sourcePath });
    await closeOpenClawAgentDatabaseByPathAsync(params.sourcePath);
    return { rows, size: fs.statSync(params.sourcePath).size };
  } catch (error) {
    throw new SharedAuthStoreSourceInspectionError(params.sourcePath, "read", error);
  }
}

function readTargetRows(database: EngineConnection): AuthRows {
  const db = getNodeSqliteKysely<SharedAuthMigrationDatabase>(database);
  const cells = executeSqliteQuerySync(
    database,
    db
      .selectFrom("config_machine_state")
      .select(["state_key", "value_json", "updated_at_ms"])
      .where("state_key", "in", ["authProfiles.store", "authProfiles.state"]),
  ).rows;
  const store = cells.find((cell) => cell.state_key === "authProfiles.store");
  const state = cells.find((cell) => cell.state_key === "authProfiles.state");
  return {
    store: store ? { store_json: store.value_json, updated_at: store.updated_at_ms } : null,
    state: state ? { state_json: state.value_json, updated_at: state.updated_at_ms } : null,
  };
}

function rowsMatch<T extends StoreRow | StateRow>(left: T, right: T | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function storeConflicts(sourceRow: StoreRow, targetRow: StoreRow): string[] {
  const source = safeParseJsonRecord(sourceRow.store_json);
  const target = safeParseJsonRecord(targetRow.store_json);
  if (
    !source ||
    !target ||
    typeof source.version !== "number" ||
    !Number.isFinite(source.version) ||
    source.version <= 0 ||
    !isRecord(source.profiles) ||
    !isRecord(target.profiles)
  ) {
    return ["invalid credential payload"];
  }
  const conflicts = isDeepStrictEqual({ ...source, profiles: target.profiles }, target)
    ? []
    : ["store metadata differs"];
  for (const id of [
    ...new Set([...Object.keys(source.profiles), ...Object.keys(target.profiles)]),
  ].toSorted()) {
    const inSource = Object.hasOwn(source.profiles, id);
    const inTarget = Object.hasOwn(target.profiles, id);
    if (
      (inSource && !isRecord(source.profiles[id])) ||
      (inTarget && !isRecord(target.profiles[id]))
    ) {
      conflicts.push(`${JSON.stringify(id)}: malformed credential`);
    } else if (inSource && !inTarget) {
      conflicts.push(`${JSON.stringify(id)}: missing from target`);
    } else if (inSource && !isDeepStrictEqual(source.profiles[id], target.profiles[id])) {
      conflicts.push(`${JSON.stringify(id)}: credential differs`);
    }
  }
  return conflicts;
}

function recordMigrationLedger(
  params: Omit<MigrationSnapshot, "env"> & {
    database: EngineConnection;
    stage: MigrationStage;
  },
): void {
  const db = getNodeSqliteKysely<SharedAuthMigrationDatabase>(params.database);
  const entries = [
    {
      sourceTable: "auth_profile_store",
      targetTable: "auth_profile_stores",
      row: params.sourceRows.store,
    },
    {
      sourceTable: "auth_profile_state",
      targetTable: "auth_profile_state",
      row: params.sourceRows.state,
    },
  ].map((entry) => {
    const sourceKey = sourceMigrationKey(params.sourcePath, entry.sourceTable);
    const pending = entry.row
      ? undefined
      : executeSqliteQueryTakeFirstSync(
          params.database,
          db
            .selectFrom("migration_sources")
            .select(["source_sha256", "source_record_count", "source_size_bytes"])
            .where("source_key", "=", sourceKey)
            .where("removed_source", "=", 0),
        );
    return Object.assign(entry, {
      sourceKey,
      sourceSha256: pending?.source_sha256 ?? sha256Hex(JSON.stringify(entry.row)),
      sourceRecordCount: pending?.source_record_count ?? Number(entry.row !== null),
      sourceSizeBytes: pending?.source_size_bytes ?? params.sourceSize,
    });
  });
  const runId = `shared-auth-store:${sha256Hex(entries.map((entry) => entry.sourceSha256).join("")).slice(0, 24)}`;
  recordLegacyMigrationRun(params.database, {
    runId,
    startedAt: params.now,
    finishedAt: params.stage === "completed" ? params.now : null,
    status: params.stage,
    reportJson: JSON.stringify({
      source: MIGRATION_KIND,
      target: "auth_profile_stores,auth_profile_state",
      stage: params.stage,
      importedRecordCount: entries.reduce((count, entry) => count + entry.sourceRecordCount, 0),
    }),
    upsert: true,
  });
  for (const entry of entries) {
    recordLegacyMigrationSource(params.database, {
      sourceKey: entry.sourceKey,
      migrationKind: MIGRATION_KIND,
      sourcePath: params.sourcePath,
      targetTable: entry.targetTable,
      sourceSha256: entry.sourceSha256,
      sourceSizeBytes: entry.sourceSizeBytes,
      sourceRecordCount: entry.sourceRecordCount,
      runId,
      status: params.stage,
      importedAt: params.now,
      reportJson: JSON.stringify({
        source: entry.sourceTable,
        target: entry.targetTable,
        stage: params.stage,
        sourceSha256: entry.sourceSha256,
        importedRecordCount: entry.sourceRecordCount,
      }),
      upsert: true,
    });
  }
  if (params.stage === "completed") {
    executeSqliteQuerySync(
      params.database,
      db
        .updateTable("migration_sources")
        .set({ removed_source: 1 })
        .where(
          "source_key",
          "in",
          entries.map((entry) => entry.sourceKey),
        ),
    );
  }
}

function rewriteAuthJsonMigrationReceipts(
  database: EngineConnection,
  sourceDatabasePath: string,
  targetDatabasePath: string,
): void {
  const db = getNodeSqliteKysely<SharedAuthMigrationDatabase>(database);
  const receipts = executeSqliteQuerySync(
    database,
    db
      .selectFrom("migration_sources")
      .select(["source_key", "last_run_id", "target_table", "report_json"])
      .where("migration_kind", "=", AUTH_JSON_MIGRATION_KIND),
  ).rows;
  for (const receipt of receipts) {
    let report: Record<string, unknown>;
    try {
      report = JSON.parse(receipt.report_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      typeof report.targetDatabasePath !== "string" ||
      path.resolve(report.targetDatabasePath) !== path.resolve(sourceDatabasePath) ||
      (receipt.target_table !== "auth_profile_store" &&
        receipt.target_table !== "auth_profile_state")
    ) {
      continue;
    }
    const targetTable =
      receipt.target_table === "auth_profile_store" ? "auth_profile_stores" : "auth_profile_state";
    const reportJson = JSON.stringify({
      ...report,
      relocatedFromDatabasePath: report.targetDatabasePath,
      targetDatabasePath,
      targetTable,
      targetStoreKey: TARGET_STORE_KEY,
    });
    executeSqliteQuerySync(
      database,
      db
        .updateTable("migration_sources")
        .set({ target_table: targetTable, report_json: reportJson })
        .where("source_key", "=", receipt.source_key),
    );
    executeSqliteQuerySync(
      database,
      db
        .updateTable("migration_runs")
        .set({ report_json: reportJson })
        .where("id", "=", receipt.last_run_id),
    );
  }
}

function copyRowsToState(params: MigrationSnapshot): AuthRows {
  return runOpenClawStateWriteTransaction(
    ({ db: database, path: targetDatabasePath }) => {
      const db = getNodeSqliteKysely<SharedAuthMigrationDatabase>(database);
      const target = readTargetRows(database);
      const conflicts =
        params.sourceRows.store && target.store && !rowsMatch(params.sourceRows.store, target.store)
          ? storeConflicts(params.sourceRows.store, target.store).map(
              (detail) =>
                `auth_profile_store[primary] -> config_machine_state[authProfiles.store]: ${detail}`,
            )
          : [];
      if (
        params.sourceRows.state &&
        target.state &&
        !rowsMatch(params.sourceRows.state, target.state)
      ) {
        conflicts.push(
          "auth_profile_state[primary] -> config_machine_state[authProfiles.state]: runtime state or timestamp differs",
        );
      }
      if (conflicts.length > 0) {
        throw new Error(
          `shared auth rows conflict with the relocation target: ${conflicts.join("; ")}. Back up source ${JSON.stringify(params.sourcePath)} and target ${JSON.stringify(targetDatabasePath)} with OpenClaw stopped. Preserve target-only profiles, copy missing source profiles into the target, and reconcile differing entries/metadata/state locally; then rerun openclaw doctor --fix. No auth rows were changed.`,
        );
      }
      if (params.sourceRows.store && !target.store) {
        executeSqliteQuerySync(
          database,
          db.insertInto("config_machine_state").values({
            state_key: "authProfiles.store",
            value_json: params.sourceRows.store.store_json,
            updated_at_ms: params.sourceRows.store.updated_at,
          }),
        );
      }
      if (params.sourceRows.state && !target.state) {
        executeSqliteQuerySync(
          database,
          db.insertInto("config_machine_state").values({
            state_key: "authProfiles.state",
            value_json: params.sourceRows.state.state_json,
            updated_at_ms: params.sourceRows.state.updated_at,
          }),
        );
      }
      rewriteAuthJsonMigrationReceipts(database, params.sourcePath, targetDatabasePath);
      recordMigrationLedger({ ...params, database, stage: "copied" });
      return {
        store: target.store ?? params.sourceRows.store,
        state: target.state ?? params.sourceRows.state,
      };
    },
    { env: params.env },
    { operationLabel: "state-migration.shared-auth-copy" },
  );
}

function advanceMigration(
  params: MigrationSnapshot & {
    stage: "ownership-flipped" | "completed";
  },
): boolean {
  const flipping = params.stage === "ownership-flipped";
  const flipped = flipping && resolveSharedAuthStoreOwnership(params.env).location !== "state-db";
  runOpenClawStateWriteTransaction(
    ({ db: database }) => {
      if (flipping) {
        const db = getNodeSqliteKysely<SharedAuthMigrationDatabase>(database);
        const ownership = {
          value_json: JSON.stringify({ location: "state-db" }),
          updated_at_ms: params.now,
        };
        executeSqliteQuerySync(
          database,
          db
            .insertInto("config_machine_state")
            .values({ state_key: SHARED_AUTH_STORE_STATE_KEY, ...ownership })
            .onConflict((conflict) => conflict.column("state_key").doUpdateSet(ownership)),
        );
      }
      recordMigrationLedger({ ...params, database });
    },
    { env: params.env },
    {
      operationLabel: flipping
        ? "state-migration.shared-auth-ownership"
        : "state-migration.shared-auth-finalize",
    },
  );
  if (flipping) {
    noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, params.env);
  }
  return flipped;
}

async function cleanupSourceRows(params: {
  env: NodeJS.ProcessEnv;
  sourcePath: string;
  ownerId?: string;
  integrityCheck?: "quick" | "full";
}): Promise<boolean> {
  if (inspectSharedAuthLegacySourceFile(params.sourcePath).status === "missing") {
    return false;
  }
  try {
    const removed = runOpenClawAgentWriteTransaction(
      ({ db: database }) => {
        const db = getNodeSqliteKysely<SourceAuthDatabase>(database);
        const before = readSharedAuthLegacyRowsFromDatabase(database);
        executeSqliteQuerySync(
          database,
          db.deleteFrom("auth_profile_store").where("store_key", "=", SOURCE_STORE_KEY),
        );
        executeSqliteQuerySync(
          database,
          db.deleteFrom("auth_profile_state").where("state_key", "=", SOURCE_STORE_KEY),
        );
        return before.store !== null || before.state !== null;
      },
      {
        agentId:
          params.ownerId ?? resolveAuthProfileDatabaseOwnerId(path.dirname(params.sourcePath)),
        path: params.sourcePath,
        env: params.env,
      },
      {
        operationLabel: "state-migration.shared-auth-cleanup",
        repairAdmission: {
          integrityCheck: params.integrityCheck,
          integrityTables: SOURCE_AUTH_TABLES,
        },
      },
    );
    closeAuthProfileReadPool({ kind: "database", databasePath: params.sourcePath });
    await closeOpenClawAgentDatabaseByPathAsync(params.sourcePath);
    return removed;
  } catch (error) {
    throw new SharedAuthStoreSourceInspectionError(params.sourcePath, "clean", error);
  }
}

export function resolveSharedAuthMigrationSources(
  config: OpenClawConfig | undefined,
  env: NodeJS.ProcessEnv,
): [
  Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">,
  ...Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">[],
] {
  const main = {
    sourcePath: path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"),
  };
  const ownerId = config && normalizeAgentId(resolveLegacyInheritedAuthAgentId(config));
  return !ownerId || ownerId === "main"
    ? [main]
    : [
        main,
        {
          ownerId,
          sourcePath: path.join(
            resolveEffectiveAgentDir(config, ownerId, { env }),
            "openclaw-agent.sqlite",
          ),
        },
      ];
}

function rowsHaveCredentials(rows: AuthRows | undefined): boolean {
  if (!rows?.store) {
    return false;
  }
  const profiles = safeParseJsonRecord(rows.store.store_json)?.profiles;
  return !isRecord(profiles) || Object.keys(profiles).length > 0;
}

export async function readSharedAuthSourceRows(
  source: Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">,
  params: {
    config?: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    skipCorruptAgentStores?: boolean;
    artifactPreservingReadOnly?: boolean;
  },
): Promise<AuthRows | undefined> {
  const behavior =
    params.artifactPreservingReadOnly === undefined
      ? {}
      : { artifactPreservingReadOnly: params.artifactPreservingReadOnly };
  if (!params.skipCorruptAgentStores) {
    return await inspectSharedAuthLegacyRowsReadOnlyAsync(source.sourcePath, behavior);
  }
  const agentId = source.ownerId ?? "main";
  const owner = params.config
    ? selectConfiguredAgentDatabaseOwner(
        resolveConfiguredAgentDatabaseTargets(params.config, { env: params.env }),
        source.sourcePath,
        agentId,
      )
    : agentId;
  try {
    return await inspectSharedAuthLegacyRowsReadOnlyAsync(source.sourcePath, {
      ...behavior,
      ...(owner && { agentId: owner }),
    });
  } catch (error) {
    if (
      !owner &&
      error instanceof SharedAuthStoreSourceInspectionError &&
      isSqliteCorruptionError(error.cause)
    ) {
      skipUnownedAgentDatabaseCorruption(source.sourcePath, error.cause, params.env);
      return undefined;
    }
    throw error;
  }
}

async function retainedSource(source: SharedAuthStoreMigrationDetection, env: NodeJS.ProcessEnv) {
  if (!fs.existsSync(source.sourcePath)) {
    return undefined;
  }
  const signal = resolveSqliteInspectionSignal();
  const authority = prepareOpenClawStateReadSource({
    env,
    path: resolveOpenClawStateSqlitePath(env),
  });
  const retained = await withArtifactPreservingStateReads(() =>
    withOpenClawStateDatabaseReadSnapshot(
      async () => {
        await getActiveOpenClawStateDatabaseReadSnapshotAsync({ env });
        return createRetainedAgentDatabaseMatcher(env, () => [])(
          source.sourcePath,
          source.ownerId ?? "main",
        );
      },
      { env, signal },
    ),
  );
  signal?.throwIfAborted();
  const current = authority.current();
  current.maintenanceScope?.assertAdmission();
  current.admission.assertCurrent();
  return retained;
}

function skipSharedAuthMigration(warning: string): MigrationMessages {
  return {
    changes: [],
    warnings: [warning],
    outcome: "skipped",
    warningDisposition: "recoverable",
  };
}

export async function detectSharedAuthStoreMigration(params: {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  config?: OpenClawConfig;
  doctorOnlyStateMigrations?: boolean;
  artifactPreservingReadOnly?: boolean;
  skipCorruptAgentStores?: boolean;
}): Promise<SharedAuthStoreMigrationDetection> {
  const env = { ...(params.env ?? process.env), OPENCLAW_STATE_DIR: params.stateDir };
  const [main, owner] = resolveSharedAuthMigrationSources(params.config, env);
  let source: SharedAuthStoreMigrationDetection = { ...main, hasLegacy: false };
  if (params.doctorOnlyStateMigrations !== true) {
    return source;
  }
  const readRows = (candidate: Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">) =>
    readSharedAuthSourceRows(candidate, { ...params, env });
  const inspect = () =>
    withOpenClawStateDatabaseReadSnapshot(
      async () => {
        await getActiveOpenClawStateDatabaseReadSnapshotAsync({ env });
        const ownership = params.artifactPreservingReadOnly
          ? inspectSharedAuthStoreOwnership(env)
          : resolveSharedAuthStoreOwnership(env);
        if (
          owner &&
          !isSameOpenClawAgentDatabasePath(owner.sourcePath, source.sourcePath) &&
          (hasPendingSharedAuthCleanup(env, owner.sourcePath, params) ||
            (ownership.location === "legacy-main" && rowsHaveCredentials(await readRows(owner))))
        ) {
          source = { ...owner, hasLegacy: false };
          if (ownership.location === "legacy-main" && rowsHaveCredentials(await readRows(main))) {
            source.conflictingSourcePath = main.sourcePath;
          }
        }
        if (await retainedSource(source, env)) {
          return { ...source, hasLegacy: true, held: true };
        }
        source.hasLegacy =
          ownership.location === "legacy-main" ||
          hasPendingSharedAuthCleanup(env, source.sourcePath, params);
        if (source.hasLegacy && !(await readRows(source))) {
          source.hasLegacy = false;
        }
        return source;
      },
      { env, signal: resolveSqliteInspectionSignal() },
    );
  return (
    params.artifactPreservingReadOnly
      ? withArtifactPreservingStateReads(inspect, { agentDatabases: true })
      : inspect()
  ).catch((error: unknown) => {
    if (params.skipCorruptAgentStores && error instanceof AgentDatabaseAdmissionError) {
      return { ...source, hasLegacy: true, refusal: error };
    }
    throw error;
  });
}

export async function migrateSharedAuthStore(params: {
  detected: SharedAuthStoreMigrationDetection;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  integrityCheck?: "quick" | "full";
}): Promise<MigrationMessages> {
  if (!params.detected.hasLegacy) {
    return { changes: [], warnings: [] };
  }
  const heldWarning = `Shared auth migration skipped: store held for agent ${params.detected.ownerId ?? "main"} at ${sanitizeForLog(params.detected.sourcePath)}; run openclaw doctor --fix after restoring the agent.`;
  if (params.detected.held) {
    return skipSharedAuthMigration(heldWarning);
  }
  if (params.detected.refusal) {
    return skipSharedAuthMigration(
      `Shared auth migration skipped: ${params.detected.refusal.message}`,
    );
  }
  if (params.detected.conflictingSourcePath) {
    return skipSharedAuthMigration(
      `Shared auth migration skipped: configured inheritance owner ${params.detected.ownerId} stores credentials at ${sanitizeForLog(params.detected.sourcePath)}, but ${sanitizeForLog(params.detected.conflictingSourcePath)} also stores credentials. Keep the credentials agents should share in one store, then run openclaw doctor --fix.`,
    );
  }
  return await withLegacyMigrationStateLock({
    stateDir: params.stateDir,
    env: params.env,
    label: "legacy shared auth store",
    releaseLabel: "Shared auth store",
    errorLabel: "Failed relocating the shared auth store",
    beforeRelease: async () => {
      try {
        closeAuthProfileReadPool({
          kind: "database",
          databasePath: params.detected.sourcePath,
        });
      } finally {
        await closeOpenClawAgentDatabaseByPathAsync(params.detected.sourcePath);
      }
    },
    run: async (env) => {
      const readRetained = () =>
        withCurrentOpenClawStateReadScope({ env }, () => retainedSource(params.detected, env));
      const held = await readRetained();
      if (held && held !== "unavailable") {
        return skipSharedAuthMigration(heldWarning);
      }
      const now = params.now?.() ?? Date.now();
      const source = await readSourceSnapshot({
        env,
        sourcePath: params.detected.sourcePath,
        ownerId: params.detected.ownerId,
        integrityCheck: params.integrityCheck,
      });
      const mainHasCredentials =
        params.detected.ownerId &&
        resolveSharedAuthStoreOwnership(env).location === "legacy-main" &&
        rowsHaveCredentials(
          await inspectSharedAuthLegacyRowsReadOnlyAsync(
            path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"),
          ),
        );
      const retained = await readRetained();
      if (retained && retained !== "unavailable") {
        return skipSharedAuthMigration(heldWarning);
      }
      if (mainHasCredentials) {
        return skipSharedAuthMigration(
          "Shared auth migration skipped: main also stores credentials. Keep shared credentials in one store, then run openclaw doctor --fix.",
        );
      }
      const snapshot = {
        env,
        sourcePath: params.detected.sourcePath,
        sourceSize: source.size,
        sourceRows: source.rows,
        now,
      };
      resolveSqliteInspectionSignal()?.throwIfAborted();
      const rows = copyRowsToState(snapshot);
      const ownershipFlipped = advanceMigration({ ...snapshot, stage: "ownership-flipped" });
      const sourceCleaned =
        (source.rows.store !== null || source.rows.state !== null) &&
        (await cleanupSourceRows({
          env,
          sourcePath: params.detected.sourcePath,
          ownerId: params.detected.ownerId,
          integrityCheck: params.integrityCheck,
        }));
      const relocatedRows = rows.store !== null || rows.state !== null || sourceCleaned;
      advanceMigration({ ...snapshot, stage: "completed" });
      return {
        changes: [
          ...(ownershipFlipped && relocatedRows
            ? ["Relocated shared auth profiles into shared SQLite state."]
            : []),
          ...(sourceCleaned && !ownershipFlipped
            ? ["Completed legacy shared auth row cleanup."]
            : []),
        ],
        warnings: [],
        ...(ownershipFlipped && rows.store !== null && !params.detected.ownerId
          ? {
              notices: ["The main agent no longer owns shared credentials and can now be deleted."],
            }
          : {}),
      };
    },
  });
}
