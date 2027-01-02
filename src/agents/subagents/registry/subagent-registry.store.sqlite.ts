import { expressionBuilder, sql, type ExpressionBuilder, type RawBuilder } from "kysely";
import { jsonRemovePaths, jsonValid } from "../../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../../infra/sqlite-transaction.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../../state/openclaw-state-db.generated.js";
import type { OpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import {
  projectSubagentRunForMaintenance,
  projectSubagentRunForSessionList,
} from "./subagent-delivery-state.js";
import { SUBAGENT_GATEWAY_STOPPED_ERROR } from "./subagent-lifecycle-events.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import {
  hasMaintenanceProtectedColumn,
  hasParentStoreColumns,
} from "./subagent-registry.store.kernel.js";
import type {
  SubagentRunSqliteRow,
  SubagentRunSqliteWriteRow,
} from "./subagent-registry.store.row.js";
import type { SubagentRunMaintenanceRecord, SubagentRunRecord } from "./subagent-registry.types.js";
import { buildSubagentSessionChildren } from "./subagent-session-read-scope.js";

type SubagentRegistryDatabase = Pick<OpenClawStateKyselyDatabase, "subagent_runs">;
function parentStoreColumns(db: EngineConnection) {
  return hasParentStoreColumns(db)
    ? (["requester_store_path", "controller_store_path"] as const)
    : [
        sql.val<string | null>(null).as("requester_store_path"),
        sql.val<string | null>(null).as("controller_store_path"),
      ];
}

export function readSubagentRunRow(
  database: Pick<OpenClawStateDatabase, "db">,
  runId: string,
): SubagentRunSqliteRow | undefined {
  return executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<SubagentRegistryDatabase>(database.db)
      .selectFrom("subagent_runs")
      .selectAll()
      .where("run_id", "=", runId),
  ).rows[0];
}

export function readSubagentRun(
  database: OpenClawStateDatabase,
  runId: string,
): SubagentRunRecord | null {
  const row = readSubagentRunRow(database, runId);
  return row ? rowToSubagentRunRecord(row) : null;
}

type SubagentRegistryReadScope =
  | { kind: "session"; sessionKey: string }
  | { kind: "child"; sessionKey: string }
  | { kind: "runs"; runIds: readonly string[] };

function subagentControllerFilter(controllerSessionKeys: readonly string[]) {
  return (eb: ExpressionBuilder<SubagentRegistryDatabase, "subagent_runs">) =>
    eb.or([
      eb("controller_session_key", "in", controllerSessionKeys),
      eb.and([
        eb.or([eb("controller_session_key", "is", null), eb("controller_session_key", "=", "")]),
        eb("requester_session_key", "in", controllerSessionKeys),
      ]),
    ]);
}

function readSubagentRegistryRows(
  scope: SubagentRegistryReadScope | undefined,
  database: Pick<OpenClawStateDatabase, "db">,
  projection: "full" | "maintenance" = "full",
): SubagentRunSqliteWriteRow[] {
  const { db } = database;
  const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
  let query = stateDb
    .selectFrom("subagent_runs")
    .select([
      "run_id",
      "child_session_key",
      "controller_session_key",
      "requester_session_key",
      ...parentStoreColumns(db),
      "created_at",
    ])
    .select(
      projection === "full" ? "payload_json" : subagentMaintenancePayload(db).as("payload_json"),
    );
  if (projection === "maintenance" && hasMaintenanceProtectedColumn(db)) {
    query = query.where((eb) =>
      eb.or([
        eb("maintenance_protected", "is", null),
        eb("maintenance_protected", "!=", sql.lit(0)),
      ]),
    );
  }
  if (scope?.kind === "child") {
    query = query.where("child_session_key", "=", scope.sessionKey);
  } else if (scope?.kind === "runs") {
    query = query.where("run_id", "in", sqliteStringSet(scope.runIds));
  } else if (scope?.kind === "session") {
    query = query.where((eb) =>
      eb.or([
        eb("controller_session_key", "=", scope.sessionKey),
        eb("requester_session_key", "=", scope.sessionKey),
      ]),
    );
  }
  return executeSqliteQuerySync(db, query.orderBy("created_at", "asc").orderBy("run_id", "asc"))
    .rows;
}

const subagentRetainedPayloadPaths = [
  "$.task",
  "$.completion.resultText",
  "$.completion.fallbackResultText",
  "$.completion.terminalReply",
  "$.lateExecCompletion.pendingMessage",
  "$.delivery.payload",
  "$.delivery.lastError",
  "$.execution.outcome.error",
  "$.collectorCompletion.structured",
  "$.collectorCompletion.schemaError",
  "$.outputSchema",
  "$.structuredOutput",
  "$.queuedLaunch",
];

