import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Compilable } from "kysely";
import { note } from "../../packages/terminal-core/src/note.js";
import { listSessionEntryKeysReadOnly } from "../config/sessions/session-accessor.js";
import { publishSessionEntryCacheInvalidation } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { attachSessionEntrySnapshots } from "../config/sessions/session-entry-snapshot-values.js";
import { sessionEntrySnapshotColumns } from "../config/sessions/session-entry-snapshots.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTruthyEnvValue } from "../infra/env.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import {
  listExistingAgentDatabaseTargets,
  listFormerAgentDatabaseTargets,
  listUnconfirmedFormerDatabaseTargets,
  resolveTargetSqliteOptions,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { prepareArtifactPreservingSqliteRead } from "../infra/sqlite-snapshot-source.js";
import {
  createLegacyStateMigrationStepReceipt,
  DoctorStateMigrationRefusalError,
} from "../infra/state-migrations.messages.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
  type OpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { runDoctorAgentDatabaseOperationAsync } from "./doctor-agent-database-operation.js";
import {
  deleteRepairJournal,
  readReservedIncognitoKeyRepairState,
  rewriteSharedStateSessionKeys,
  type ReservedKeyRename,
  writeRepairJournal,
} from "./doctor-session-incognito-key-repair-state.js";
import { rewriteDoctorSessionEntries } from "./doctor/shared/session-entry-rewrite.js";

export type ReservedIncognitoKeyRepairReport = {
  found: number;
  repaired: number;
};

class ReservedIncognitoSessionKeyRepairError extends DoctorStateMigrationRefusalError {
  readonly code = "RESERVED_INCOGNITO_SESSION_KEYS";

  constructor(
    message = "Reserved-incognito session keys cannot be repaired in PostgreSQL. Re-adopt from a repaired SQLite source: run openclaw doctor --fix on the SQLite installation, then retry adoption.",
  ) {
    const endpoints = [{ kind: "owner" as const, id: "reserved-incognito-session-keys" }];
    super([
      createLegacyStateMigrationStepReceipt(
        {
          id: "reserved-incognito-session-keys",
          phase: "final",
          source: endpoints,
          target: endpoints,
          requiredness: "required",
          reversibility: "not-applicable",
          refusal: { code: "RESERVED_INCOGNITO_SESSION_KEYS", message },
        },
        { changes: [], warnings: [message], notices: [message] },
      ),
    ]);
  }
}

export async function repairReservedIncognitoSessionKeys(params: {
  apply: boolean;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  targets?: readonly ExistingAgentDatabaseTarget[];
  integrityCheck?: "quick" | "full";
}): Promise<ReservedIncognitoKeyRepairReport> {
  const signal = resolveSqliteInspectionSignal();
  signal?.throwIfAborted();
  const isUpdate = isTruthyEnvValue(params.env.OPENCLAW_UPDATE_IN_PROGRESS);
  const former = listFormerAgentDatabaseTargets(params.cfg, params.env);
  const targets = [
    ...(params.targets ?? listExistingAgentDatabaseTargets(params.cfg, params.env)),
    ...(isUpdate ? [] : former),
  ].map((target) => ({
    target,
    databaseOptions: resolveTargetSqliteOptions(target, params.env),
  }));
  const sharedState = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    (database) => readReservedIncognitoKeyRepairState(database.db),
    { env: params.env },
  );
  const journalRenames = sharedState?.renames ?? [];
  const occupiedKeys = sharedState?.occupiedKeys ?? new Set<string>();
  let hasPostgresAgent = agentEngineInput() !== undefined;
  let inspectionFailed = false;
  const blockedPaths: string[] = [];
  for (const { target, databaseOptions } of targets) {
    const operation = await runDoctorAgentDatabaseOperationAsync({
      agentId: target.agentId,
      path: target.sqlitePath,
      run: async () => {
        await prepareArtifactPreservingSqliteRead(target.sqlitePath, signal);
        return withOpenClawAgentDatabaseReadOnly((database) => {
          hasPostgresAgent ||= isPostgresSqlConnection(database.db);
          return {
            keys: collectOccupiedSessionKeys(database.db),
            blocked: holdsRenameDestination(database.db, journalRenames),
          };
        }, databaseOptions);
      },
    });
    signal?.throwIfAborted();
    if (!operation.ok) {
      inspectionFailed = true;
    } else if (operation.value.found) {
      if (operation.value.value.blocked) {
        blockedPaths.push(target.sqlitePath);
      }
      for (const key of operation.value.value.keys) {
        occupiedKeys.add(key);
      }
    }
  }
  const reservedKeys = new Set([...occupiedKeys].filter(isIncognitoSessionKey));
  const pendingKeys = new Set(reservedKeys);
  for (const rename of journalRenames) {
    pendingKeys.add(rename.from);
  }
  if (pendingKeys.size > 0 && hasPostgresAgent) {
    throw new ReservedIncognitoSessionKeyRepairError();
  }
  if (pendingKeys.size > 0 && inspectionFailed) {
    throw new ReservedIncognitoSessionKeyRepairError(
      "Reserved-incognito session-key repair could not inspect every agent database. Resolve the reported Doctor database warnings, then retry openclaw doctor --fix.",
    );
  }
  if (!params.apply) {
    return { found: pendingKeys.size, repaired: 0 };
  }
  if (reservedKeys.size === 0 && journalRenames.length === 0) {
    return { found: 0, repaired: 0 };
  }

  const unconfirmed = listUnconfirmedFormerDatabaseTargets(params.cfg, params.env);
  for (const { agentId, sqlitePath } of [...(isUpdate ? former : []), ...unconfirmed]) {
    const takesPartLater = former.some((target) => target.sqlitePath === sqlitePath);
    try {
      const read = withOpenClawAgentDatabaseReadOnly(
        (database) =>
          isUpdate
            ? findHeldRenameKeys(database.db, pendingKeys)
            : collectOccupiedSessionKeys(database.db),
        { agentId, env: params.env, path: sqlitePath },
      );
      if (read.found) {
        read.value.forEach((key) => occupiedKeys.add(key));
        if (
          !takesPartLater &&
          ([...pendingKeys].some((key) => read.value.has(key)) ||
            journalRenames.some((rename) => read.value.has(rename.to)))
        ) {
          blockedPaths.push(sqlitePath);
        }
      }
    } catch {
      blockedPaths.push(sqlitePath);
    }
  }
  if (blockedPaths.length > 0) {
    note(
      `Did not rename reserved session keys or their references. These databases cannot take part: ${blockedPaths.join(", ")}. Nothing was changed.`,
      "Doctor warnings",
    );
    return { found: pendingKeys.size, repaired: 0 };
  }

  for (const rename of journalRenames) {
    occupiedKeys.add(rename.to);
  }
  const journalSources = new Set(journalRenames.map((rename) => rename.from));
  const newRenames = planReservedIncognitoKeyRenames(
    [...reservedKeys].filter((key) => !journalSources.has(key)).toSorted(),
    occupiedKeys,
  );
  const renames = [...journalRenames, ...newRenames];
  const renameMap = new Map(renames.map((item) => [item.from, item.to]));
  runOpenClawStateWriteTransaction(
    (database) => writeRepairJournal(database.db, renames),
    { env: params.env },
    { operationLabel: "doctor.journal-reserved-incognito-session-keys" },
  );
  runOpenClawStateWriteTransaction(
    (database) => rewriteSharedStateSessionKeys(database.db, renameMap),
    { env: params.env },
    { operationLabel: "doctor.rename-reserved-incognito-shared-state-keys" },
  );
  for (const { target, databaseOptions } of targets) {
    const wasOpen = isOpenClawAgentDatabaseOpen(target.sqlitePath);
    try {
      runOpenClawAgentWriteTransaction(
        (database) => applyReservedIncognitoKeyRenameColumns(database, renames),
        databaseOptions,
        {
          operationLabel: "doctor.rename-reserved-incognito-session-keys",
          repairAdmission: {
            integrityCheck: params.integrityCheck,
            integrityTables: [
              "session_windows",
              "session_nodes",
              "session_entry_snapshots",
              "conversation_deliveries",
              "session_members",
              "board_tabs",
              "board_widgets",
              "heartbeat_outcomes",
            ],
          },
        },
      );
      rewriteDoctorSessionEntries({
        scope: { agentId: target.agentId, env: params.env, storePath: target.storePath },
        integrityCheck: params.integrityCheck,
        sessionKeys: await listSessionEntryKeysReadOnly({
          agentId: target.agentId,
          env: params.env,
          storePath: target.storePath,
        }),
        transform: (entry) => rewriteSessionEntryKeyFields(entry, renameMap),
      });
    } finally {
      if (!wasOpen) {
        await closeOpenClawAgentDatabaseByPathAsync(target.sqlitePath);
      }
    }
  }
  if (isUpdate && former.length > 0) {
    note(
      "Former agent databases still use the old session keys. Run openclaw doctor --fix to rename them there.",
      "Doctor warnings",
    );
  } else {
    runOpenClawStateWriteTransaction(
      (database) => deleteRepairJournal(database.db),
      { env: params.env },
      { operationLabel: "doctor.complete-reserved-incognito-session-keys" },
    );
  }
  return { found: pendingKeys.size, repaired: renames.length };
}

