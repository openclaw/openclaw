import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../../infra/kysely-sync.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../../state/openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import { publishSubagentRunsAfterAtomicStore } from "./subagent-registry-state.js";
import { bindSubagentRunRecord, rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "./subagent-registry.store.kernel.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { copySubagentRunRuntimeOwner } from "./subagent-run-generation.js";

export function createSubagentStoreRunFixture(
  overrides: Partial<SubagentRunRecord> = {},
): SubagentRunRecord {
  const timing = { startedAt: 110, endedAt: 250 };
  const identity = {
    childSessionKey: "agent:main:subagent:one",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "check sqlite persistence",
  };
  return {
    runId: "run-one",
    ...identity,
    cleanup: "keep",
    createdAt: 100,
    expectsCompletionMessage: true,
    execution: {
      status: "terminal",
      ...timing,
      outcome: { status: "ok", ...timing, elapsedMs: 140 },
    },
    completion: {
      required: true,
      resultText: "done",
      capturedAt: 260,
      terminalReply: { disposition: "visible", text: "done" },
    },
    delivery: { status: "pending" },
    ...overrides,
  };
}

export function loadSubagentRegistryFromSqlite(
  database: Pick<OpenClawStateDatabase, "db"> = openOpenClawStateDatabase(),
): Map<string, SubagentRunRecord> {
  const rows = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "subagent_runs">>(database.db)
      .selectFrom("subagent_runs")
      .selectAll()
      .orderBy("created_at", "asc")
      .orderBy("run_id", "asc"),
  ).rows;
  return new Map(
    rows.flatMap((row) => {
      const entry = rowToSubagentRunRecord(row);
      return entry ? [[entry.runId, entry] as const] : [];
    }),
  );
}

/** Changes a saved row's JSON, for example to the shape an older version wrote. */
export function editStoredSubagentRun(
  runId: string,
  edit: (payload: Record<string, unknown>) => void,
): void {
  const { db } = openOpenClawStateDatabase();
  const row = db.prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?").get(runId);
  const payload = JSON.parse(String(row?.payload_json));
  edit(payload);
  db.prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?").run(
    JSON.stringify(payload),
    runId,
  );
}

function writeFixture(runs: Map<string, SubagentRunRecord>, changedRunIds?: readonly string[]) {
  const ids = changedRunIds
    ? [...new Set(changedRunIds.map((id) => id.trim()).filter(Boolean))]
    : [...runs.keys()];
  if (changedRunIds && ids.length === 0) {
    return;
  }
  const values = ids.flatMap((id) => {
    const entry = runs.get(id);
    return entry ? [bindSubagentRunRecord(entry)] : [];
  });
  runOpenClawStateWriteTransaction((database) => {
    writeSubagentRunValuesInDatabase(
      database,
      values,
      changedRunIds ? ids.filter((id) => !runs.has(id)) : [],
    );
    if (!changedRunIds) {
      const stateDb = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "subagent_runs">>(
        database.db,
      );
      let deleteQuery = stateDb.deleteFrom("subagent_runs");
      if (values.length) {
        deleteQuery = deleteQuery.where(
          "run_id",
          "not in",
          values.map((row) => row.run_id),
        );
      }
      executeSqliteQuerySync(database.db, deleteQuery);
    }
  });
}

export function saveSubagentRegistryToSqlite(runs: Map<string, SubagentRunRecord>): void {
  writeFixture(runs);
}

export function saveSubagentRegistryChangesToSqlite(
  runs: Map<string, SubagentRunRecord>,
  changedRunIds: readonly string[],
): void {
  writeFixture(runs, changedRunIds);
}

export function persistRegistryFixture(
  runs: Map<string, SubagentRunRecord>,
  runIds?: readonly string[],
): void {
  if (runIds) {
    saveSubagentRegistryChangesToSqlite(runs, runIds);
  } else {
    saveSubagentRegistryToSqlite(runs);
  }
  publishRegistryFixture(runs, runIds);
}

function publishRegistryFixture(
  runs: Map<string, SubagentRunRecord>,
  runIds?: readonly string[],
): void {
  const published = new Map(runs);
  for (const id of runIds ?? runs.keys()) {
    const entry = runs.get(id);
    if (entry) {
      published.set(id, copySubagentRunRuntimeOwner(entry, structuredClone(entry)));
    }
  }
  publishSubagentRunsAfterAtomicStore(published, runIds)();
}