function subagentMetadataPayload(
  db: EngineConnection,
  removed = subagentRetainedPayloadPaths,
): RawBuilder<string | null> {
  if (isPostgresSqlConnection(db)) {
    return /* kysely-allow-raw: Guard the engine's JSON mutation without changing stored payload bytes. */ sql<
      string | null
    >`CASE WHEN pg_input_is_valid(payload_json, 'jsonb') THEN ${jsonRemovePaths(
      db,
      expressionBuilder<SubagentRegistryDatabase, "subagent_runs">().ref("payload_json"),
      removed.flatMap((path) => [sql.val(path), sql.val(`$.parentCompletion${path.slice(1)}`)]),
    )} ELSE NULL END`;
  }
  return (
    /* kysely-allow-raw: omit retained bodies without selecting the first duplicate envelope. */
    sql<string | null>`CASE WHEN json_valid(payload_json)
      AND length(CAST(payload_json AS BLOB)) = length(CAST(printf('%s', payload_json) AS BLOB))
    THEN json_remove(payload_json, ${sql.join(removed.flatMap((path) => [path, `$.parentCompletion${path.slice(1)}`]))})
    ELSE NULL END`
  );
}

const subagentMaintenancePayload = (db: EngineConnection) =>
  /* kysely-allow-raw: preserve full-reader parsing when SQLite cannot trim the payload. */
  sql<string>`COALESCE(${subagentMetadataPayload(db)}, payload_json)`;

const subagentSessionListPaths = [
  "completionTarget",
  "swarmRunId",
  "schedulerSlotId",
  "swarmLaunchReplayKey",
  "taskRunId",
  "model",
  "pauseReason",
  "collect",
  "groupId",
  "swarmRequesterSessionKey",
  "collectorCompletion.status",
  "runTimeoutSeconds",
  "execution.status",
  "execution.startedAt",
  "execution.endedAt",
  "execution.outcome.status",
  "execution.outcome.error",
  "completion.required",
  "requesterSettleWake.status",
  "suppressCompletionDelivery",
  "killIntent.requestedAt",
  "killIntent.reason",
  "killIntent.suppressTaskDelivery",
  "killReconciliation.killedAt",
  "killReconciliation.suppressTaskDelivery",
  "delivery.status",
  "delivery.requesterDelivery.state",
  "delivery.requesterDelivery.runId",
  "delivery.requesterDelivery.at",
  "delivery.requesterDelivery.blockingRunId",
  "delivery.disposition",
  "delivery.suspendedAt",
  "delivery.handoffLeaseId",
  "delivery.handoffLeasedAt",
  "delivery.handoffInjectedAt",
  "childAgentId",
  "requesterAgentId",
  "sessionStartedAt",
  "accumulatedRuntimeMs",
  "endedReason",
  "cleanupCompletedAt",
  "generation",
  "createdAt",
  "expectsCompletionMessage",
];

function projectSessionListJsonMembers(
  db: EngineConnection,
  payload: RawBuilder<unknown>,
  paths: readonly string[],
  depth: number,
): RawBuilder<string> {
  const members = new Map<string, string[]>();
  for (const path of paths) {
    const separator = path.indexOf(".");
    const key = separator < 0 ? path : path.slice(0, separator);
    const children = members.get(key) ?? [];
    if (separator >= 0) {
      children.push(path.slice(separator + 1));
    }
    members.set(key, children);
  }
  const alias = `member_${depth}`;
  const key =
    /* kysely-allow-raw: depth aliases belong to this static metadata projection. */ sql.ref(
      `${alias}.key`,
    );
  const type =
    /* kysely-allow-raw: depth aliases belong to this static metadata projection. */ sql.ref(
      `${alias}.type`,
    );
  const value =
    /* kysely-allow-raw: depth aliases belong to this static metadata projection. */ sql.ref(
      `${alias}.value`,
    );
  const cursor =
    /* kysely-allow-raw: this recursive projection owns every generated alias. */ sql.id(alias);
  if (isPostgresSqlConnection(db)) {
    const valueType = sql`json_typeof(${value})`;
    const ordinal =
      /* kysely-allow-raw: depth aliases belong to this static metadata projection. */ sql.ref(
        `${alias}.ordinality`,
      );
    const nested = [...members].flatMap(([name, children]) =>
      children.length
        ? [
            sql`WHEN ${key} = ${name} AND ${valueType} = 'object' THEN ${projectSessionListJsonMembers(db, value, children, depth + 1)}::json`,
          ]
        : [],
    );
    return /* kysely-allow-raw: PostgreSQL's JSON member projection preserves the bounded metadata contract. */ sql<string>`(SELECT coalesce(json_object_agg(${key}, CASE
      ${sql.join(nested, sql` `)}
      WHEN ${valueType} = 'object' THEN '{}'::json WHEN ${valueType} = 'array' THEN '[]'::json
      ELSE ${value} END ORDER BY ${ordinal})::text, '{}')
      FROM json_each(${payload}::json) WITH ORDINALITY AS ${cursor}
      WHERE ${key} IN (${sql.join([...members.keys()])})
      AND (${key} <> 'error' OR ${value}::text = ${JSON.stringify(SUBAGENT_GATEWAY_STOPPED_ERROR)}))`;
  }
  const nested = [...members].flatMap(([name, children]) =>
    children.length
      ? [
          sql`WHEN ${key} = ${name} AND ${type} = 'object' THEN json(${projectSessionListJsonMembers(db, value, children, depth + 1)})`,
        ]
      : [],
  );
  return /* kysely-allow-raw: bounded registry metadata excludes every retained body, including duplicated envelopes. */ sql<string>`(SELECT json_group_object(${key}, CASE
    ${sql.join(nested, sql` `)}
    WHEN ${type} = 'object' THEN json('{}') WHEN ${type} = 'array' THEN json('[]')
    WHEN ${type} = 'true' THEN json('true') WHEN ${type} = 'false' THEN json('false')
    ELSE ${value} END)
    FROM json_each(${payload}) AS ${cursor}
    WHERE ${key} IN (${sql.join([...members.keys()])})
    AND (${key} <> 'error' OR ${value} = ${SUBAGENT_GATEWAY_STOPPED_ERROR}))`;
}

