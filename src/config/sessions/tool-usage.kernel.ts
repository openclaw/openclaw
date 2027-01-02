import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  mergeToolUsage,
  TOOL_USAGE_RETENTION_MS,
  type ToolUsageRow,
} from "../../agents/tool-usage.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { withSqliteDatabaseWriteScope } from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { AgentToolUsageState, AgentToolUsageStatus } from "./tool-usage.types.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

const scope = "agent-tool-usage";
const key = "import-state-v1";
const firstSeenKey = "first-seen-v1";
const liveScope = "agent-tool-usage-live-runs";

export function emptyAgentToolUsageState(): AgentToolUsageState {
  return { generation: 0, liveSince: null, importedWindows: [], lastImportAt: null };
}

function readAgentToolUsageStateInDatabase(db: EngineConnection) {
  const query = getTranscriptKysely<DB>(db)
    .selectFrom("cache_entries")
    .select("value_json")
    .where("scope", "=", scope)
    .where("key", "=", key);
  const stored = executeSqliteQuerySync(db, query).rows[0]?.value_json ?? null;
  return { stored, state: parseState(stored) };
}

function parseState(stored: string | null): AgentToolUsageState {
  if (!stored) {
    return emptyAgentToolUsageState();
  }
  const state: unknown = JSON.parse(stored);
  if (
    !isRecord(state) ||
    typeof state.generation !== "number" ||
    !Number.isSafeInteger(state.generation) ||
    state.generation < 0
  ) {
    throw new Error(
      "Invalid tool usage import metadata; repair the agent database before retrying",
    );
  }
  const readTimestamp = (value: unknown): number | null => {
    if (
      value === null ||
      (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    ) {
      return value;
    }
    throw new Error(
      "Invalid tool usage import timestamp; repair the agent database before retrying",
    );
  };
  if (!Array.isArray(state.importedWindows)) {
    throw new Error("Invalid tool usage import windows");
  }
  const importedWindows: AgentToolUsageState["importedWindows"] = [];
  for (const window of state.importedWindows) {
    if (!isRecord(window)) {
      throw new Error("Invalid tool usage import window");
    }
    const since = readTimestamp(window.since),
      before = readTimestamp(window.before);
    if (
      since === null ||
      before === null ||
      since >= before ||
      (importedWindows.length && importedWindows.at(-1)!.before >= since)
    ) {
      throw new Error("Invalid tool usage import window boundaries");
    }
    importedWindows.push({ since, before });
  }
  return {
    generation: state.generation,
    liveSince: readTimestamp(state.liveSince),
    importedWindows,
    lastImportAt: readTimestamp(state.lastImportAt),
  };
}

function writeEntry(
  db: EngineConnection,
  entryKey: string,
  value: unknown,
  now: number,
  previous?: string | null,
): boolean {
  const valueJson = JSON.stringify(value);
  const query = getTranscriptKysely<DB>(db)
    .insertInto("cache_entries")
    .values({
      scope,
      key: entryKey,
      value_json: valueJson,
      blob: null,
      expires_at: null,
      updated_at: now,
    })
    .onConflict((conflict) => {
      const update = conflict.columns(["scope", "key"]).doUpdateSet({
        value_json: valueJson,
        updated_at: now,
      });
      return previous === undefined
        ? update
        : update.where("cache_entries.value_json", previous === null ? "is" : "=", previous);
    });
  return executeSqliteQuerySync(db, query).numAffectedRows !== 0n;
}

function commitLiveStart(
  db: EngineConnection,
  snapshot: ReturnType<typeof readAgentToolUsageStateInDatabase>,
  now: number,
  startedAt: number,
) {
  const { stored, state } = snapshot;
  if (state.liveSince !== null) {
    return state;
  }
  state.liveSince = startedAt;
  return writeEntry(db, key, state, now, stored)
    ? state
    : readAgentToolUsageStateInDatabase(db).state;
}

function writeState(db: EngineConnection, state: AgentToolUsageState, now: number): void {
  writeEntry(db, key, state, now);
}

function readAgentToolFirstSeenInDatabase(
  db: EngineConnection,
): Record<string, number> | undefined {
  const query = getTranscriptKysely<DB>(db)
    .selectFrom("cache_entries")
    .select("value_json")
    .where("scope", "=", scope)
    .where("key", "=", firstSeenKey);
  const stored = executeSqliteQuerySync(db, query).rows[0]?.value_json;
  if (!stored) {
    return undefined;
  }
  const value: unknown = JSON.parse(stored);
  if (!isRecord(value)) {
    throw new Error("Invalid tool first-seen metadata; repair the agent database before retrying");
  }
  const firstSeen: Record<string, number> = {};
  for (const [id, at] of Object.entries(value)) {
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) {
      throw new Error(
        "Invalid tool first-seen metadata; repair the agent database before retrying",
      );
    }
    firstSeen[id] = at;
  }
  return firstSeen;
}

