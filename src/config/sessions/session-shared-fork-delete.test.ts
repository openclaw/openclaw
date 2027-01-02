import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { appendSharedFork } from "./transcript-v2-fork.test-support.js";
import { releaseTranscriptRows } from "./transcript-v2-ranges.js";

it("keeps a fork's delete fence stable when its parent hands over shared rows", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    const child = transcriptScope(parent.env, "child", database.path);
    const header = (id: string) => ({ type: "session", version: 3, id });
    runSqliteImmediateTransactionSync(database.db, () =>
      appendTranscriptEventsInTransaction(
        database,
        parent,
        [
          header(parent.sessionId),
          messageEvent("question", null, { role: "user", content: "shared" }),
          messageEvent("answer", "question", { role: "assistant", content: "shared" }),
        ],
        { transcriptStorage: "v2" },
      ),
    );
    appendSharedFork(database, parent.sessionId, child, header(child.sessionId), 2);
    expect.assert(database.db instanceof DatabaseSync);
    const queries = trackSqliteStatementExecutions(database.db, ["format", "snapshot"], (sql) =>
      sql.includes("trajectory_runtime_events") ? "snapshot" : "format",
    );
    const before = readSessionStateDeleteSnapshot(database.db, child.sessionId);
    const statements = { ...queries.counts };
    queries.restore();
    expect(before.lastSeq).toBe(2);
    expect(statements).toEqual({ format: 1, snapshot: 1 });
    runSqliteImmediateTransactionSync(database.db, () =>
      releaseTranscriptRows(database.db, parent.sessionId),
    );
    expect(readSessionStateDeleteSnapshot(database.db, child.sessionId)).toEqual(before);
  }));
