import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import type { Compilable } from "kysely";
import { note } from "../../packages/terminal-core/src/note.js";
import { listSessionEntryKeysReadOnly } from "../config/sessions/session-accessor.js";
import { publishSessionEntryCacheInvalidation } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { attachSessionEntrySnapshots } from "../config/sessions/session-entry-snapshot-values.js";
import { sessionEntrySnapshotColumns } from "../config/sessions/session-entry-snapshots.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import {
  listExistingAgentDatabaseTargets,
  listFormerDirectoryDatabaseTargets,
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
  const targets = [
    ...(params.targets ?? listExistingAgentDatabaseTargets(params.cfg, params.env)),
    ...listFormerDirectoryDatabaseTargets(params.cfg, params.env),
  ].map((target) => ({
    target,
    databaseOptions: resolveTargetSqliteOptions(target, params.env),
    keys: { referenced: new Set<string>(), stored: new Map<string, Set<string>>() },
  }));
  const sharedState = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    (database) => readReservedIncognitoKeyRepairState(database.db),
    { env: params.env },
  );
  const journalRenames = sharedState?.renames ?? [];
  const occupiedKeys = sharedState?.occupiedKeys ?? new Set<string>();
  const journalSourceByTarget = new Map(journalRenames.map((item) => [item.to, item.from]));
  const currentSessions = new Map<string, Set<string>>();
  const formerSessions = new Map<string, Set<string>>();
  let hasPostgresAgent = agentEngineInput() !== undefined;
  let inspectionFailed = false;
  for (const { target, databaseOptions, keys } of targets) {
    const operation = await runDoctorAgentDatabaseOperationAsync({
      agentId: target.agentId,
      path: target.sqlitePath,
      run: async () => {
        await prepareArtifactPreservingSqliteRead(target.sqlitePath, signal);
        return withOpenClawAgentDatabaseReadOnly((database) => {
          hasPostgresAgent ||= isPostgresSqlConnection(database.db);
          return {
            occupied: collectOccupiedSessionKeys(database.db),
            stored: listStoredSessionGenerations(database.db),
          };
        }, databaseOptions);
      },
    });
    signal?.throwIfAborted();
    if (!operation.ok) {
      inspectionFailed = true;
    } else if (operation.value.found) {
      const { occupied, stored } = operation.value.value;
      const sessions = target.formerDirectory ? formerSessions : currentSessions;
      for (const { session_key: storedKey, session_id: sessionId } of stored) {
        const key = target.formerDirectory
          ? storedKey
          : (journalSourceByTarget.get(storedKey) ?? storedKey);
        if (isIncognitoSessionKey(key)) {
          addSessionGeneration(keys.stored, key, sessionId);
          addSessionGeneration(sessions, key, sessionId);
        }
      }
      for (const key of occupied) {
        occupiedKeys.add(key);
        if (isIncognitoSessionKey(key)) {
          keys.referenced.add(key);
        }
      }
    }
  }
  const reservedKeys = new Set(
    [...occupiedKeys].filter(
      (key) => isIncognitoSessionKey(key) && (currentSessions.has(key) || !formerSessions.has(key)),
    ),
  );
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

  for (const rename of journalRenames) {
    occupiedKeys.add(rename.to);
  }
  const journalSources = new Set(journalRenames.map((rename) => rename.from));
  const newRenames = planReservedIncognitoKeyRenames(
    [...reservedKeys].filter((key) => !journalSources.has(key)).toSorted(),
    occupiedKeys,
  );
  const renames = [...journalRenames, ...newRenames];
  const sharedRenameMap = new Map(renames.map((item) => [item.from, item.to]));
  runOpenClawStateWriteTransaction(
    (database) => writeRepairJournal(database.db, renames),
    { env: params.env },
    { operationLabel: "doctor.journal-reserved-incognito-session-keys" },
  );
  runOpenClawStateWriteTransaction(
    (database) => rewriteSharedStateSessionKeys(database.db, sharedRenameMap),
    { env: params.env },
    { operationLabel: "doctor.rename-reserved-incognito-shared-state-keys" },
  );
  const unresolvedSessions = new Set<string>();
  for (const { target, databaseOptions, keys } of targets) {
    const storeRenames = target.formerDirectory
      ? renames.filter(({ from }) => keys.referenced.has(from))
      : renames;
    if (target.formerDirectory && storeRenames.length === 0) {
      continue;
    }
    const keepsKey = (key: string) => Boolean(target.formerDirectory) && keys.stored.has(key);
    const resolveReference: SessionReferenceResolver = (key, sessionId, sessionKey) => {
      const renamed = sharedRenameMap.get(key);
      if (!renamed) {
        return key;
      }
      const local = keepsKey(key) ? key : renamed;
      if (sessionId === undefined || !formerSessions.has(key)) {
        return local;
      }
      if (sessionId !== null) {
        if (keys.stored.get(key)?.has(sessionId)) {
          return local;
        }
        if (currentSessions.get(key)?.has(sessionId)) {
          return renamed;
        }
        if (formerSessions.get(key)?.has(sessionId)) {
          return key;
        }
      }
      unresolvedSessions.add(sessionKey);
      return local;
    };
    const wasOpen = isOpenClawAgentDatabaseOpen(target.sqlitePath);
    try {
      runOpenClawAgentWriteTransaction(
        (database) =>
          applyReservedIncognitoKeyRenameColumns(database, storeRenames, {
            keepsKey,
            matchesSessionId: (key) => formerSessions.has(key),
            resolveReference,
          }),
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
        transform: (entry, sessionKey) =>
          rewriteSessionEntryKeyFields(entry, sessionKey, resolveReference),
      });
    } finally {
      if (!wasOpen) {
        await closeOpenClawAgentDatabaseByPathAsync(target.sqlitePath);
      }
    }
  }
  if (unresolvedSessions.size > 0) {
    const examples = [...unresolvedSessions].toSorted().slice(0, 3).join(", ");
    note(
      `- Could not match the saved parent of ${unresolvedSessions.size} session(s) by session ID, so their links stay within their own database: ${examples}${unresolvedSessions.size > 3 ? ", ..." : ""}`,
      "Doctor warnings",
    );
  }
  runOpenClawStateWriteTransaction(
    (database) => deleteRepairJournal(database.db),
    { env: params.env },
    { operationLabel: "doctor.complete-reserved-incognito-session-keys" },
  );
  return { found: pendingKeys.size, repaired: renames.length };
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