function findHeldRenameKeys(
  database: EngineConnection,
  pendingKeys: ReadonlySet<string>,
): Set<string> {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  const held = new Set<string>();
  for (const key of pendingKeys) {
    const base = legacyIncognitoSessionKey(key);
    const rows = executeSqliteQuerySync(
      database,
      db
        .selectFrom("session_nodes")
        .select("session_key")
        .where((eb) =>
          eb.or([
            eb("session_key", "=", key),
            eb.and([eb("session_key", ">=", base), eb("session_key", "<", `${base}\uffff`)]),
          ]),
        ),
    ).rows;
    rows.forEach((row) => held.add(row.session_key));
  }
  return held;
}

function holdsRenameDestination(
  database: EngineConnection,
  renames: readonly ReservedKeyRename[],
): boolean {
  if (renames.length === 0) {
    return false;
  }
  const rows = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database)
      .selectFrom("session_nodes")
      .select("session_key")
      .where(
        "session_key",
        "in",
        sqliteStringSet(renames.flatMap((rename) => [rename.from, rename.to])),
      ),
  ).rows;
  const held = new Set(rows.map((row) => row.session_key));
  return renames.some((rename) => held.has(rename.from) && held.has(rename.to));
}

function planReservedIncognitoKeyRenames(
  keys: readonly string[],
  occupied: Set<string>,
): ReservedKeyRename[] {
  return keys.map((key) => {
    const base = legacyIncognitoSessionKey(key);
    const internalEffectsKey = parseAgentSessionKey(key)?.rest.startsWith(
      "internal-session-effects:",
    );
    if (internalEffectsKey && occupied.has(base)) {
      throw new Error(`Cannot repair internal session key because ${base} already exists`);
    }
    let candidate = base;
    let suffix = 1;
    while (occupied.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    occupied.add(candidate);
    return { from: key, to: candidate };
  });
}

function applyReservedIncognitoKeyRenameColumns(
  database: OpenClawAgentDatabase,
  renames: readonly ReservedKeyRename[],
): void {
  if (renames.length === 0) {
    return;
  }
  database.db.exec("PRAGMA defer_foreign_keys = ON;"); // sqlite-allow-raw -- transaction-local FK deferral.
  for (const rename of renames) {
    const affected = executeSqliteQuerySync(
      database.db,
      getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database.db)
        .selectFrom("session_nodes")
        .select("session_key")
        .where((eb) =>
          eb.or([
            eb("session_key", "=", rename.from),
            eb("parent_session_key", "=", rename.from),
            eb("spawned_by", "=", rename.from),
            eb("fork_source_session_key", "=", rename.from),
          ]),
        ),
    ).rows;
    updateSessionKeyColumns(database.db, rename);
    for (const sessionKey of new Set([rename.to, ...affected.map((row) => row.session_key)])) {
      publishSessionEntryCacheInvalidation(database, { sessionKey });
    }
  }
}

