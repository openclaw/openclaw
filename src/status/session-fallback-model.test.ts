import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { readSessionRowDatabaseFacts } from "../config/sessions/session-entry-read.worker.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { attachSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { selectSessionTerminalFallbackModel } from "./session-fallback-model.js";

it("finds the last run's reply behind delivery mirrors and command echoes", async () => {
  const message = attachSessionTranscriptRunId(
    makeAgentAssistantMessage({ content: [{ type: "text", text: "Reply" }] }),
    "run-1",
  );
  const events = [
    { event: { message } },
    { event: { message: { ...message, provider: "openclaw", model: "delivery-mirror" } } },
    { event: { message: { ...message, provider: "openclaw", model: "command" } } },
  ];
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      events,
    ),
  ).toEqual({
    modelProvider: "openai",
    model: "test-model",
  });
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "other" },
      events,
    ),
  ).toBeUndefined();
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      events.slice(1),
    ),
  ).toBeUndefined();

  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      events,
      0,
    ),
  ).toBeUndefined();

  await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const sessionKey = "agent:main:fallback-test";
    const sessionId = "fallback-test";
    writeSessionEntry(database, sessionKey, {
      sessionId,
      updatedAt: 1,
      status: "done",
      lastRunId: "run-1",
      fallbackNotice: {
        kind: "active",
        selectedModel: "google/primary",
        activeModel: "openai/test-model",
        reason: "auth",
      },
    });
    runOpenClawAgentWriteTransaction(
      (writer) =>
        appendTranscriptEventsInTransaction(
          writer,
          resolveSqliteTranscriptScope({ agentId: "main", env, sessionKey, sessionId }),
          [
            { type: "session", version: 3, id: sessionId },
            ...events.map(({ event }, index) => ({
              type: "message",
              id: "m" + index,
              parentId: index ? "m" + (index - 1) : null,
              message: event.message,
            })),
          ],
        ),
      { agentId: "main", env },
    );
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    const readModel = () =>
      readSessionRowDatabaseFacts({
        kind: "session-row-facts",
        database: { agentId: "main", path: database.path },
        env,
        sessionKeys: [sessionKey],
        transcript: true,
      }).rows[0]?.transcriptTerminalModel;
    const expected = { runId: "run-1", modelProvider: "openai", model: "test-model" };
    expect(readModel()).toEqual(expected);
    {
      using peer = openNodeSqliteDatabase(database.path);
      peer.exec(
        "UPDATE session_windows SET row_transcript_json = json_set(row_transcript_json, '$.terminalModel', NULL)",
      );
    }
    expect(readModel()).toEqual(expected);
    {
      using peer = openNodeSqliteDatabase(database.path);
      peer.exec("UPDATE session_windows SET row_transcript_json = NULL");
    }
    expect(readModel()).toEqual(expected);
  });
});
