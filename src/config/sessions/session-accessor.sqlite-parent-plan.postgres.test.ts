import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { resolveParentForkSourceTranscript } from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
} from "./session-accessor.sqlite-parent-plan.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL parent-fork planning", () => {
  useMixedAgentPair("postgres", "postgres");

  it("classifies fallback JSON for strings, arrays, tool calls, and compaction summaries", () => {
    const options = { agentId: "main", env: process.env };
    const sessionId = "parent-plan-postgres";
    const scope = { ...options, sessionKey: `agent:main:${sessionId}`, sessionId };
    const database = admit(() => openOpenClawAgentDatabase(options));
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        appendTranscriptEventsInTransaction(writer, scope, [
          { type: "session", id: sessionId, version: 3 },
          {
            type: "message",
            id: "user",
            parentId: null,
            message: { role: "user", content: "start" },
          },
          {
            type: "message",
            id: "escaped-nul",
            parentId: "user",
            message: { role: "assistant", content: "escaped\u0000nul" },
          },
          {
            type: "message",
            id: "unpaired-surrogate",
            parentId: "escaped-nul",
            message: { role: "assistant", content: "unpaired \ud800" },
          },
          {
            type: "message",
            id: "assistant-call",
            parentId: "unpaired-surrogate",
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "lookup" },
                { type: "toolCall", id: "call", name: "lookup", arguments: {} },
              ],
              stopReason: "toolUse",
            },
          },
          {
            type: "message",
            id: "tool-result",
            parentId: "assistant-call",
            message: {
              role: "toolResult",
              content: [{ type: "text", text: "found" }],
              toolCallId: "call",
              toolName: "lookup",
              isError: false,
            },
          },
          {
            type: "compaction",
            id: "compaction",
            parentId: "tool-result",
            summary: "retained summary",
            firstKeptEntryId: "user",
            tokensBefore: 8,
          },
          {
            type: "message",
            id: "final",
            parentId: "compaction",
            message: { role: "assistant", content: "done" },
          },
        ]);
        // Force the legacy/raw JSON fallback branch used for imported transcripts.
        executeSqliteQuerySync(
          writer.db,
          getNodeSqliteKysely<Pick<DB, "transcript_events">>(writer.db)
            .updateTable("transcript_events")
            .set({ navigation_json: null })
            .where("session_id", "=", sessionId),
        );
      }, options),
    );

    const stored = admit(() => loadTranscriptEventsFromDatabase(database, sessionId));
    const expected = resolveParentForkSourceTranscript(stored);
    const planned = admit(() => planSqliteParentForkSource(database, sessionId));
    expect(planned).not.toBeNull();
    expect(expected).not.toBeNull();
    if (!planned || !expected) {
      throw new Error("missing parent fork source");
    }
    expect(
      planned.branchEntries.map((event) =>
        admit(() => hydrateSqliteParentForkEvent(database, sessionId, event)),
      ),
    ).toEqual(expected.branchEntries);
  });
});