function legacyIncognitoSessionKey(sessionKey: string): string {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed || !isIncognitoSessionKey(sessionKey)) {
    throw new Error(`Cannot rename non-incognito session key: ${sessionKey}`);
  }
  return `agent:${parsed.agentId}:${parsed.rest.replace(":incognito-", ":legacy-incognito-")}`;
}

export function listReservedIncognitoKeys(database: EngineConnection): string[] {
  return [...collectOccupiedSessionKeys(database)].filter(isIncognitoSessionKey).toSorted();
}

function collectOccupiedSessionKeys(database: EngineConnection): Set<string> {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  const hasSnapshots = tableExists(database, "session_entry_snapshots");
  const keys = new Set<string>();
  const collectColumns = (query: Compilable<Record<string, string | null>>) => {
    for (const row of executeSqliteQuerySync(database, query).rows) {
      for (const value of Object.values(row)) {
        if (value) {
          keys.add(value);
        }
      }
    }
  };
  collectColumns(
    db.selectFrom("session_windows").select(["session_key", "parent_session_key", "spawned_by"]),
  );
  collectColumns(
    db
      .selectFrom("session_nodes")
      .select(["session_key", "parent_session_key", "spawned_by", "fork_source_session_key"]),
  );
  collectColumns(db.selectFrom("conversation_deliveries").select("source_session_key"));
  collectColumns(db.selectFrom("session_members").select("session_key"));
  if (hasSnapshots) {
    collectColumns(db.selectFrom("session_entry_snapshots").select("session_key"));
  }
  for (const row of iterateSqliteQuerySync(
    database,
    db
      .selectFrom("session_nodes")
      .select("entry_json")
      .$if(hasSnapshots, (query) => query.select(sessionEntrySnapshotColumns)),
  )) {
    try {
      const entry: unknown = JSON.parse(row.entry_json);
      if (isRecord(entry)) {
        collectSessionEntryKeyFields(attachSessionEntrySnapshots(entry, row), keys);
      }
    } catch {}
  }
  collectColumns(db.selectFrom("board_tabs").select("session_key"));
  collectColumns(db.selectFrom("board_widgets").select("session_key"));
  collectColumns(db.selectFrom("heartbeat_outcomes").select(["session_key", "run_session_key"]));
  return keys;
}