const subagentSessionListPayload = (db: EngineConnection) =>
  projectSessionListJsonMembers(
    db,
    /* kysely-allow-raw: fixed column in the materialized registry metadata relation. */ sql.ref(
      "payload_json",
    ),
    [
      ...subagentSessionListPaths,
      ...subagentSessionListPaths.map((path) => `parentCompletion.${path}`),
    ],
    0,
  );

function readSubagentSessionListRows(
  scope: { controllerSessionKeys?: readonly string[] },
  database: Pick<OpenClawStateDatabase, "db">,
) {
  const { db } = database;
  const postgres = isPostgresSqlConnection(db);
  const payload = expressionBuilder<SubagentRegistryDatabase, "subagent_runs">().ref(
    "payload_json",
  );
  const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
  return executeSqliteQuerySync(
    db,
    stateDb
      .with(
        (cte) => cte("metadata_runs").materialized(),
        (query) => {
          const selected = query.selectFrom("subagent_runs").select([
            "run_id",
            "child_session_key",
            "controller_session_key",
            "requester_session_key",
            ...parentStoreColumns(db),
            "created_at",
            (postgres
              ? /* kysely-allow-raw: The recursive PostgreSQL projection omits retained bodies without a jsonb conversion. */ sql<
                  string | null
                >`CASE WHEN ${jsonValid(db, payload)} THEN ${payload} ELSE NULL END`
              : subagentMetadataPayload(
                  db,
                  subagentRetainedPayloadPaths.filter(
                    (path) => path !== "$.execution.outcome.error",
                  ),
                )
            ).as("payload_json"),
          ]);
          return scope.controllerSessionKeys
            ? selected.where(subagentControllerFilter(scope.controllerSessionKeys))
            : selected;
        },
      )
      .selectFrom("metadata_runs")
      .select([
        "run_id",
        "child_session_key",
        "controller_session_key",
        "requester_session_key",
        "requester_store_path",
        "controller_store_path",
        "created_at",
        (postgres
          ? /* kysely-allow-raw: Escaped NUL is valid JSON text but cannot pass PostgreSQL's JSON iterators; the worker codec still projects those rows. */ sql<string>`CASE WHEN pg_input_is_valid(${payload}, 'jsonb') THEN ${subagentSessionListPayload(db)} ELSE ${payload} END`
          : subagentSessionListPayload(db)
        ).as("payload_json"),
      ])
      .where(
        postgres
          ? /* kysely-allow-raw: malformed payloads cannot enter JSON member projection. */ sql<boolean>`json_typeof(${payload}::json) = 'object'`
          : /* kysely-allow-raw: malformed payloads cannot enter JSON member projection. */ sql<boolean>`json_valid(payload_json) AND json_type(payload_json) = 'object'`,
      )
      .orderBy("created_at", "asc")
      .orderBy("run_id", "asc"),
  ).rows;
}

function loadScopedSubagentRuns(
  scope: Extract<SubagentRegistryReadScope, { kind: "session" | "child" }>,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  const normalizedScope = { ...scope, sessionKey: scope.sessionKey.trim() };
  if (!normalizedScope.sessionKey) {
    return [];
  }
  return readSubagentRegistryRows(normalizedScope, database).flatMap((row) => {
    const run = rowToSubagentRunRecord(row);
    return run ? [run] : [];
  });
}

