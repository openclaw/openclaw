import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { searchSessionTranscripts } from "../config/sessions/session-transcript-search.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../infra/sqlite-database-admission.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  checkSessionTranscriptSearchTextRepairPending,
  noteSessionTranscriptSearchTextHealth,
} from "./doctor-session-transcript-search-text.js";

const AGENT_ID = "main";
const CFG: OpenClawConfig = { agents: { entries: { [AGENT_ID]: {} } } };
const MESSAGES = {
  korean: "Saved 경비정산.pdf",
  japanese: "Saved レポート.pdf",
  composed: "Please review 회의록.pdf",
  ascii: "deploy finished",
};

type IndexRow = { rowid: number; message_id: string; text: string };

describe("doctor chat search text repair", () => {
  let state: OpenClawTestState;
  let databaseOptions: OpenClawAgentDatabaseOptions;
  let database: OpenClawAgentDatabase;
  const health = (shouldRepair: boolean) =>
    noteSessionTranscriptSearchTextHealth({ cfg: CFG, env: state.env, shouldRepair });
  const pending = () =>
    checkSessionTranscriptSearchTextRepairPending({ cfg: CFG, env: state.env, shouldRepair: true });
  const indexRows = () =>
    database.db
      .prepare("SELECT rowid, message_id, text FROM session_transcript_fts ORDER BY rowid")
      .all() as IndexRow[];
  const search = async (query: string) =>
    (await searchSessionTranscripts({ agentId: AGENT_ID, env: state.env, query })).hits
      .map((hit) => hit.messageId)
      .toSorted();

  beforeEach(async () => {
    state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-doctor-search-text-",
    });
    databaseOptions = { agentId: AGENT_ID, env: state.env };
    database = openOpenClawAgentDatabase(databaseOptions);
    const events: TranscriptEvent[] = [
      { type: "session", version: 3, id: "session", timestamp: "2026-12-01T00:00:00Z" },
      ...Object.entries(MESSAGES).map(([id, content], index) => ({
        type: "message" as const,
        id,
        parentId: index === 0 ? null : Object.keys(MESSAGES)[index - 1]!,
        message: { role: "user", content: content.normalize("NFD") },
      })),
    ];
    runOpenClawAgentWriteTransaction((writer) => {
      appendTranscriptEventsInTransaction(
        writer,
        { ...databaseOptions, sessionId: "session", sessionKey: "agent:main:main" },
        events,
      );
    }, databaseOptions);
    await waitForSessionTranscriptIndexReconcile(databaseOptions);
    runOpenClawAgentWriteTransaction((writer) => {
      withSqliteDatabaseWriteScope(writer.db, [sqliteSessionIdWriteScope("session")], () => {
        const restore = writer.db.prepare(
          "UPDATE session_transcript_fts SET text = ? WHERE message_id = ?",
        );
        restore.run(MESSAGES.korean.normalize("NFD"), "korean");
        restore.run(MESSAGES.japanese.normalize("NFD"), "japanese");
      });
    }, databaseOptions);
  });

  afterEach(async () => {
    await state.cleanup();
  });

  it("repairs only decomposed search text from an older release, once", async () => {
    const before = indexRows();
    expect(await search("경비정산")).toEqual([]);
    expect(await search("レポート")).toEqual([]);
    expect(await search("경비정산".normalize("NFD"))).toEqual(["korean"]);
    expect(await search("レポート".normalize("NFD"))).toEqual(["japanese"]);
    await expect(pending()).resolves.toBe("work");

    await health(false);
    expect(indexRows()).toEqual(before);
    await expect(pending()).resolves.toBe("work");

    await health(true);
    const after = indexRows();
    const expected = structuredClone(before);
    for (const row of expected) {
      if (row.message_id === "korean" || row.message_id === "japanese") {
        row.text = row.text.normalize("NFC");
      }
    }
    expect(after).toEqual(expected);
    expect(await search("경비정산")).toEqual(["korean"]);
    expect(await search("レポート")).toEqual(["japanese"]);
    expect(await search("회의록")).toEqual(["composed"]);
    expect(await search("경비정산".normalize("NFD"))).toEqual(["korean"]);
    await expect(pending()).resolves.toBe("none");

    await health(true);
    expect(indexRows()).toEqual(after);
  });
});