export function recordAgentToolFirstSeenInDatabase(
  db: EngineConnection,
  input: { sightings: Readonly<Record<string, number>>; now: number },
): Record<string, number> {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const stored = readAgentToolFirstSeenInDatabase(db);
    const firstSeen = { ...stored };
    let changed = false;
    for (const [id, at] of Object.entries(input.sightings)) {
      if (firstSeen[id] === undefined) {
        firstSeen[id] = stored ? at : 0;
        changed = true;
      }
    }
    if (changed) {
      writeEntry(db, firstSeenKey, firstSeen, input.now);
    }
    return firstSeen;
  });
}

export function readAgentToolUsageLiveRunsInDatabase(
  db: EngineConnection,
  now: number,
): Set<string> {
  return new Set(
    executeSqliteQuerySync(
      db,
      getTranscriptKysely<DB>(db)
        .selectFrom("cache_entries")
        .select("key")
        .where("scope", "=", liveScope)
        .where("expires_at", ">=", now),
    ).rows.map((row) => row.key),
  );
}

function retainLiveRun(db: EngineConnection, runId: string | undefined, now: number): void {
  if (!runId) {
    return;
  }
  executeSqliteQuerySync(
    db,
    getTranscriptKysely<DB>(db)
      .insertInto("cache_entries")
      .values({
        scope: liveScope,
        key: runId,
        value_json: "{}",
        blob: null,
        expires_at: now + TOOL_USAGE_RETENTION_MS,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.columns(["scope", "key"]).doUpdateSet({
          expires_at: now + TOOL_USAGE_RETENTION_MS,
          updated_at: now,
        }),
      ),
  );
}

export function pruneAgentToolUsageInDatabase(
  db: EngineConnection,
  now: number,
  mode: "maintenance" | "live" = "maintenance",
): void {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const sql = getTranscriptKysely<DB>(db);
    const skipLocked = mode === "live" && isPostgresSqlConnection(db);
    const runs = sql.deleteFrom("cache_entries").where("scope", "=", liveScope);
    const scores = sql.deleteFrom("agent_tool_usage");
    const cutoff = now - TOOL_USAGE_RETENTION_MS;
    executeSqliteQuerySync(
      db,
      skipLocked
        ? runs.where(
            "key",
            "in",
            sql
              .selectFrom("cache_entries")
              .select("key")
              .where("scope", "=", liveScope)
              .where("expires_at", "<", now)
              .forUpdate()
              .skipLocked(),
          )
        : runs.where("expires_at", "<", now),
    );
    executeSqliteQuerySync(
      db,
      skipLocked
        ? scores.where(
            "tool_id",
            "in",
            sql
              .selectFrom("agent_tool_usage")
              .select("tool_id")
              .where("updated_at", "<", cutoff)
              .forUpdate()
              .skipLocked(),
          )
        : scores.where("updated_at", "<", cutoff),
    );
  });
}

export function readAgentToolUsageInDatabase(
  db: EngineConnection,
  now: number,
): AgentToolUsageStatus {
  const rows = executeSqliteQuerySync(
    db,
    getTranscriptKysely<DB>(db)
      .selectFrom("agent_tool_usage")
      .select(["tool_id as toolId", "score", "updated_at as updatedAt"])
      .where("updated_at", ">=", now - TOOL_USAGE_RETENTION_MS)
      .orderBy("tool_id"),
  ).rows;
  return {
    ...readAgentToolUsageStateInDatabase(db).state,
    rows,
    firstSeen: readAgentToolFirstSeenInDatabase(db) ?? {},
  };
}

export function beginAgentToolUsageInDatabase(
  db: EngineConnection,
  now: number,
  runId?: string,
): AgentToolUsageState {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const snapshot = readAgentToolUsageStateInDatabase(db);
    retainLiveRun(db, runId, now);
    pruneAgentToolUsageInDatabase(db, now, "live");
    return commitLiveStart(db, snapshot, now, now);
  });
}