function updateSessionKeyColumns(database: EngineConnection, rename: ReservedKeyRename): void {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  for (const [table, column] of [
    ["session_windows", "session_key"],
    ["session_windows", "parent_session_key"],
    ["session_windows", "spawned_by"],
    ["session_nodes", "session_key"],
    ["session_entry_snapshots", "session_key"],
    ["session_nodes", "parent_session_key"],
    ["session_nodes", "spawned_by"],
    ["session_nodes", "fork_source_session_key"],
    ["conversation_deliveries", "source_session_key"],
    ["session_members", "session_key"],
    ["board_tabs", "session_key"],
    ["board_widgets", "session_key"],
    ["heartbeat_outcomes", "session_key"],
    ["heartbeat_outcomes", "run_session_key"],
  ] as const) {
    executeSqliteQuerySync(
      database,
      db.updateTable(table).set(column, rename.to).where(column, "=", rename.from),
    );
  }
}

function rewriteSessionEntryKeyFields<T>(value: T, renames: ReadonlyMap<string, string>): T {
  visitSessionEntryKeyFields(value, (record, key) => {
    const current = record[key];
    if (typeof current === "string") {
      record[key] = renames.get(current) ?? current;
    }
  });
  return value;
}

function collectSessionEntryKeyFields(value: unknown, keys: Set<string>): void {
  visitSessionEntryKeyFields(value, (record, key) => {
    const current = record[key];
    if (typeof current === "string") {
      keys.add(current);
    }
  });
}

function visitSessionEntryKeyFields(
  value: unknown,
  visit: (record: Record<string, unknown>, key: string) => void,
): void {
  if (!isRecord(value)) {
    return;
  }
  for (const key of [
    "heartbeatIsolatedBaseSessionKey",
    "spawnedBy",
    "completionOwnerSessionKey",
    "parentSessionKey",
  ]) {
    visit(value, key);
  }
  if (isRecord(value.forkSource)) {
    visit(value.forkSource, "sessionKey");
  }
  if (Array.isArray(value.compactionCheckpoints)) {
    for (const checkpoint of value.compactionCheckpoints) {
      if (isRecord(checkpoint)) {
        visit(checkpoint, "sessionKey");
      }
    }
  }
  if (isRecord(value.systemPromptReport)) {
    visit(value.systemPromptReport, "sessionKey");
  }
}
