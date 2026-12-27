import assert from "node:assert/strict";
import { expect } from "vitest";
import { readSessionForkTurn } from "../../agents/session-fork-run.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

const reply = (id: string, parentId: string | null, message = {}) => ({
  type: "message",
  id,
  parentId,
  message: {
    role: "assistant",
    provider: "openai",
    model: "synthetic",
    content: [{ type: "text", text: id }],
    timestamp: 3,
    ...message,
  },
});
// Long enough that SQLite stores the row compressed.
const question = {
  type: "message",
  id: "question",
  parentId: null,
  message: {
    role: "user",
    content: "Long task ".repeat(400),
    timestamp: 2,
    __openclaw: { senderId: "asker" },
  },
};
const cut = {
  type: "compaction",
  id: "cut",
  parentId: "kept",
  firstKeptEntryId: "kept",
  summary: "Earlier work",
  tokensBefore: 100,
};
const reset = { type: "reset", id: "reset", parentId: "question" };
const notice = { provider: "openclaw", model: "delivery-mirror" };
const turn = {
  model: { provider: "openai", model: "synthetic" },
  requester: { senderId: "asker" },
};

export const forkTurnCases = [
  { name: "no question", events: [reply("first", null), reply("end", "first")] },
  {
    name: "a turn cut by a compaction",
    events: [question, reply("work", "question"), reply("kept", "work"), cut, reply("end", "cut")],
    expected: turn,
  },
  {
    name: "a newer reply that names no model",
    events: [
      question,
      reply("work", "question"),
      reply("kept", "work", { model: undefined }),
      cut,
      reply("end", "cut", notice),
    ],
    expected: turn,
  },
  { name: "a reset", events: [question, reset, reply("end", "reset")] },
  {
    name: "a stored parent from before the reset",
    events: [question, reset, reply("late", "reset"), reply("end", "late")],
    relink: { id: "late", parentId: "question" },
  },
  {
    name: "a missing parent",
    events: [question, reply("work", "question"), reply("kept", "work"), cut, reply("end", "cut")],
    relink: { id: "work", parentId: "gone" },
    error: 'no readable entry "gone"',
  },
];

/** `admit` runs a synchronous database step under the engine's admission. */
export async function expectForkTurn(
  testCase: (typeof forkTurnCases)[number],
  admit: <T>(run: () => T) => T,
) {
  const sessionId = `fork-${testCase.name.replaceAll(" ", "-")}`;
  const scope = admit(() =>
    runOpenClawAgentWriteTransaction(
      (writer) => {
        const sessionKey = `agent:main:${sessionId}`;
        const target = { agentId: "main", sessionKey, sessionId, storePath: writer.path };
        writeSessionEntry(writer, sessionKey, { sessionId, updatedAt: 1 });
        appendTranscriptEventsInTransaction(writer, target, [
          {
            type: "session",
            version: 3,
            id: sessionId,
            cwd: "/synthetic",
            timestamp: "2026-01-01T00:00:00.000Z",
          },
          ...testCase.events,
        ]);
        return target;
      },
      { agentId: "main" },
    ),
  );
  const through = admit(() => readActiveTranscriptEntryAnchor({ ...scope, entryId: "end" }));
  assert(through);
  const { relink } = testCase;
  if (relink) {
    // Break the stored link only now: a chat broken from the start has no active entry to fork from.
    admit(() =>
      runOpenClawAgentWriteTransaction(
        ({ db }) =>
          executeSqliteQuerySync(
            db,
            getSessionKysely(db)
              .updateTable("transcript_event_identities")
              .set({ parent_id: relink.parentId })
              .where("session_id", "=", sessionId)
              .where("event_id", "=", relink.id),
          ),
        { agentId: "main" },
      ),
    );
  }
  if (testCase.error) {
    await expect(readSessionForkTurn(through)).rejects.toThrow(testCase.error);
  } else {
    expect(await readSessionForkTurn(through)).toEqual(testCase.expected);
  }
}