type SessionReferenceResolver = (
  key: string,
  sessionId: string | null | undefined,
  sessionKey: string,
) => string;

function addSessionGeneration(
  sessions: Map<string, Set<string>>,
  key: string,
  sessionId: string,
): void {
  const generations = sessions.get(key) ?? new Set<string>();
  sessions.set(key, generations.add(sessionId));
}

function applyReservedIncognitoKeyRenameColumns(
  database: OpenClawAgentDatabase,
  renames: readonly ReservedKeyRename[],
  references: {
    keepsKey: (key: string) => boolean;
    matchesSessionId: (key: string) => boolean;
    resolveReference: SessionReferenceResolver;
  },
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
    if (references.matchesSessionId(rename.from)) {
      resolveSessionReferenceColumns(database.db, rename, references.resolveReference);
    }
    if (!references.keepsKey(rename.from)) {
      updateSessionKeyColumns(
        database.db,
        rename,
        references.matchesSessionId(rename.from)
          ? SESSION_IDENTITY_COLUMNS
          : [...SESSION_IDENTITY_COLUMNS, ...SESSION_REFERENCE_COLUMNS],
      );
    }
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

export function listStoredIncognitoKeys(database: EngineConnection): string[] {
  return listStoredSessionGenerations(database)
    .map((row) => row.session_key)
    .filter(isIncognitoSessionKey);
}

function listStoredSessionGenerations(
  database: EngineConnection,
): Array<{ session_key: string; session_id: string }> {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  return executeSqliteQuerySync(
    database,
    db
      .selectFrom("session_nodes")
      .select(["session_key", "current_session_id as session_id"])
      .union(db.selectFrom("session_windows").select(["session_key", "session_id"])),
  ).rows;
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

const SESSION_IDENTITY_COLUMNS = [
  ["session_windows", "session_key"],
  ["session_nodes", "session_key"],
  ["session_entry_snapshots", "session_key"],
  ["conversation_deliveries", "source_session_key"],
  ["session_members", "session_key"],
  ["board_tabs", "session_key"],
  ["board_widgets", "session_key"],
  ["heartbeat_outcomes", "session_key"],
  ["heartbeat_outcomes", "run_session_key"],
] as const;

const SESSION_REFERENCE_COLUMNS = [
  ["session_windows", "parent_session_key"],
  ["session_windows", "spawned_by"],
  ["session_nodes", "parent_session_key"],
  ["session_nodes", "spawned_by"],
  ["session_nodes", "fork_source_session_key"],
] as const;

function updateSessionKeyColumns(
  database: EngineConnection,
  rename: ReservedKeyRename,
  columns: ReadonlyArray<
    (typeof SESSION_IDENTITY_COLUMNS)[number] | (typeof SESSION_REFERENCE_COLUMNS)[number]
  >,
): void {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  for (const [table, column] of columns) {
    executeSqliteQuerySync(
      database,
      db.updateTable(table).set(column, rename.to).where(column, "=", rename.from),
    );
  }
}

function resolveSessionReferenceColumns(
  database: EngineConnection,
  { from }: ReservedKeyRename,
  resolveReference: SessionReferenceResolver,
): void {
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database);
  const windows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("session_windows")
      .leftJoin("session_nodes", "session_nodes.session_key", "session_windows.session_key")
      .select([
        "session_windows.session_id",
        "session_windows.session_key",
        "session_windows.parent_session_key",
        "session_windows.spawned_by",
        "entry_json",
      ])
      .where((eb) =>
        eb.or([
          eb("session_windows.parent_session_key", "=", from),
          eb("session_windows.spawned_by", "=", from),
        ]),
      ),
  ).rows;
  for (const row of windows) {
    const ids = readSessionReferenceIds(safeParseJsonRecord(row.entry_json ?? ""));
    for (const [column, sessionId] of [
      ["parent_session_key", ids.parent],
      ["spawned_by", ids.spawner],
    ] as const) {
      if (row[column] !== from) {
        continue;
      }
      executeSqliteQuerySync(
        database,
        db
          .updateTable("session_windows")
          .set(column, resolveReference(from, sessionId, row.session_key))
          .where("session_id", "=", row.session_id),
      );
    }
  }
  const nodes = executeSqliteQuerySync(
    database,
    db
      .selectFrom("session_nodes")
      .select([
        "session_key",
        "parent_session_key",
        "spawned_by",
        "fork_source_session_key",
        "entry_json",
      ])
      .where((eb) =>
        eb.or([
          eb("parent_session_key", "=", from),
          eb("spawned_by", "=", from),
          eb("fork_source_session_key", "=", from),
        ]),
      ),
  ).rows;
  for (const row of nodes) {
    const ids = readSessionReferenceIds(safeParseJsonRecord(row.entry_json));
    for (const [column, sessionId] of [
      ["parent_session_key", ids.parent],
      ["spawned_by", ids.spawner],
      ["fork_source_session_key", ids.forkSource],
    ] as const) {
      if (row[column] !== from) {
        continue;
      }
      executeSqliteQuerySync(
        database,
        db
          .updateTable("session_nodes")
          .set(column, resolveReference(from, sessionId, row.session_key))
          .where("session_key", "=", row.session_key),
      );
    }
  }
}

