import { expect, it } from "vitest";
import {
  assertSqliteTranscriptDigestUnchanged,
  readTranscriptStorageRowsDigest,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "../config/sessions/session-transcript-fixture.test-support.js";
import { messageEvent } from "../config/sessions/transcript-message.test-support.js";
import { appendSharedFork } from "../config/sessions/transcript-v2-fork.test-support.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { repairSessionWindowOrphans } from "../state/openclaw-agent-session-window-repair.js";
import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";

function withSharedFork(
  run: (fixture: {
    database: ReturnType<typeof openOpenClawAgentDatabase>;
    child: ReturnType<typeof transcriptScope>;
    childEvents: unknown[];
  }) => Promise<void>,
) {
  return withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const events = (id: string) => [
      { type: "session", version: 3, id },
      messageEvent("question", null, { role: "user", content: "shared question" }),
      messageEvent("answer", "question", { role: "assistant", content: "shared answer" }),
    ];
    runSqliteImmediateTransactionSync(database.db, () =>
      appendTranscriptEventsInTransaction(database, parent, events("parent"), {
        transcriptStorage: "v2",
      }),
    );
    appendSharedFork(database, "parent", child, events("child")[0]!, 2);
    await run({ database, child, childEvents: events("child") });
  });
}

it("plans transcript repairs for a fork from its complete history", () =>
  withSharedFork(async ({ database }) => {
    expect.assert("prepare" in database.db);
    using readOnly = openNodeSqliteDatabase(database.path, { readOnly: true });
    const reader = new ReadOnlySqliteTranscriptReader(readOnly);
    const labels = reader.labelRepairSnapshot(
      "child",
      () => true,
      () => true,
    );
    expect.assert(labels.ok);
    expect(labels.updates.map(({ seq }) => seq)).toEqual([0, 1, 2]);
    expect(() =>
      assertSqliteTranscriptDigestUnchanged(database, "child", labels.snapshot),
    ).not.toThrow();
    const headers = reader.headerlessSnapshot("child", () => true);
    expect(headers).toMatchObject({
      ok: true,
      snapshot: readTranscriptStorageRowsDigest(database, "child"),
    });
  }));

it("removes an orphaned parent without losing the history its fork still uses", () =>
  withSharedFork(async ({ database, child, childEvents }) => {
    const { path } = database;
    await closeOpenClawAgentDatabasesAsync();
    {
      using damaged = openNodeSqliteDatabase(path);
      damaged.exec("PRAGMA foreign_keys = OFF");
      damaged.exec("DELETE FROM session_nodes WHERE session_key = 'agent:main:parent'");
      expect(repairSessionWindowOrphans(damaged, path, () => {}, true).at(-1)).toContain(
        "Removed 1 orphan session window",
      );
      expect(
        damaged.prepare("SELECT session_id FROM session_windows ORDER BY session_id").all(),
      ).toEqual([{ session_id: "child" }]);
    }
    openOpenClawAgentDatabase({ agentId: "main", env: child.env });
    expect(await loadSessionTranscriptEvents(child)).toEqual(childEvents);
  }));
