import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { recordCommittedCommandExchange } from "../config/sessions/command-transcript.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { readTranscriptStorageRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptMessageInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import {
  appendTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { replaceSqliteTranscriptSuffixInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-suffix.js";
import { readSessionRowDatabaseFacts } from "../config/sessions/session-entry-read.worker.js";
import { reconcileSessionTranscriptIndexInTransaction } from "../config/sessions/session-transcript-index.js";
import { backfillSessionRowTranscriptFieldsInDatabase } from "../gateway/session-row-transcript-backfill.worker.js";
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
    {
      event: {
        message: {
          role: "user",
          content: [{ type: "text", text: "/status" }],
          excludeFromContext: true,
          __openclaw: { contextFreeCommand: true },
        },
      },
    },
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

  const hiddenRefresh = {
    role: "user",
    content: "Refresh task progress",
    idempotencyKey: "refresh:user",
    display: false,
    provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
  };
  const withHiddenRefresh = [
    ...events,
    { event: { message: hiddenRefresh } },
    { event: { message: { ...message, display: false, __openclaw: { runId: "refresh" } } } },
  ];
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      withHiddenRefresh,
    ),
  ).toEqual({ modelProvider: "openai", model: "test-model" });
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "other" },
      withHiddenRefresh,
    ),
  ).toBeUndefined();
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      withHiddenRefresh.slice(-2),
    ),
  ).toBeUndefined();

  for (const tail of [
    withHiddenRefresh.slice(-1),
    [
      { event: { message: { ...hiddenRefresh, provenance: undefined } } },
      ...withHiddenRefresh.slice(-1),
    ],
  ]) {
    expect(
      selectSessionTerminalFallbackModel({ sessionId: "test", updatedAt: 0, lastRunId: "run-1" }, [
        ...events,
        ...tail,
      ]),
    ).toBeUndefined();
  }

  expect(
    selectSessionTerminalFallbackModel({ sessionId: "test", updatedAt: 0, lastRunId: "run-1" }, [
      ...withHiddenRefresh,
      { event: { message: { ...message, display: false } } },
    ]),
  ).toBeUndefined();

  const userMessage = {
    role: "user",
    content: [{ type: "text", text: "Next question" }],
  };
  expect(
    selectSessionTerminalFallbackModel({ sessionId: "test", updatedAt: 0, lastRunId: "run-1" }, [
      ...events,
      { event: { message: userMessage } },
    ]),
  ).toBeUndefined();

  await withOpenClawTestState({ scenario: "minimal" }, async ({ env, sessionsDir }) => {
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
    expect(
      await recordCommittedCommandExchange({
        agentId: "main",
        sessionKey,
        storePath: sessionsDir() + "/sessions.json",
        commandText: "/status",
        replyText: "Status reply",
        commandId: "status-command",
        replyId: "status-reply",
        contextFreeCommand: true,
      }),
    ).toMatchObject({ ok: true });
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
    {
      using peer = openNodeSqliteDatabase(database.path);
      expect(
        peer
          .prepare(
            "SELECT json_extract(row_transcript_json, '$.terminalModel.runId') AS runId, json_extract(row_transcript_json, '$.terminalModel.modelProvider') AS modelProvider, json_extract(row_transcript_json, '$.terminalModel.model') AS model FROM session_windows",
          )
          .get(),
      ).toEqual(expected);
    }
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
    runOpenClawAgentWriteTransaction(
      (writer) =>
        appendTranscriptEventsInTransaction(
          writer,
          resolveSqliteTranscriptScope({ agentId: "main", env, sessionKey, sessionId }),
          [{ type: "message", id: "next-user", message: userMessage }],
        ),
      { agentId: "main", env },
    );
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    expect(readModel()).toBeNull();
  });
});

