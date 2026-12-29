import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  explainQueryPlan,
  observeQueries,
} from "../../test-utils/sqlite-query-plan.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { upsertSessionEntryCore } from "./session-accessor.js";
import { readSessionEntryCount } from "./session-accessor.sqlite-entry-inventory.js";

afterAll(clearRuntimeConfigSnapshot);
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-entry-count-");

it("counts mixed validated and raw entries with the same archive filter", async () => {
  setRuntimeConfigSnapshot({});
  const scope = {
    agentId: "main",
    env: { ...process.env, OPENCLAW_STATE_DIR: sessionDirs.make() },
  };
  const database = openOpenClawAgentDatabase(scope);
  expect(readSessionEntryCount(database)).toBe(0);
  expect(readSessionEntryCount(database, { includeArchived: false })).toBe(0);
  for (const archived of [false, true]) {
    await upsertSessionEntryCore(
      { ...scope, sessionKey: "agent:main:validated-" + archived },
      { sessionId: "validated-" + archived, updatedAt: 1, archivedAt: archived ? 1 : undefined },
    );
    database.db
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, archived_at) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "agent:main:raw-" + archived,
        "raw-" + archived,
        JSON.stringify({ sessionId: "raw-" + archived, updatedAt: 1 }),
        archived ? 1 : null,
      );
  }
  database.db
    .prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
    )
    .run("agent:main:invalid", "invalid", "{");
  {
    using transactionSql = vi.spyOn(database.db, "exec");
    expect(readSessionEntryCount(database)).toBe(4);
    expect(transactionSql).not.toHaveBeenCalled();
  }
  expect(readSessionEntryCount(database, { includeArchived: false })).toBe(2);
  database.db
    .prepare("UPDATE session_nodes SET entry_json = ?, entry_valid = 0 WHERE session_key = ?")
    .run("{}", "agent:main:validated-false");
  expect(readSessionEntryCount(database)).toBe(3);
  expect(readSessionEntryCount(database, { includeArchived: false })).toBe(1);

  const writer = new DatabaseSync(database.path);
  try {
    writer
      .prepare("UPDATE session_nodes SET archived_at = 1 WHERE session_key = ?")
      .run("agent:main:raw-false");
    expect(readSessionEntryCount(database)).toBe(3);
    expect(readSessionEntryCount(database, { includeArchived: false })).toBe(0);
    writer.prepare("DELETE FROM session_nodes WHERE session_key = ?").run("agent:main:raw-true");
    expect(readSessionEntryCount(database)).toBe(2);
    expect(readSessionEntryCount(database, { includeArchived: false })).toBe(0);
  } finally {
    writer.close();
  }

  expect(() =>
    runOpenClawAgentWriteTransaction((owner) => {
      owner.db.exec("DELETE FROM session_nodes");
      expect(readSessionEntryCount(owner)).toBe(0);
      expect(readSessionEntryCount(owner, { includeArchived: false })).toBe(0);
      throw new Error("roll back count changes");
    }, scope),
  ).toThrow("roll back count changes");
  expect(readSessionEntryCount(database)).toBe(2);
  expect(readSessionEntryCount(database, { includeArchived: false })).toBe(0);
});

it.each([true, false])(
  "counts sessions through the unvalidated-entry index with includeArchived=%s",
  (includeArchived) => {
    const database = openOpenClawAgentDatabase({
      agentId: "main",
      env: { ...process.env, OPENCLAW_STATE_DIR: sessionDirs.make() },
    });
    const captured: Array<{ sql: string; params: SQLInputValue[] }> = [];
    {
      using _ = observeQueries(/entry_valid/, (sql, params) => {
        captured.push({ sql, params });
      });
      expect(readSessionEntryCount(database, { includeArchived })).toBe(0);
    }
    expect(captured).toHaveLength(1);
    const plan = explainQueryPlan(database.db, captured[0]!.sql, captured[0]!.params).split("\n");
    expect(plan).toContain(
      "SCAN session_nodes USING INDEX idx_agent_session_nodes_entry_not_valid",
    );
  },
);