function mergeRows(db: EngineConnection, rows: readonly ToolUsageRow[], now: number): void {
  const sql = getTranscriptKysely<DB>(db);
  const cutoff = now - TOOL_USAGE_RETENTION_MS;
  const retained = rows.filter((row) => row.updatedAt >= cutoff);
  if (!retained.length) {
    return;
  }
  const current = new Map(
    executeSqliteQuerySync(
      db,
      sql
        .selectFrom("agent_tool_usage")
        .select(["tool_id as toolId", "score", "updated_at as updatedAt"])
        .$if(isPostgresSqlConnection(db), (query) => query.where("updated_at", ">=", cutoff))
        .where(
          "tool_id",
          "in",
          retained.map((row) => row.toolId),
        ),
    ).rows.map((row) => [row.toolId, row]),
  );
  for (const row of retained) {
    const old = current.get(row.toolId);
    current.set(row.toolId, old ? mergeToolUsage(old, row) : row);
  }
  const values = [...current.values()].map((row) => ({
    tool_id: row.toolId,
    score: row.score,
    updated_at: row.updatedAt,
  }));
  for (let offset = 0; offset < values.length; offset += 250) {
    executeSqliteQuerySync(
      db,
      sql
        .insertInto("agent_tool_usage")
        .values(values.slice(offset, offset + 250))
        .onConflict((conflict) =>
          conflict.column("tool_id").doUpdateSet((eb) => ({
            score: eb.ref("excluded.score"),
            updated_at: eb.ref("excluded.updated_at"),
          })),
        ),
    );
  }
}

export function flushAgentToolUsageInDatabase(
  db: EngineConnection,
  input: {
    generation: number;
    runId?: string;
    rows: readonly ToolUsageRow[];
    startedAt?: number;
    now: number;
  },
): boolean {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const snapshot = readAgentToolUsageStateInDatabase(db);
    if (
      snapshot.state.generation !== input.generation ||
      (snapshot.state.liveSince === null && input.startedAt === undefined)
    ) {
      return false;
    }
    retainLiveRun(db, input.runId, input.now);
    mergeRows(db, input.rows, input.now);
    pruneAgentToolUsageInDatabase(db, input.now, "live");
    if (input.startedAt !== undefined) {
      commitLiveStart(db, snapshot, input.now, input.startedAt);
    }
    return true;
  });
}

export function resetAgentToolUsageInDatabase(
  db: EngineConnection,
  now: number,
): AgentToolUsageState {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const { state } = readAgentToolUsageStateInDatabase(db);
    const next = {
      ...emptyAgentToolUsageState(),
      generation: state.generation + 1,
      liveSince: now,
    };
    executeSqliteQuerySync(db, getTranscriptKysely<DB>(db).deleteFrom("agent_tool_usage"));
    executeSqliteQuerySync(
      db,
      getTranscriptKysely<DB>(db).deleteFrom("cache_entries").where("scope", "=", liveScope),
    );
    writeState(db, next, now);
    return next;
  });
}

export function commitAgentToolUsageImportInDatabase(
  db: EngineConnection,
  input: {
    expected: AgentToolUsageState;
    rows: readonly ToolUsageRow[];
    since: number;
    now: number;
  },
): boolean {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const { state } = readAgentToolUsageStateInDatabase(db);
    if (
      state.generation !== input.expected.generation ||
      state.liveSince !== input.expected.liveSince ||
      JSON.stringify(state.importedWindows) !== JSON.stringify(input.expected.importedWindows) ||
      state.lastImportAt !== input.expected.lastImportAt
    ) {
      return false;
    }
    mergeRows(db, input.rows, input.now);
    pruneAgentToolUsageInDatabase(db, input.now);
    const floor = input.now - TOOL_USAGE_RETENTION_MS;
    const windows = [...state.importedWindows, { since: input.since, before: input.now }]
      .filter((window) => window.before > Math.max(floor, window.since))
      .map((window) => ({ before: window.before, since: Math.max(window.since, floor) }))
      .toSorted((a, b) => a.since - b.since);
    const importedWindows: AgentToolUsageState["importedWindows"] = [];
    for (const window of windows) {
      const previous = importedWindows.at(-1);
      if (previous && previous.before >= window.since) {
        previous.before = Math.max(previous.before, window.before);
      } else {
        importedWindows.push(window);
      }
    }
    writeState(db, { ...state, importedWindows, lastImportAt: input.now }, input.now);
    return true;
  });
}

export function deleteAgentToolUsageInDatabase(db: EngineConnection): void {
  return withSqliteDatabaseWriteScope(db, [], () => {
    const sql = getTranscriptKysely<DB>(db);
    executeSqliteQuerySync(db, sql.deleteFrom("agent_tool_usage"));
    executeSqliteQuerySync(
      db,
      sql.deleteFrom("cache_entries").where("scope", "in", [scope, liveScope]),
    );
  });
}
