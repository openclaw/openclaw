import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { replaceSqliteTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL model-context paging", () => {
  useMixedAgentPair("postgres", "postgres");

  it("reads a branched transcript across bounded pages on cold and warm reads", () => {
    const sessionId = randomUUID();
    const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}` };
    const resolved = resolveSqliteTranscriptScope(scope);
    const expected = Array.from({ length: 600 }, (_, index) => `message-${index}`);
    const events = expected.flatMap((id, index) => {
      const parentId = index ? expected[index - 1] : null;
      const message = {
        type: "message",
        id,
        parentId,
        message: { role: "user", content: id, timestamp: index },
      };
      return index > 0 && index % 50 === 0
        ? [
            {
              type: "message",
              id: `off-path-${index}`,
              parentId,
              appendMode: "side",
              message: { role: "user", content: "off path", timestamp: index },
            },
            message,
          ]
        : [message];
    });
    admit(() => {
      replaceSessionEntrySync(scope, { sessionId, updatedAt: 1 });
      runOpenClawAgentWriteTransaction(
        (database) =>
          replaceSqliteTranscriptEventsInTransaction(database, resolved, [
            { type: "session", version: 3, id: sessionId },
            ...events,
          ]),
        toDatabaseOptions(resolved),
      );
    });

    const statements = channel("openclaw.database.statement");
    const sql: string[] = [];
    const observe = (event: unknown) => {
      const statement = event as { engine?: string; sql?: string };
      if (statement.engine === "postgres" && statement.sql?.includes("context_input")) {
        sql.push(statement.sql);
      }
    };
    const read = (limits?: { maxBytes: number; maxEvents: number }) =>
      admit(() => readSessionTranscriptModelContext(scope, undefined, limits))
        .events.filter(
          (event): event is { type: "message"; id: string } =>
            typeof event === "object" &&
            event !== null &&
            "type" in event &&
            event.type === "message" &&
            "id" in event &&
            typeof event.id === "string",
        )
        .map((event) => event.id);
    statements.subscribe(observe);
    try {
      expect(read()).toEqual(expected);
      const coldQueries = [...sql];
      expect(read({ maxBytes: 1_000_000, maxEvents: 270 })).toEqual(expected.slice(-270));
      expect(read({ maxBytes: 1_000_000, maxEvents: 270 })).toEqual(expected.slice(-270));
      expect(coldQueries.length).toBeGreaterThanOrEqual(3);
      expect(coldQueries.every((query) => /\blimit\b/i.test(query))).toBe(true);
    } finally {
      statements.unsubscribe(observe);
    }
  });
});