export function loadSubagentRunsForSessionFromSqlite(
  sessionKey: string,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  return loadScopedSubagentRuns({ kind: "session", sessionKey }, database);
}

export function loadSubagentRunsForChildSessionFromSqlite(
  childSessionKey: string,
  database: Pick<OpenClawStateDatabase, "db">,
): SubagentRunRecord[] {
  return loadScopedSubagentRuns({ kind: "child", sessionKey: childSessionKey }, database);
}

export function loadSubagentRunsByIdsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  runIds: readonly string[],
): Map<string, SubagentRunRecord> {
  return decodeSubagentRegistryRows(
    runIds.length === 0 ? [] : readSubagentRegistryRows({ kind: "runs", runIds }, database),
    (entry) => entry,
  );
}

function decodeSubagentRegistryRows<T>(
  rows: Iterable<SubagentRunSqliteWriteRow>,
  project: (entry: SubagentRunRecord) => T,
): Map<string, T> {
  const runs = new Map<string, T>();
  for (const row of rows) {
    const entry = rowToSubagentRunRecord(row);
    if (entry) {
      runs.set(entry.runId, project(entry));
    }
  }
  return runs;
}

export function loadSubagentMaintenanceRunsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
): Map<string, SubagentRunMaintenanceRecord> {
  return decodeSubagentRegistryRows(
    readSubagentRegistryRows(undefined, database, "maintenance"),
    projectSubagentRunForMaintenance,
  );
}

export function loadSubagentSessionListRunsFromSqlite(
  controllerSessionKeys: readonly string[] | undefined,
  database: Pick<OpenClawStateDatabase, "db">,
): Map<string, SubagentRunReadRecord> {
  const runs = new Map<string, SubagentRunReadRecord>();
  const keys = controllerSessionKeys?.map((key) => key.trim()).filter(Boolean);
  if (keys?.length === 0) {
    return runs;
  }
  for (const row of readSubagentSessionListRows({ controllerSessionKeys: keys }, database)) {
    row.run_id = row.run_id.trim();
    row.child_session_key = row.child_session_key.trim();
    row.requester_session_key = row.requester_session_key.trim();
    const entry = rowToSubagentRunRecord(row);
    if (entry) {
      runs.set(entry.runId, projectSubagentRunForSessionList(entry));
    }
  }
  return runs;
}

export function loadSubagentRunsForSessionsInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  sessionKeys: readonly string[],
  inMemoryRuns: Iterable<Pick<SubagentRunReadRecord, "childSessionKey" | "requesterSessionKey">>,
): {
  sessionKeys: Set<string>;
  runIds: string[];
  runs: Map<string, SubagentRunRecord>;
} {
  const selected = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  if (selected.size === 0) {
    return {
      sessionKeys: selected,
      runIds: [],
      runs: new Map(),
    };
  }
  const liveChildren = buildSubagentSessionChildren(inMemoryRuns);
  const { db } = database;
  return runSqliteReadSnapshotSync(db, () => {
    const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(db);
    const childLookupKeys = new Set(selected);
    let frontier = [...selected];
    while (frontier.length > 0) {
      const nextFrontier: string[] = [];
      const enqueue = (rawChild: string) => {
        const child = rawChild.trim();
        if (!child) {
          return;
        }
        childLookupKeys.add(child);
        childLookupKeys.add(rawChild);
        if (!selected.has(child)) {
          selected.add(child);
          nextFrontier.push(child);
        }
      };
      const persistedChildren = executeSqliteQuerySync(
        db,
        stateDb
          .selectFrom("subagent_runs")
          .select("child_session_key")
          .where("requester_session_key", "in", sqliteStringSet(frontier)),
      ).rows;
      for (const row of persistedChildren) {
        enqueue(row.child_session_key);
      }
      for (const requester of frontier) {
        for (const child of liveChildren.get(requester) ?? []) {
          enqueue(child);
        }
      }
      frontier = nextFrontier;
    }
    const rows = executeSqliteQuerySync(
      db,
      stateDb
        .selectFrom("subagent_runs")
        .selectAll()
        .where("child_session_key", "in", sqliteStringSet([...childLookupKeys]))
        .orderBy("created_at", "asc")
        .orderBy("run_id", "asc"),
    ).rows;
    const runIds = rows.map((row) => row.run_id).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const runs = new Map<string, SubagentRunRecord>();
    for (const row of rows) {
      const entry = rowToSubagentRunRecord(row);
      if (entry) {
        runs.set(entry.runId, entry);
      }
    }
    return { sessionKeys: selected, runIds, runs };
  });
}