it("preserves the visible model and in-flight key during unknown assistant backfill", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ env, sessionsDir }) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const scope = {
      agentId: "main",
      env,
      sessionId: "backfill",
      sessionKey: "agent:main:backfill",
      storePath: sessionsDir() + "/sessions.json",
    };
    writeSessionEntry(database, scope.sessionKey, { sessionId: scope.sessionId, updatedAt: 1 });
    const reply = makeAgentAssistantMessage({ content: [{ type: "text", text: "Done" }] });
    await appendTranscriptMessage(scope, {
      message: attachSessionTranscriptRunId(reply, "visible"),
    });
    for (let i = 0; i < 6; i++) {
      const runId = "refresh-" + i;
      await appendTranscriptMessage(scope, {
        message: {
          role: "user",
          content: "Refresh",
          display: false,
          idempotencyKey: runId + ":user",
          provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
        },
      });
      if (i === 5) {
        const fields = runOpenClawAgentWriteTransaction(
          (writer) => {
            writer.db.exec(
              `UPDATE session_windows SET row_transcript_json=json_set(row_transcript_json,'$.lastAssistantMessage','unknown')`,
            );
            return backfillSessionRowTranscriptFieldsInDatabase(writer, scope);
          },
          { agentId: "main", env },
        );
        expect
          .soft(fields)
          .toMatchObject({ refreshInputKey: runId + ":user", terminalModel: { runId: "visible" } });
        await appendTranscriptEvent(
          scope,
          {
            type: "custom_message",
            id: "notice",
            parentId: null,
            customType: "run-failed-before-reply",
            display: true,
            content: "Notice",
            details: { runId: "other" },
          },
          { appendIntent: "active-branch" },
        );
      }
      await appendTranscriptMessage(scope, {
        message: { ...attachSessionTranscriptRunId(reply, runId), display: false },
      });
    }
    const terminalRun = () =>
      runOpenClawAgentWriteTransaction(
        (writer) => backfillSessionRowTranscriptFieldsInDatabase(writer, scope),
        { agentId: "main", env },
      )?.terminalModel?.runId;
    expect(terminalRun()).toBe("visible");
    const side = runOpenClawAgentWriteTransaction(
      (writer) => {
        const committed = appendTranscriptMessageInTransaction(
          writer,
          resolveSqliteTranscriptScope(scope),
          {
            appendMode: "side",
            message: { role: "user", content: "Other branch" },
          },
          undefined,
          { scheduleProjectionReconcile: false },
        );
        reconcileSessionTranscriptIndexInTransaction(writer.db, scope.sessionId);
        return committed;
      },
      { agentId: "main", env },
    );
    expect(side?.result.appended).toBe(true);
    expect(terminalRun()).toBe("visible");
  });
});

it("does not backfill a retained answer across an idle reset", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ env, sessionsDir }) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const sessionId = "idle-reset";
    const sessionKey = "agent:main:idle-reset";
    const scope = {
      agentId: "main",
      env,
      sessionId,
      sessionKey,
      storePath: sessionsDir() + "/sessions.json",
    };
    writeSessionEntry(database, sessionKey, { sessionId, updatedAt: 1 });
    await appendTranscriptMessage(scope, {
      eventId: "question",
      message: { role: "user", content: "Task" },
    });
    await appendTranscriptMessage(scope, {
      eventId: "answer",
      message: attachSessionTranscriptRunId(
        makeAgentAssistantMessage({ content: [{ type: "text", text: "Done" }] }),
        "ordinary",
      ),
    });
    const backfill = () =>
      runOpenClawAgentWriteTransaction(
        (writer) => backfillSessionRowTranscriptFieldsInDatabase(writer, scope),
        { agentId: "main", env },
      );
    expect(backfill()?.terminalModel?.runId).toBe("ordinary");
    expect(
      await appendTranscriptEvent(
        scope,
        {
          type: "reset",
          reason: "idle",
          id: "boundary",
          parentId: "answer",
          firstKeptEntryId: "question",
          timestamp: new Date().toISOString(),
        },
        { appendIntent: "active-branch" },
      ),
    ).toBe(true);
    expect(backfill()).toMatchObject({ hasMessages: true, terminalModel: null });
    await appendTranscriptMessage(scope, {
      message: {
        role: "user",
        content: "Refresh",
        display: false,
        idempotencyKey: "refresh:user",
        provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
      },
    });
    expect(backfill()).toMatchObject({ hasMessages: true, terminalModel: null });
  });
});

