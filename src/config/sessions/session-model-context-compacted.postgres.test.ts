import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { expectForkTurn, forkTurnCases } from "./session-fork-turn.test-support.js";
import * as pages from "./session-model-context-pages.js";
import { readSessionTranscriptModelContextInWorker } from "./session-transcript-read-worker-runtime.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL completed-turn reads", () => {
  useMixedAgentPair("postgres", "postgres");

  it("uses canonical navigation for an anchor before a cache checkpoint", async () => {
    const sessionId = "completed-turn";
    const scope = admit(() =>
      runOpenClawAgentWriteTransaction(
        (writer) => {
          expect(isPostgresSqlConnection(writer.db)).toBe(true);
          const target = {
            agentId: "main",
            sessionKey: "agent:main:completed-turn",
            sessionId,
            storePath: writer.path,
          };
          writeSessionEntry(writer, target.sessionKey, { sessionId, updatedAt: 1 });
          appendTranscriptEventsInTransaction(writer, target, [
            {
              type: "session",
              version: 3,
              id: sessionId,
              cwd: "/synthetic",
              timestamp: "2026-01-01T00:00:00.000Z",
            },
            {
              type: "message",
              id: "old",
              parentId: null,
              message: { role: "user", content: "Earlier", timestamp: 1 },
            },
            {
              type: "message",
              id: "question",
              parentId: "old",
              message: { role: "user", content: "Continue", timestamp: 2 },
            },
            {
              type: "compaction",
              id: "boundary",
              parentId: "question",
              firstKeptEntryId: "question",
              summary: "Earlier",
              tokensBefore: 100,
            },
            {
              type: "message",
              id: "reply",
              parentId: "boundary",
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                content: [{ type: "text", text: "Answer" }],
                timestamp: 3,
              },
            },
            {
              type: "custom",
              id: "checkpoint",
              parentId: "reply",
              customType: "openclaw.cache-ttl",
              data: { timestamp: 4 },
            },
          ]);
          return target;
        },
        { agentId: "main" },
      ),
    );
    const through = admit(() => readActiveTranscriptEntryAnchor({ ...scope, entryId: "reply" }));
    assert(through);
    const limits = { maxBytes: 65536, maxEvents: 100 };
    using navigation = vi.spyOn(pages, "readModelContextNavigationPages");
    const canonical = admit(() => readSessionTranscriptModelContext(scope, through, limits));
    expect(navigation.mock.calls[0]![0].readCompacted).toBeUndefined();
    expect(navigation.mock.results[0]!.value.rows.size).toBe(5);
    const actual = await readSessionTranscriptModelContextInWorker(
      scope,
      undefined,
      undefined,
      through,
      limits,
    );
    expect(JSON.stringify(actual)).toBe(JSON.stringify(canonical));
  });

  it.each(forkTurnCases)("reads the turn of a fork with $name", async (testCase) => {
    await expectForkTurn(testCase, admit);
  });

  it.each(forkTurnCases)("reads the turn of a shared fork with $name", async (testCase) => {
    await expectForkTurn(testCase, admit, true);
  });
});