function readSessionReferenceIds(entry: Record<string, unknown> | undefined) {
  const parentKey = entry?.parentSessionKey ?? entry?.spawnedBy;
  const sameParent = parentKey === (entry?.spawnedBy ?? parentKey);
  const parent = readStringValue(entry?.parentSessionId);
  const spawner = readStringValue(entry?.spawnedBySessionId);
  return {
    parent: parent ?? (sameParent ? spawner : undefined) ?? null,
    spawner: spawner ?? (sameParent ? parent : undefined) ?? null,
    forkSource:
      (isRecord(entry?.forkSource) ? readStringValue(entry.forkSource.sessionId) : undefined) ??
      null,
  };
}

function rewriteSessionEntryKeyFields(
  entry: SessionEntry,
  sessionKey: string,
  resolveReference: SessionReferenceResolver,
): SessionEntry {
  const ids = readSessionReferenceIds({ ...entry });
  visitSessionEntryKeyFields(entry, (record, key) => {
    const current = record[key];
    if (typeof current !== "string") {
      return;
    }
    const sessionId =
      key === "parentSessionKey"
        ? ids.parent
        : key === "spawnedBy"
          ? ids.spawner
          : record === entry.forkSource
            ? ids.forkSource
            : undefined;
    record[key] = resolveReference(current, sessionId, sessionKey);
  });
  return entry;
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