it("retains a confirmed fallback across hidden Refreshes after the database reopens", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ env, sessionsDir }) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const sessionKey = "agent:main:refresh-reopen";
    const sessionId = "refresh-reopen";
    const scope = {
      agentId: "main",
      env,
      sessionKey,
      sessionId,
      storePath: sessionsDir() + "/sessions.json",
    };
    const terminal = { runId: "completed", modelProvider: "openai", model: "test-model" };
    writeSessionEntry(database, sessionKey, {
      sessionId,
      updatedAt: 1,
      status: "done",
      lastRunId: terminal.runId,
      fallbackNotice: {
        kind: "active",
        selectedModel: "google/primary",
        activeModel: "openai/test-model",
      },
    });
    const reply = makeAgentAssistantMessage({ content: [{ type: "text", text: "Done" }] });
    await appendTranscriptMessage(scope, {
      message: attachSessionTranscriptRunId(reply, terminal.runId),
    });
    for (let index = 0; index < 6; index++) {
      const runId = "refresh-" + index;
      await appendTranscriptMessage(scope, {
        message: {
          role: "user",
          content: "Refresh",
          display: false,
          idempotencyKey: runId + ":user",
          provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
        },
      });
      await appendTranscriptMessage(scope, {
        message: {
          role: "toolResult",
          toolName: "sessions_history",
          toolCallId: runId,
          content: [{ type: "text", text: "x".repeat(index % 2 ? 72 * 1024 : 62 * 1024) }],
          display: false,
          __openclaw: { runId },
        },
      });
      await appendTranscriptMessage(scope, {
        message: { ...attachSessionTranscriptRunId(reply, runId), display: false },
      });
    }
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    const readModel = () =>
      readSessionRowDatabaseFacts({
        kind: "session-row-facts",
        database: { agentId: "main", path: database.path },
        env,
        sessionKeys: [sessionKey],
        transcript: true,
      }).rows[0]?.transcriptTerminalModel;
    expect(readModel()).toEqual(terminal);
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "Remove only this question" },
    });
    const expectedEvents = await loadTranscriptEvents(scope);
    expect(readModel()).toBeNull();
    runOpenClawAgentWriteTransaction(
      (writer) =>
        replaceSqliteTranscriptSuffixInTransaction(writer, resolveSqliteTranscriptScope(scope), {
          expectedEvents,
          nextEvents: expectedEvents.slice(0, -1),
        }),
      { agentId: "main", env },
    );
    const rebuilt = runOpenClawAgentWriteTransaction(
      (writer) => backfillSessionRowTranscriptFieldsInDatabase(writer, scope),
      { agentId: "main", env },
    );
    expect.soft(rebuilt?.terminalModel).toEqual(terminal);
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    expect.soft(readModel()).toEqual(terminal);
    await appendTranscriptMessage(scope, {
      message: {
        role: "user",
        content: "Refresh",
        display: false,
        idempotencyKey: "next:user",
        provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
      },
    });
    await appendTranscriptMessage(scope, {
      message: { ...attachSessionTranscriptRunId(reply, "next"), display: false },
    });
    expect(readModel()).toEqual(terminal);
    const rewriteLast = (runId: string) =>
      runOpenClawAgentWriteTransaction(
        (writer) => {
          const { eventJson, seq } = readTranscriptStorageRows(writer, sessionId).at(-1)!;
          const event: unknown = JSON.parse(eventJson);
          if (!isRecord(event)) {
            throw new Error("Expected an assistant event");
          }
          rewriteSqliteTranscriptEventRowsInTransaction(
            writer,
            resolveSqliteTranscriptScope(scope),
            [
              {
                seq,
                expectedEventJson: eventJson,
                event: {
                  ...event,
                  message: {
                    ...attachSessionTranscriptRunId(reply, runId),
                    display: false,
                    timestamp: 10,
                  },
                },
              },
            ],
          );
        },
        { agentId: "main", env },
      );
    rewriteLast("next");
    expect(readModel()).toEqual(terminal);
    rewriteLast("another-run");
    expect(readModel()).toBeNull();
    await appendTranscriptMessage(scope, { message: { role: "user", content: "New work" } });
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    expect(readModel()).toBeNull();
  });
});
