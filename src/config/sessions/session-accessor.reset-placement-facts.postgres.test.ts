import { describe, expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL reset after a placed background result", () => {
  useMixedAgentPair("postgres", "postgres");

  it.each(["idle", "daily"] as const)("keeps the recent tail through a %s reset", (reason) => {
    const options = { agentId: "main", env: process.env };
    const sessionId = `placed-${reason}`;
    const scope = { ...options, sessionKey: `agent:main:${sessionId}`, sessionId };
    const database = admit(() => openOpenClawAgentDatabase(options));
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 2, 0, 0, seconds)).toISOString();
    const assistant = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.4",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: "stop",
      timestamp: 2,
    });
    const id = (name: string) => `${reason}-${name}`;
    const events = [
      {
        type: "message",
        id: id("ask"),
        parentId: null,
        timestamp: at(1),
        message: { role: "user", content: "start the report", timestamp: 1 },
      },
      {
        type: "message",
        id: id("started"),
        parentId: id("ask"),
        timestamp: at(2),
        message: assistant("started"),
      },
      {
        type: "message",
        id: id("result"),
        parentId: id("started"),
        timestamp: at(3),
        message: {
          ...assistant("report ready"),
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        },
      },
      {
        type: "custom",
        id: id("marker"),
        parentId: id("result"),
        timestamp: at(4),
        customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
        data: { afterEntryId: id("started"), resultEntryIds: [id("result")] },
      },
      {
        type: "message",
        id: id("thanks"),
        parentId: id("marker"),
        timestamp: at(5),
        message: { role: "user", content: "thanks", timestamp: 5 },
      },
    ];
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        appendTranscriptEventsInTransaction(writer, scope, events);
        appendSessionResetBoundary(
          writer,
          { ...scope, path: database.path },
          { sessionId, updatedAt: 1 },
          { context: "preserve-tail", reason, cwd: "/tmp" },
        );
      }, options),
    );

    const boundary = admit(() => loadTranscriptEventsFromDatabase(database, sessionId)).findLast(
      (event) => (event as { type?: unknown }).type === "reset",
    );
    expect(boundary).toMatchObject({ type: "reset", reason, firstKeptEntryId: `${reason}-ask` });
  });

  it("resets a chat holding a custom entry PostgreSQL cannot read as jsonb", () => {
    const options = { agentId: "main", env: process.env };
    const sessionId = "raw-custom";
    const scope = { ...options, sessionKey: `agent:main:${sessionId}`, sessionId };
    const database = admit(() => openOpenClawAgentDatabase(options));
    const timestamp = "2026-12-02T00:00:01.000Z";
    admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        appendTranscriptEventsInTransaction(writer, scope, [
          {
            type: "message",
            id: "raw-ask",
            parentId: null,
            timestamp,
            message: { role: "user", content: "hello", timestamp: 1 },
          },
          { type: "custom", timestamp, customType: "test.state", data: { text: "a\u0000b" } },
        ]);
        loadTranscriptEventsFromDatabase(writer, sessionId, { projection: "reset-boundary" });
        appendSessionResetBoundary(
          writer,
          { ...scope, path: database.path },
          { sessionId, updatedAt: 1 },
          { context: "preserve-tail", reason: "daily", cwd: "/tmp" },
        );
      }, options),
    );

    expect(admit(() => loadTranscriptEventsFromDatabase(database, sessionId)).at(-1)).toMatchObject(
      { type: "reset", reason: "daily", firstKeptEntryId: "raw-ask" },
    );
  });
});
