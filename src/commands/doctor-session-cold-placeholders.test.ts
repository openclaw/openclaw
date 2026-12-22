import { afterEach, expect, it, vi } from "vitest";
import { clearSqliteSessionEntryPreservingWindows } from "../config/sessions/session-accessor.sqlite-entry-clear.js";
import { readRetainedSessionColdFiles } from "../config/sessions/session-cold-storage-reset-files.js";
import { listExistingAgentDatabaseTargets } from "../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));

import { repairColdSessionPlaceholders } from "./doctor-session-cold-placeholders.js";
import { createCanonicalRepairFixture } from "./doctor-session-repair-fixture.test-support.js";

afterEach(() => note.mockClear());

it("removes only cold-stored synthetic placeholders left by earlier session cleanup", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = createCanonicalRepairFixture(state.stateDir);
    const sessions = {
      "agent:main:subagent:stale": { sessionId: "stale", cold: true },
      "agent:main:cold-direct": { sessionId: "cold-direct", cold: true },
      "agent:main:subagent:hot": { sessionId: "hot", cold: false },
    };
    for (const [sessionKey, { sessionId }] of Object.entries(sessions)) {
      fixture.insert(sessionKey, { sessionId, updatedAt: 1 }, sessionId);
    }
    const database = fixture.database();
    runOpenClawAgentWriteTransaction(
      (transaction) => {
        for (const [sessionKey, { sessionId, cold }] of Object.entries(sessions)) {
          clearSqliteSessionEntryPreservingWindows(transaction, {
            sessionKey,
            sessionId,
            updatedAt: 1,
          });
          if (cold) {
            transaction.db
              .prepare(
                `INSERT INTO session_transcript_cold_archives
                 (session_id, generation, archive_name, archive_sha256, archive_blob,
                  event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage)
                 SELECT session_id, 'cold', session_id || '.jsonl.zst', ?, NULL,
                  COUNT(*), 0, 0, MAX(seq), 1, 'file'
                 FROM transcript_events WHERE session_id = ? GROUP BY session_id`,
              )
              .run("0".repeat(64), sessionId);
          }
        }
      },
      { agentId: "main", env: fixture.env, path: database.path },
    );
    const readState = () => {
      const ids = (sql: string) =>
        fixture
          .database()
          .db.prepare(sql)
          .all()
          .map((row) => row.id);
      return {
        nodes: ids("SELECT session_key AS id FROM session_nodes ORDER BY 1"),
        windows: ids("SELECT session_id AS id FROM session_windows ORDER BY 1"),
        cold: ids("SELECT session_id AS id FROM session_transcript_cold_archives ORDER BY 1"),
        events: ids("SELECT DISTINCT session_id AS id FROM transcript_events ORDER BY 1"),
      };
    };
    const before = readState();
    expect(before).toEqual({
      nodes: ["agent:main:cold-direct", "agent:main:subagent:hot", "agent:main:subagent:stale"],
      windows: ["cold-direct", "hot", "stale"],
      cold: ["cold-direct", "stale"],
      events: ["cold-direct", "hot", "stale"],
    });
    const targets = listExistingAgentDatabaseTargets(fixture.cfg, fixture.env);
    const settle = async () => {
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
    };

    await expect(
      repairColdSessionPlaceholders({ apply: false, env: fixture.env, targets }),
    ).resolves.toEqual({ found: 1, repaired: 0 });
    await settle();
    expect(readState()).toEqual(before);
    expect(note).toHaveBeenCalledWith(expect.stringContaining("Found 1"), "Session cleanup");

    await expect(
      repairColdSessionPlaceholders({ apply: true, env: fixture.env, targets }),
    ).resolves.toEqual({ found: 1, repaired: 1 });
    await settle();
    expect(readState()).toEqual({
      nodes: ["agent:main:cold-direct", "agent:main:subagent:hot"],
      windows: ["cold-direct", "hot"],
      cold: ["cold-direct"],
      events: ["cold-direct", "hot"],
    });
    expect(
      readRetainedSessionColdFiles(fixture.database()).map((file) => file.archive_name),
    ).toEqual(["stale.jsonl.zst"]);
  });
});
